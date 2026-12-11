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
});
