import pg from "pg";

import {
  type AiCall,
  type AiStep,
  type ChainCall,
  DEFAULT_POLICY,
  eventHash,
  GENESIS_HASH,
  type Notification,
  type Owner,
  type Review,
  type Store,
  type TraceEvent,
  UNSIGNED,
} from "./store.js";

// Postgres implementation of the audit trail (schema: ../db/schema.sql). Every
// query is parameterised; nothing from a request is ever spliced into SQL.

const REVIEW_COLUMNS: Record<string, string> = {
  ownerPkh: "owner_pkh",
  vaultRef: "vault_ref",
  destination: "destination",
  lovelace: "lovelace",
  reason: "reason",
  txHash: "tx_hash",
  status: "status",
  risk: "risk",
  decidedBy: "decided_by",
  summary: "summary",
};

type Row = Record<string, any>;

function toReview(r: Row): Review {
  return {
    id: r.id,
    ownerPkh: r.owner_pkh ?? undefined,
    vaultRef: r.vault_ref ?? undefined,
    destination: r.destination ?? undefined,
    lovelace: r.lovelace === null ? undefined : BigInt(r.lovelace),
    reason: r.reason ?? undefined,
    txHash: r.tx_hash ?? undefined,
    status: r.status,
    risk: r.risk ?? undefined,
    decidedBy: r.decided_by ?? undefined,
    summary: r.summary ?? undefined,
    createdAt: r.created_at,
  };
}

export class PgStore implements Store {
  constructor(private readonly pool: pg.Pool) {}

  static connect(url: string): PgStore {
    return new PgStore(new pg.Pool({ connectionString: url, max: 5 }));
  }

  close() {
    return this.pool.end();
  }

  /** Applies db/schema.sql (idempotent). For hosts where the database isn't reachable from outside. */
  async migrate(schemaSql: string) {
    await this.pool.query(schemaSql);
  }

  async getOwner(pkh: string): Promise<Owner | undefined> {
    const { rows } = await this.pool.query("SELECT * FROM owners WHERE pkh = $1", [pkh]);
    const r = rows[0];
    return r && { pkh: r.pkh, policy: r.policy, policySignedAt: r.policy_signed_at, frozenAt: r.frozen_at };
  }

  async saveOwner(o: Owner) {
    await this.pool.query(
      `INSERT INTO owners (pkh, policy, policy_signed_at, frozen_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (pkh) DO UPDATE
         SET policy = EXCLUDED.policy, policy_signed_at = EXCLUDED.policy_signed_at,
             frozen_at = EXCLUDED.frozen_at, updated_at = now()`,
      [o.pkh, JSON.stringify(o.policy), o.policySignedAt, o.frozenAt ?? null],
    );
  }

  async createReview(r: Review) {
    await this.pool.query(
      `INSERT INTO reviews (id, owner_pkh, vault_ref, destination, lovelace, reason, tx_hash, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [r.id, r.ownerPkh ?? null, r.vaultRef ?? null, r.destination ?? null,
       r.lovelace?.toString() ?? null, r.reason ?? null, r.txHash ?? null, r.status, r.createdAt],
    );
  }

  async updateReview(id: string, patch: Partial<Review>) {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = REVIEW_COLUMNS[key];
      if (!column || value === undefined) continue;
      values.push(typeof value === "bigint" ? value.toString() : value);
      sets.push(`${column} = $${values.length}`);
    }
    if (sets.length === 0) return;
    values.push(id);
    await this.pool.query(
      `UPDATE reviews SET ${sets.join(", ")}, updated_at = now() WHERE id = $${values.length}`,
      values,
    );
  }

  async getReview(id: string) {
    const { rows } = await this.pool.query("SELECT * FROM reviews WHERE id = $1", [id]);
    return rows[0] && toReview(rows[0]);
  }

  async listReviews(ownerPkh: string, limit = 50) {
    const { rows } = await this.pool.query(
      "SELECT * FROM reviews WHERE owner_pkh = $1 ORDER BY created_at DESC LIMIT $2",
      [ownerPkh, limit],
    );
    return rows.map(toReview);
  }

  async approvedSince(ownerPkh: string, since: Date) {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(SUM(lovelace), 0)::text AS sum FROM reviews
       WHERE owner_pkh = $1 AND status IN ('approved', 'submitted') AND created_at > $2`,
      [ownerPkh, since],
    );
    return BigInt(rows[0].sum);
  }

  async appendEvent(e: Omit<TraceEvent, "seq" | "prevHash" | "hash">): Promise<TraceEvent> {
    // Serialise appends per review so seq and prev_hash never race.
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [e.reviewId]);
      const { rows } = await client.query(
        "SELECT seq, hash FROM review_events WHERE review_id = $1 ORDER BY seq DESC LIMIT 1",
        [e.reviewId],
      );
      const seq = rows[0] ? rows[0].seq + 1 : 0;
      const prevHash = rows[0]?.hash ?? GENESIS_HASH;
      const hash = eventHash(prevHash, { ...e, seq });
      await client.query(
        `INSERT INTO review_events (review_id, seq, step, outcome, detail, duration_ms, at, prev_hash, hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [e.reviewId, seq, e.step, e.outcome, JSON.stringify(e.detail), e.durationMs ?? null, e.at, prevHash, hash],
      );
      await client.query("COMMIT");
      return { ...e, seq, prevHash, hash };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async events(reviewId: string): Promise<TraceEvent[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM review_events WHERE review_id = $1 ORDER BY seq",
      [reviewId],
    );
    return rows.map((r: Row) => ({
      reviewId: r.review_id,
      seq: r.seq,
      step: r.step,
      outcome: r.outcome,
      detail: r.detail,
      durationMs: r.duration_ms ?? undefined,
      at: r.at,
      prevHash: r.prev_hash,
      hash: r.hash,
    }));
  }

  async addChainCall(c: ChainCall) {
    await this.pool.query(
      `INSERT INTO chain_calls (review_id, method, args, ok, error, duration_ms, at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [c.reviewId ?? null, c.method, JSON.stringify(c.args), c.ok, c.error ?? null, c.durationMs, c.at],
    );
  }

  async chainCalls(reviewId: string): Promise<ChainCall[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM chain_calls WHERE review_id = $1 ORDER BY id",
      [reviewId],
    );
    return rows.map((r: Row) => ({
      reviewId: r.review_id,
      method: r.method,
      args: r.args,
      ok: r.ok,
      error: r.error ?? undefined,
      durationMs: r.duration_ms,
      at: r.at,
    }));
  }

  async addAiCall(c: AiCall) {
    await this.pool.query(
      `INSERT INTO ai_calls (review_id, reviewer, model, approve, risk, rationale, signals,
         input_tokens, output_tokens, cache_read_tokens, prompt_version, prompt_sha256,
         turns, tool_calls, duration_ms, at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [c.reviewId, c.reviewer, c.model ?? null, c.approve, c.risk, c.rationale,
       JSON.stringify(c.signals), c.inputTokens ?? null, c.outputTokens ?? null,
       c.cacheReadTokens ?? null, c.promptVersion ?? null, c.promptSha256 ?? null,
       c.turns ?? null, c.toolCalls ?? null, c.durationMs, c.at],
    );
  }

  async aiCalls(reviewId: string): Promise<AiCall[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM ai_calls WHERE review_id = $1 ORDER BY id",
      [reviewId],
    );
    return rows.map((r: Row) => ({
      reviewId: r.review_id,
      reviewer: r.reviewer,
      model: r.model ?? undefined,
      approve: r.approve,
      risk: r.risk,
      rationale: r.rationale,
      signals: r.signals,
      inputTokens: r.input_tokens ?? undefined,
      outputTokens: r.output_tokens ?? undefined,
      cacheReadTokens: r.cache_read_tokens ?? undefined,
      promptVersion: r.prompt_version ?? undefined,
      promptSha256: r.prompt_sha256 ?? undefined,
      turns: r.turns ?? undefined,
      toolCalls: r.tool_calls ?? undefined,
      durationMs: r.duration_ms,
      at: r.at,
    }));
  }

  async addAiStep(s: Omit<AiStep, "seq">): Promise<AiStep> {
    // seq is computed in the INSERT; the advisory lock keeps concurrent steps of
    // one review from taking the same number.
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1 || ':ai'))", [s.reviewId]);
      const { rows } = await client.query(
        `INSERT INTO ai_steps (review_id, seq, kind, name, data, at)
         VALUES ($1, (SELECT COALESCE(MAX(seq) + 1, 0) FROM ai_steps WHERE review_id = $1), $2, $3, $4, $5)
         RETURNING seq`,
        [s.reviewId, s.kind, s.name ?? null, JSON.stringify(s.data), s.at],
      );
      await client.query("COMMIT");
      return { ...s, seq: rows[0].seq };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async aiSteps(reviewId: string): Promise<AiStep[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM ai_steps WHERE review_id = $1 ORDER BY seq",
      [reviewId],
    );
    return rows.map((r: Row) => ({
      reviewId: r.review_id,
      seq: r.seq,
      kind: r.kind,
      name: r.name ?? undefined,
      data: r.data,
      at: r.at,
    }));
  }

  async setFrozen(pkh: string, at: Date | null) {
    await this.pool.query(
      `INSERT INTO owners (pkh, policy, policy_signed_at, frozen_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (pkh) DO UPDATE SET frozen_at = EXCLUDED.frozen_at, updated_at = now()`,
      [pkh, JSON.stringify(DEFAULT_POLICY), UNSIGNED, at],
    );
  }

  async linkTelegram(ownerPkh: string, chatId: number) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM telegram_links WHERE chat_id = $1 OR owner_pkh = $2", [chatId, ownerPkh]);
      await client.query("INSERT INTO telegram_links (owner_pkh, chat_id) VALUES ($1, $2)", [ownerPkh, chatId]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async unlinkTelegram(chatId: number) {
    await this.pool.query("DELETE FROM telegram_links WHERE chat_id = $1", [chatId]);
  }

  async telegramChat(ownerPkh: string) {
    const { rows } = await this.pool.query("SELECT chat_id FROM telegram_links WHERE owner_pkh = $1", [ownerPkh]);
    return rows[0] ? Number(rows[0].chat_id) : undefined;
  }

  async ownerByChat(chatId: number) {
    const { rows } = await this.pool.query("SELECT owner_pkh FROM telegram_links WHERE chat_id = $1", [chatId]);
    return rows[0]?.owner_pkh as string | undefined;
  }

  async addNotification(n: Notification) {
    await this.pool.query(
      `INSERT INTO notifications (owner_pkh, channel, kind, review_id, ok, error, at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [n.ownerPkh, n.channel, n.kind, n.reviewId ?? null, n.ok, n.error ?? null, n.at],
    );
  }
}
