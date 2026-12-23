import { createReadStream, existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

// Production front door: one origin serves the built dApp, the guardian API
// under /guardian, and a Koios proxy under /koios — the same three paths the
// Vite dev server provides locally, so the page runs unchanged.
//
//   /guardian/*      → the guardian API (prefix stripped)
//   /koios/api/v1/*  → Koios preprod, without the browser's Authorization and
//                      cookies (Mesh sends an empty Authorization Koios rejects)
//   anything else    → a file from the built frontend, or index.html

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const MAX_PROXY_BODY = 64 * 1024;

export function withWeb(
  api: Handler,
  opts: {
    staticDir: string;
    koiosUrl: string;
    clientIp: (req: IncomingMessage) => string;
    allow: (ip: string) => boolean;
  },
): Handler {
  const root = resolve(opts.staticDir);
  const index = join(root, "index.html");
  if (!existsSync(index)) throw new Error(`STATIC_DIR has no index.html: ${root}`);

  const security = (res: ServerResponse) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
  };

  const koios = async (req: IncomingMessage, res: ServerResponse, rest: string) => {
    if (req.method !== "GET" && req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    if (!opts.allow(opts.clientIp(req))) {
      res.writeHead(429).end();
      return;
    }
    let body: Buffer | undefined;
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_PROXY_BODY) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(c as Buffer);
      }
      body = Buffer.concat(chunks);
    }
    try {
      const upstream = await fetch(`${opts.koiosUrl}${rest}`, {
        method: req.method,
        headers: {
          accept: "application/json",
          ...(body ? { "content-type": req.headers["content-type"] ?? "application/json" } : {}),
        },
        body,
        signal: AbortSignal.timeout(20_000),
      });
      security(res);
      res.setHeader("Content-Type", upstream.headers.get("content-type") ?? "application/json");
      res.setHeader("Cache-Control", "no-store");
      res.writeHead(upstream.status).end(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      res.writeHead(502).end();
    }
  };

  const file = (req: IncomingMessage, res: ServerResponse, path: string) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    let target = normalize(join(root, decodeURIComponent(path)));
    if (target !== root && !target.startsWith(root + sep)) {
      res.writeHead(400).end();
      return;
    }
    if (!existsSync(target) || !statSync(target).isFile()) {
      if (path.startsWith("/assets/")) {
        res.writeHead(404).end();
        return;
      }
      target = index; // SPA fallback
    }
    security(res);
    res.setHeader("Content-Type", TYPES[extname(target).toLowerCase()] ?? "application/octet-stream");
    // Vite fingerprints everything under /assets; index.html must always be fresh.
    res.setHeader("Cache-Control", target.includes(`${sep}assets${sep}`) ? "public, max-age=31536000, immutable" : "no-cache");
    res.writeHead(200);
    if (req.method === "HEAD") res.end();
    else createReadStream(target).pipe(res);
  };

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (path === "/guardian" || path.startsWith("/guardian/")) {
      req.url = (path.slice("/guardian".length) || "/") + url.search;
      return api(req, res);
    }
    if (path.startsWith("/koios/api/v1/")) return koios(req, res, path.slice("/koios".length) + url.search);
    try {
      file(req, res, path);
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
    }
  };
}

/** The client's IP: the socket peer, or behind a trusted proxy the hop it appended. */
export function clientIpOf(trustProxy: boolean) {
  return (req: IncomingMessage) => {
    if (trustProxy) {
      const xff = req.headers["x-forwarded-for"];
      const list = (Array.isArray(xff) ? xff.join(",") : xff ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      // The rightmost entry is the one our proxy added; earlier ones are client-supplied.
      if (list.length > 0) return list[list.length - 1]!;
    }
    return req.socket.remoteAddress ?? "?";
  };
}
