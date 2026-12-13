import { randomInt } from "node:crypto";

import { z } from "zod";

import type { ReviewOutcome } from "./review.js";
import type { Review, Store } from "./store.js";

// The guardian's Telegram channel: alerts and a panic button, never approvals.
//
//   /link     one-time code; the owner signs it with their wallet in the dApp,
//             which binds this chat to their key (CIP-8, POST /telegram/link)
//   /status   protocol pause flag, link and freeze state
//   /reviews  the last decisions for the linked owner
//   /freeze   refuse every withdrawal for the linked owner, at once
//   /unlink   forget this chat
//
// Asymmetry on purpose: the chat can only make the guardian STRICTER. Freezing
// needs just the linked chat (a stolen phone can at worst lock the owner's own
// funds until they re-sign); unfreezing needs the wallet key (a newly signed
// policy). The bot never signs, approves or reveals anything about other owners.
//
// Long polling, no webhook: nothing to expose to the internet.

const CODE_TTL_MS = 10 * 60_000;

export const LinkMessageSchema = z.object({
  action: z.literal("dos-llaves/link-telegram"),
  owner: z.string().regex(/^[0-9a-f]{56}$/),
  code: z.string().regex(/^\d{6}$/),
  signedAt: z.string().datetime(),
});

type Lang = "es" | "en";

const TEXT = {
  es: {
    help:
      "🔑🔑 Dos Llaves — canal del guardián.\n\n/link vincular tu billetera\n/status estado\n/reviews últimas decisiones\n/freeze ⛔ congelar todos tus retiros ya\n/unlink desvincular\n\nEste chat nunca aprueba nada: solo avisa y puede frenar.",
    code: (c: string) =>
      `Tu código: ${c}\n\nAbrí la dApp → Política → Telegram, pegalo y firmalo con tu billetera. Vence en 10 minutos.`,
    linked: "✅ Chat vinculado. Vas a recibir aviso de cada pedido de retiro.",
    notLinked: "Este chat no está vinculado. Usá /link.",
    status: (paused: boolean, frozen: boolean) =>
      `Protocolo: ${paused ? "⏸ en pausa (solo escape)" : "▶ activo"}\nTus retiros: ${frozen ? "⛔ congelados" : "✅ habilitados"}`,
    frozen:
      "⛔ Retiros congelados. El guardián va a rechazar todo pedido.\nPara reactivar, volvé a firmar tu política desde la dApp con tu billetera.",
    unlinked: "Chat desvinculado.",
    none: "Sin pedidos todavía.",
    approved: "✅ Retiro aprobado y enviado",
    rejected: "⛔ Retiro rechazado",
    failed: "⚠ Aprobado, pero no se pudo enviar",
    notYou: "¿No fuiste vos? /freeze",
    policy: "🛡 Tu política del guardián cambió (firmada con tu billetera). ¿No fuiste vos? /freeze",
  },
  en: {
    help:
      "🔑🔑 Dos Llaves — guardian channel.\n\n/link link your wallet\n/status status\n/reviews latest decisions\n/freeze ⛔ freeze all your withdrawals now\n/unlink unlink\n\nThis chat never approves anything: it only alerts and can stop.",
    code: (c: string) =>
      `Your code: ${c}\n\nOpen the dApp → Policy → Telegram, paste it and sign it with your wallet. It expires in 10 minutes.`,
    linked: "✅ Chat linked. You will be told about every withdrawal request.",
    notLinked: "This chat is not linked. Use /link.",
    status: (paused: boolean, frozen: boolean) =>
      `Protocol: ${paused ? "⏸ paused (escape only)" : "▶ active"}\nYour withdrawals: ${frozen ? "⛔ frozen" : "✅ enabled"}`,
    frozen:
      "⛔ Withdrawals frozen. The guardian will refuse every request.\nTo resume, sign your policy again from the dApp with your wallet.",
    unlinked: "Chat unlinked.",
    none: "No requests yet.",
    approved: "✅ Withdrawal approved and submitted",
    rejected: "⛔ Withdrawal refused",
    failed: "⚠ Approved, but submission failed",
    notYou: "Wasn't you? /freeze",
    policy: "🛡 Your guardian policy changed (signed with your wallet). Wasn't you? /freeze",
  },
} as const;

/** The two Bot API calls we use; injectable so tests need no network. */
export type TelegramApi = {
  getUpdates(offset: number, timeoutSec: number): Promise<Update[]>;
  sendMessage(chatId: number, text: string): Promise<void>;
};

export type Update = {
  update_id: number;
  message?: { chat: { id: number; type: string }; text?: string; from?: { language_code?: string } };
};

export function botApi(token: string): TelegramApi {
  const base = `https://api.telegram.org/bot${token}`;
  const call = async (method: string, body: unknown) => {
    const res = await fetch(`${base}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { ok: boolean; result?: unknown; description?: string };
    // Never echo the URL: it contains the bot token.
    if (!json.ok) throw new Error(`Telegram ${method} failed: ${json.description ?? res.status}`);
    return json.result;
  };
  return {
    getUpdates: async (offset, timeoutSec) =>
      (await call("getUpdates", { offset, timeout: timeoutSec, allowed_updates: ["message"] })) as Update[],
    sendMessage: async (chatId, text) => {
      await call("sendMessage", { chat_id: chatId, text, disable_web_page_preview: true });
    },
  };
}

const ada = (lovelace?: bigint) => (lovelace === undefined ? "?" : (Number(lovelace / 1000n) / 1000).toLocaleString("en"));
const short = (s?: string) => (s ? `${s.slice(0, 14)}…${s.slice(-6)}` : "—");

export class TelegramBot {
  private codes = new Map<string, { chatId: number; expires: number }>();
  private langs = new Map<number, Lang>();
  private offset = 0;
  private running = false;

  constructor(
    private readonly api: TelegramApi,
    private readonly store: Store,
    private readonly readPaused: () => Promise<boolean>,
    private readonly now: () => number = Date.now,
  ) {}

  private t(chatId: number) {
    return TEXT[this.langs.get(chatId) ?? "es"];
  }

  /** A fresh single-use code for `chatId`; any earlier code of that chat dies. */
  issueCode(chatId: number): string {
    for (const [c, v] of this.codes) if (v.chatId === chatId || v.expires < this.now()) this.codes.delete(c);
    let code: string;
    do code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    while (this.codes.has(code));
    this.codes.set(code, { chatId, expires: this.now() + CODE_TTL_MS });
    return code;
  }

  /** Spend a code: the chat it was issued to, or undefined if unknown/expired. */
  consumeCode(code: string): number | undefined {
    const entry = this.codes.get(code);
    this.codes.delete(code);
    if (!entry || entry.expires < this.now()) return undefined;
    return entry.chatId;
  }

  /** Called by POST /telegram/link once the owner's signature over the code verified. */
  async completeLink(ownerPkh: string, code: string): Promise<boolean> {
    const chatId = this.consumeCode(code);
    if (chatId === undefined) return false;
    await this.store.linkTelegram(ownerPkh, chatId);
    await this.send(ownerPkh, chatId, "link", this.t(chatId).linked);
    return true;
  }

  async handle(update: Update): Promise<void> {
    const msg = update.message;
    if (!msg?.text || msg.chat.type !== "private") return; // private chats only
    const chatId = msg.chat.id;
    this.langs.set(chatId, msg.from?.language_code?.startsWith("es") ? "es" : "en");
    const t = this.t(chatId);
    const command = msg.text.trim().split(/[\s@]/)[0]!.toLowerCase();
    const owner = await this.store.ownerByChat(chatId);
    const reply = (text: string) => this.api.sendMessage(chatId, text);

    switch (command) {
      case "/link":
        return reply(t.code(this.issueCode(chatId)));
      case "/status": {
        const paused = await this.readPaused();
        const frozen = owner ? Boolean((await this.store.getOwner(owner))?.frozenAt) : false;
        return reply(t.status(paused, frozen) + (owner ? `\n🔑 ${owner.slice(0, 10)}…` : `\n${t.notLinked}`));
      }
      case "/reviews": {
        if (!owner) return reply(t.notLinked);
        const list = await this.store.listReviews(owner, 5);
        if (list.length === 0) return reply(t.none);
        return reply(list.map((r) => `${icon(r)} ${ada(r.lovelace)} ₳ → ${short(r.destination)} · ${r.createdAt.toISOString().slice(0, 16).replace("T", " ")}`).join("\n"));
      }
      case "/freeze": {
        if (!owner) return reply(t.notLinked);
        await this.store.setFrozen(owner, new Date(this.now()));
        await this.store.addNotification({ ownerPkh: owner, channel: "telegram", kind: "freeze", ok: true, at: new Date(this.now()) });
        return reply(t.frozen);
      }
      case "/unlink":
        await this.store.unlinkTelegram(chatId);
        return reply(t.unlinked);
      default:
        return reply(t.help);
    }
  }

  /** Tell the owner about a decision, if they linked a chat. */
  async notifyReview(review: Review, outcome: ReviewOutcome): Promise<void> {
    if (!review.ownerPkh) return;
    const chatId = await this.store.telegramChat(review.ownerPkh);
    if (chatId === undefined) return;
    const t = this.t(chatId);
    const head = outcome.submitted ? t.approved : outcome.approved ? t.failed : t.rejected;
    const lines = [
      `${head}: ${ada(review.lovelace)} ₳`,
      `→ ${short(review.destination)}`,
      review.reason ? `“${review.reason.slice(0, 120)}”` : "",
      outcome.summary,
      outcome.submitted && outcome.txHash ? `tx ${outcome.txHash.slice(0, 16)}…` : "",
      t.notYou,
    ].filter(Boolean);
    await this.send(review.ownerPkh, chatId, "review", lines.join("\n"), review.id);
  }

  async notifyPolicy(ownerPkh: string): Promise<void> {
    const chatId = await this.store.telegramChat(ownerPkh);
    if (chatId !== undefined) await this.send(ownerPkh, chatId, "policy", this.t(chatId).policy);
  }

  private async send(ownerPkh: string, chatId: number, kind: "review" | "policy" | "link", text: string, reviewId?: string) {
    try {
      await this.api.sendMessage(chatId, text);
      await this.store.addNotification({ ownerPkh, channel: "telegram", kind, reviewId, ok: true, at: new Date(this.now()) });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      await this.store.addNotification({ ownerPkh, channel: "telegram", kind, reviewId, ok: false, error, at: new Date(this.now()) });
    }
  }

  /** Long-poll forever; errors are logged and retried, never fatal. */
  async start(): Promise<void> {
    this.running = true;
    while (this.running) {
      try {
        const updates = await this.api.getUpdates(this.offset, 30);
        for (const u of updates) {
          this.offset = u.update_id + 1;
          await this.handle(u).catch((err) => console.error("telegram: handling failed:", err instanceof Error ? err.message : err));
        }
      } catch (err) {
        console.error("telegram:", err instanceof Error ? err.message : err);
        await new Promise((r) => setTimeout(r, 5_000));
      }
    }
  }

  stop() {
    this.running = false;
  }
}

function icon(r: Review) {
  return r.status === "submitted" ? "✅" : r.status === "rejected" ? "⛔" : r.status === "failed" ? "⚠" : "…";
}
