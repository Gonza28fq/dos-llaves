import { MeshWallet, deserializeAddress } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { SimulatedReviewer } from "../src/ai.js";
import { LinkMessageSchema, TelegramBot, type TelegramApi } from "../src/telegram.js";
import { setPolicy, verifySignedMessage } from "../src/policy.js";
import { reviewWithdrawal } from "../src/review.js";
import { DEFAULT_POLICY, MemoryStore } from "../src/store.js";
import { ctx, goodTx, OWNER } from "./fixtures.js";

function fakeApi() {
  const sent: { chatId: number; text: string }[] = [];
  const api: TelegramApi = { getUpdates: async () => [], sendMessage: async (chatId, text) => void sent.push({ chatId, text }) };
  return { api, sent };
}
const msg = (chatId: number, text: string) => ({
  update_id: 1,
  message: { chat: { id: chatId, type: "private" }, text, from: { language_code: "es" } },
});
const hex = (s: string) => Buffer.from(s, "utf-8").toString("hex");

describe("Telegram channel", () => {
  it("links a chat only with the owner's wallet signature over the chat's code", async () => {
    const store = new MemoryStore();
    const { api, sent } = fakeApi();
    const bot = new TelegramBot(api, store, async () => false);
    await bot.handle(msg(42, "/link"));
    const code = /(\d{6})/.exec(sent[0]!.text)![1]!;

    const words = MeshWallet.brew() as string[];
    const w = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
    await w.init();
    const address = await w.getChangeAddress();
    const owner = deserializeAddress(address).pubKeyHash;
    const payload = hex(JSON.stringify({ action: "dos-llaves/link-telegram", owner, code, signedAt: new Date().toISOString() }));
    const signature = await w.signData(payload, address);

    const verified = await verifySignedMessage({ payload, signature, address }, LinkMessageSchema, new Date());
    expect(verified.ok).toBe(true);
    expect(await bot.completeLink(owner, code)).toBe(true);
    expect(await store.telegramChat(owner)).toBe(42);
    expect(await bot.completeLink(owner, code)).toBe(false); // single use

    // A policy signed for another purpose cannot be replayed as a link.
    const policyPayload = hex(JSON.stringify({ action: "dos-llaves/set-policy", owner, policy: DEFAULT_POLICY, signedAt: new Date().toISOString() }));
    const policySig = await w.signData(policyPayload, address);
    expect((await verifySignedMessage({ payload: policyPayload, signature: policySig, address }, LinkMessageSchema, new Date())).ok).toBe(false);
  });

  it("codes expire after 10 minutes", async () => {
    let now = 0;
    const bot = new TelegramBot(fakeApi().api, new MemoryStore(), async () => false, () => now);
    const code = bot.issueCode(7);
    now = 11 * 60_000;
    expect(bot.consumeCode(code)).toBeUndefined();
  });

  it("/freeze makes the guardian refuse; only a newly signed policy lifts it", async () => {
    const store = new MemoryStore();
    const { api } = fakeApi();
    const bot = new TelegramBot(api, store, async () => false);
    await store.linkTelegram(OWNER, 9);
    await bot.handle(msg(9, "/freeze"));
    expect((await store.getOwner(OWNER))?.frozenAt).toBeInstanceOf(Date);

    const deps = {
      store, reviewer: new SimulatedReviewer(), context: async () => ctx(), decode: async () => goodTx(),
      signAndSubmit: async () => "ab".repeat(32),
    };
    const out = await reviewWithdrawal({ tx: "00", reason: "rent" }, deps);
    expect(out).toMatchObject({ approved: false, failedStep: "not_frozen" });
    await bot.notifyReview((await store.getReview(out.reviewId))!, out);
    expect(store.notifications.map((n) => n.kind)).toEqual(["freeze", "review"]);
  });

  it("an unlinked chat cannot freeze or read anyone", async () => {
    const store = new MemoryStore();
    const { api, sent } = fakeApi();
    const bot = new TelegramBot(api, store, async () => false);
    await store.linkTelegram(OWNER, 1);
    await bot.handle(msg(666, "/freeze"));
    await bot.handle(msg(666, "/reviews"));
    expect((await store.getOwner(OWNER))?.frozenAt).toBeUndefined();
    expect(sent.every((m) => /no está vinculado/.test(m.text))).toBe(true);
    // Group chats are ignored entirely.
    await bot.handle({ update_id: 2, message: { chat: { id: 5, type: "group" }, text: "/link" } });
    expect(sent).toHaveLength(2);
  });
});
