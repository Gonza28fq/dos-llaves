import { randomUUID } from "node:crypto";

import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { PgStore } from "../src/pg-store.js";
import { verifyChain } from "../src/store.js";

// Runs against a real Postgres when DATABASE_URL is set (CI starts one with
// db/schema.sql applied; locally: `just db`). Skips otherwise.
const url = (process.env.DATABASE_URL ?? "").trim();

(url ? describe : describe.skip)("PgStore (Postgres audit trail)", () => {
  const store = PgStore.connect(url);
  const raw = new pg.Pool({ connectionString: url });
  afterAll(async () => {
    await store.close();
    await raw.end();
  });

  it("stores a review with a verifiable hash chain", async () => {
    const id = randomUUID();
    await store.createReview({ id, status: "received", reason: "rent", createdAt: new Date() });
    for (const step of ["received", "decode", "owner_signed", "decision"]) {
      await store.appendEvent({ reviewId: id, step, outcome: "pass", detail: { step }, at: new Date() });
    }
    await store.updateReview(id, { status: "submitted", ownerPkh: "aa".repeat(28), lovelace: 5_000_000n });
    const events = await store.events(id);
    expect(events).toHaveLength(4);
    expect(verifyChain(events)).toBe(-1);
    expect(await store.approvedSince("aa".repeat(28), new Date(Date.now() - 60_000))).toBeGreaterThanOrEqual(5_000_000n);
  });

  it("refuses to rewrite or delete the trace", async () => {
    const id = randomUUID();
    await store.createReview({ id, status: "received", createdAt: new Date() });
    await store.appendEvent({ reviewId: id, step: "received", outcome: "info", detail: {}, at: new Date() });
    await expect(raw.query("UPDATE review_events SET detail = '{\"forged\":true}' WHERE review_id = $1", [id]))
      .rejects.toThrow(/append-only/);
    await expect(raw.query("DELETE FROM review_events WHERE review_id = $1", [id])).rejects.toThrow(/append-only/);
  });

  it("keeps sequence and chain intact under concurrent appends", async () => {
    const id = randomUUID();
    await store.createReview({ id, status: "received", createdAt: new Date() });
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.appendEvent({ reviewId: id, step: `s${i}`, outcome: "info", detail: { i }, at: new Date() }),
      ),
    );
    const events = await store.events(id);
    expect(events.map((e) => e.seq)).toEqual([...Array(10).keys()]);
    expect(verifyChain(events)).toBe(-1);
  });

  it("records the agent's steps append-only, in order", async () => {
    const id = randomUUID();
    await store.createReview({ id, status: "received", createdAt: new Date() });
    await Promise.all(
      (["context", "turn", "tool_call", "tool_result"] as const).map((kind) =>
        store.addAiStep({ reviewId: id, kind, name: kind.startsWith("tool") ? "owner_history" : undefined, data: { kind }, at: new Date() }),
      ),
    );
    const steps = await store.aiSteps(id);
    expect(steps.map((s) => s.seq)).toEqual([0, 1, 2, 3]);
    await expect(raw.query("DELETE FROM ai_steps WHERE review_id = $1", [id])).rejects.toThrow(/append-only/);
  });

  it("freezes an owner, links one chat per owner, logs notifications", async () => {
    const pkh = randomUUID().replace(/-/g, "").padEnd(56, "0").slice(0, 56);
    await store.setFrozen(pkh, new Date());
    expect((await store.getOwner(pkh))?.frozenAt).toBeInstanceOf(Date);
    const chat = Math.floor(Math.random() * 1e9);
    await store.linkTelegram(pkh, chat);
    await store.linkTelegram(pkh, chat + 1); // relinking moves the owner to the new chat
    expect(await store.telegramChat(pkh)).toBe(chat + 1);
    expect(await store.ownerByChat(chat)).toBeUndefined();
    await store.addNotification({ ownerPkh: pkh, channel: "telegram", kind: "freeze", ok: true, at: new Date() });
    await expect(raw.query("UPDATE notifications SET ok = false WHERE owner_pkh = $1", [pkh])).rejects.toThrow(/append-only/);
  });
});
