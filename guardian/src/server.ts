import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { z } from "zod";

import { BudgetedReviewer, type Reviewer, SimulatedReviewer } from "./ai.js";
import { GuardianChain, loadConfig } from "./chain.js";
import { PgStore } from "./pg-store.js";
import { PolicyRequestSchema, setPolicy, verifySignedMessage } from "./policy.js";
import { reviewWithdrawal } from "./review.js";
import { DEFAULT_POLICY, MemoryStore, type Store, verifyChain } from "./store.js";
import { botApi, LinkMessageSchema, TelegramBot } from "./telegram.js";
import { clientIpOf, withWeb } from "./web.js";

// The guardian's HTTP API. Small on purpose:
//
//   GET  /config             vault address, settings, guardian key, network
//   POST /reviews            { tx, reason } → review, co-sign and submit
//   GET  /reviews?owner=pkh  an owner's reviews
//   GET  /reviews/:id        one review with its full trace (hash chain verified)
//   GET  /owners/:pkh        an owner's policy (default if none), freeze and Telegram state
//   POST /owners/policy      set a policy with a CIP-8 signature (also lifts a freeze)
//   GET  /agent              the AI reviewer: model, prompt (text + sha256), tools
//   GET  /telegram           whether the Telegram channel is on, and the bot's name
//   POST /telegram/link      bind a Telegram chat: CIP-8 signature over its one-time code
//
// With STATIC_DIR set (production) the same process also serves the built
// dApp, and these routes move under /guardian (see ./web.ts).
//
// Hardening: localhost by default, CORS for one origin, 64 KB bodies, zod on
// every input, a per-IP rate limit, no secrets in responses or logs.

const MAX_BODY = 64 * 1024;
const ReviewRequestSchema = z.object({
  tx: z.string().regex(/^[0-9a-f]+$/).max(MAX_BODY),
  reason: z.string().max(500),
});
const PKH = /^[0-9a-f]{56}$/;
const UUID = /^[0-9a-f-]{36}$/;

const json = (value: unknown) =>
  JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "Body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  } catch {
    throw new HttpError(400, "Body is not JSON");
  }
}

/** Fixed window, per IP: generous for a person, a wall for a script. */
export function rateLimiter(perMinute: number) {
  const hits = new Map<string, { n: number; since: number }>();
  return (ip: string) => {
    const now = Date.now();
    const h = hits.get(ip);
    if (!h || now - h.since > 60_000) {
      hits.set(ip, { n: 1, since: now });
      return true;
    }
    h.n += 1;
    return h.n <= perMinute;
  };
}

export function createApp(deps: {
  store: Store;
  chain: Pick<GuardianChain, "context" | "decode" | "signAndSubmit" | "readSettings" | "settingsRef" | "vaultAddress" | "guardianPkh"> &
    Partial<Pick<GuardianChain, "addressActivity">>;
  reviewer: Reviewer | null;
  /** What GET /agent publishes about the reviewer. */
  agent?: unknown;
  telegram?: TelegramBot;
  telegramBot?: string;
  network: string;
  allowedOrigin: string;
  /** How to tell clients apart for the rate limit (behind a proxy: X-Forwarded-For). */
  clientIp?: (req: IncomingMessage) => string;
}) {
  const allow = rateLimiter(30);
  const clientIp = deps.clientIp ?? ((req: IncomingMessage) => req.socket.remoteAddress ?? "?");

  const routes = async (req: IncomingMessage, url: URL): Promise<[number, unknown]> => {
    const { store, chain } = deps;
    const path = url.pathname;

    if (req.method === "GET" && path === "/config") {
      const settings = await chain.readSettings();
      return [200, {
        network: deps.network,
        vaultAddress: chain.vaultAddress,
        settings: chain.settingsRef,
        guardian: chain.guardianPkh,
        paused: settings.paused,
        reviewer: deps.reviewer?.name ?? "off",
      }];
    }

    if (req.method === "POST" && path === "/reviews") {
      const parsed = ReviewRequestSchema.safeParse(await readBody(req));
      if (!parsed.success) throw new HttpError(400, "Expected { tx: hex, reason: string }");
      const outcome = await reviewWithdrawal(parsed.data, {
        store,
        reviewer: deps.reviewer,
        context: (id) => chain.context(id),
        decode: (id, tx) => chain.decode(id, tx),
        signAndSubmit: (id, tx) => chain.signAndSubmit(id, tx),
        addressActivity: chain.addressActivity ? (id, a) => chain.addressActivity!(id, a) : undefined,
      });
      const review = await store.getReview(outcome.reviewId);
      if (review && deps.telegram) await deps.telegram.notifyReview(review, outcome);
      return [outcome.approved ? 200 : 422, outcome];
    }

    if (req.method === "GET" && path === "/agent") {
      const budget = deps.reviewer instanceof BudgetedReviewer
        ? { dailyBudget: deps.reviewer.perDay, remainingToday: deps.reviewer.remaining() }
        : {};
      return [200, { ...(deps.agent as object ?? { reviewer: deps.reviewer?.name ?? "off" }), ...budget }];
    }

    if (req.method === "GET" && path === "/telegram") {
      return [200, { enabled: Boolean(deps.telegram), bot: deps.telegramBot ?? null }];
    }

    if (req.method === "POST" && path === "/telegram/link") {
      if (!deps.telegram) throw new HttpError(404, "Telegram is not enabled");
      const parsed = PolicyRequestSchema.safeParse(await readBody(req));
      if (!parsed.success) throw new HttpError(400, "Expected { payload, signature, address }");
      const verified = await verifySignedMessage(parsed.data, LinkMessageSchema, new Date());
      if (!verified.ok) throw new HttpError(403, verified.error);
      const linked = await deps.telegram.completeLink(verified.message.owner, verified.message.code);
      if (!linked) throw new HttpError(403, "Unknown or expired code: ask the bot for a new one with /link");
      return [200, { linked: true }];
    }

    if (req.method === "GET" && path === "/reviews") {
      const owner = url.searchParams.get("owner") ?? "";
      if (!PKH.test(owner)) throw new HttpError(400, "owner must be a payment key hash");
      return [200, await store.listReviews(owner)];
    }

    const reviewMatch = /^\/reviews\/([^/]+)$/.exec(path);
    if (req.method === "GET" && reviewMatch) {
      const id = reviewMatch[1]!;
      if (!UUID.test(id)) throw new HttpError(400, "Bad id");
      const review = await store.getReview(id);
      if (!review) throw new HttpError(404, "No such review");
      const events = await store.events(id);
      const broken = verifyChain(events);
      return [200, {
        review,
        trace: events,
        integrity: broken === -1 ? { ok: true } : { ok: false, firstBadEvent: broken },
        chainCalls: await store.chainCalls(id),
        aiCalls: await store.aiCalls(id),
        aiSteps: await store.aiSteps(id),
      }];
    }

    const ownerMatch = /^\/owners\/([0-9a-f]{56})$/.exec(path);
    if (req.method === "GET" && ownerMatch) {
      const pkh = ownerMatch[1]!;
      const owner = await store.getOwner(pkh);
      const telegramLinked = (await store.telegramChat(pkh)) !== undefined;
      return [200, {
        pkh,
        policy: owner?.policy ?? DEFAULT_POLICY,
        policySignedAt: owner && owner.policySignedAt.getTime() > 0 ? owner.policySignedAt : null,
        frozenAt: owner?.frozenAt ?? null,
        telegramLinked,
      }];
    }

    if (req.method === "POST" && path === "/owners/policy") {
      const parsed = PolicyRequestSchema.safeParse(await readBody(req));
      if (!parsed.success) throw new HttpError(400, "Expected { payload, signature, address }");
      const result = await setPolicy(parsed.data, store);
      if (!result.ok) throw new HttpError(403, result.error);
      await deps.telegram?.notifyPolicy(result.owner.pkh);
      return [200, result.owner];
    }

    throw new HttpError(404, "Not found");
  };

  return async (req: IncomingMessage, res: ServerResponse) => {
    const origin = req.headers.origin;
    if (origin === deps.allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    if (!allow(clientIp(req))) {
      res.writeHead(429).end(json({ error: "Too many requests" }));
      return;
    }
    try {
      const [status, body] = await routes(req, new URL(req.url ?? "/", "http://localhost"));
      res.writeHead(status).end(json(body));
    } catch (err) {
      if (err instanceof HttpError) {
        res.writeHead(err.status).end(json({ error: err.message }));
      } else {
        // Never leak internals: log here, answer generically.
        console.error(err);
        res.writeHead(500).end(json({ error: "Internal error" }));
      }
    }
  };
}

async function main() {
  const config = loadConfig();
  let store: Store = new MemoryStore();
  if (config.databaseUrl) {
    const pgStore = PgStore.connect(config.databaseUrl);
    if (process.env.DB_MIGRATE === "1") {
      await pgStore.migrate(readFileSync(new URL("../db/schema.sql", import.meta.url), "utf-8"));
      console.log("  schema applied (db/schema.sql)");
    }
    store = pgStore;
  }
  const chain = await GuardianChain.start(config, store);
  let reviewer: Reviewer | null = null;
  let agent: unknown = { reviewer: config.ai };
  if (config.ai === "simulated") reviewer = new SimulatedReviewer();
  if (config.ai === "claude") {
    const { ClaudeReviewer, agentCard } = await import("./claude.js");
    reviewer = new ClaudeReviewer();
    agent = { reviewer: "claude", ...agentCard() };
    if (config.aiDailyBudget > 0) reviewer = new BudgetedReviewer(reviewer, new SimulatedReviewer(), config.aiDailyBudget);
  }
  let telegram: TelegramBot | undefined;
  if (config.telegramToken) {
    telegram = new TelegramBot(botApi(config.telegramToken), store, async () => (await chain.readSettings()).paused);
    void telegram.start();
  }
  const app = createApp({
    store,
    chain,
    reviewer,
    agent,
    telegram,
    telegramBot: config.telegramBot,
    network: config.network,
    allowedOrigin: config.allowedOrigin,
    clientIp: clientIpOf(config.trustProxy),
  });
  const handler = config.staticDir
    ? withWeb(app, {
        staticDir: config.staticDir,
        koiosUrl: `https://${config.network}.koios.rest`,
        clientIp: clientIpOf(config.trustProxy),
        allow: rateLimiter(240),
      })
    : app;
  createServer(handler).listen(config.port, config.host, () => {
    console.log(`Guardian ${chain.guardianPkh} on http://${config.host}:${config.port}${config.staticDir ? " (serving the dApp)" : ""}`);
    console.log(`  network ${config.network} · vault ${chain.vaultAddress}`);
    console.log(`  trail: ${config.databaseUrl ? "postgres" : "memory"} · reviewer: ${reviewer?.name ?? "off"} · telegram: ${telegram ? "on" : "off"}`);
  });
}

if (process.argv[1]?.endsWith("server.ts") || process.argv[1]?.endsWith("server.js")) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
