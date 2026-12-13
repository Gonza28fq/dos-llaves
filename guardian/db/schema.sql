-- Dos Llaves guardian — audit trail schema (PostgreSQL 14+).
--
-- Every withdrawal request becomes a `review`. Everything the guardian does
-- while handling it is recorded as it happens:
--   review_events  each check, decision and signature, in order (the trace)
--   chain_calls    every request the guardian made to the chain provider
--   ai_calls       every call to the AI reviewer: verdict, tokens, latency,
--                  and which prompt (version + sha256) it ran with
--   ai_steps       the agent's run, step by step: the exact context it was
--                  given, each model turn, each tool it called and the result
--
-- Owners can also link a Telegram chat (telegram_links): the guardian notifies
-- every decision there, and /freeze from that chat makes it refuse everything
-- for that owner until they re-sign their policy with their wallet.
-- notifications records every message the guardian sent.
--
-- Integrity: review_events and chain_calls are append-only (UPDATE/DELETE are
-- refused by triggers) and review_events form a hash chain per review:
--   hash = sha256(prev_hash || canonical JSON of the event)
-- so editing or removing a past event breaks every hash after it. The service
-- re-verifies the chain when it serves a trace (GET /reviews/:id).

CREATE TABLE IF NOT EXISTS owners (
  pkh               text PRIMARY KEY CHECK (pkh ~ '^[0-9a-f]{56}$'),
  -- { dailyLimitLovelace, newDestinationMaxLovelace, allowlist[], note }
  policy            jsonb NOT NULL,
  -- Policies are changed only with a CIP-8 signature by the owner's key; the
  -- signed timestamp must increase, so an old signed policy cannot be replayed.
  policy_signed_at  timestamptz NOT NULL,
  -- Set by /freeze on the owner's linked Telegram chat; while set, every
  -- withdrawal is refused. Only a newly signed policy clears it.
  frozen_at         timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reviews (
  id             uuid PRIMARY KEY,
  owner_pkh      text CHECK (owner_pkh ~ '^[0-9a-f]{56}$'),
  -- the vault UTxO being spent, "txhash#index"
  vault_ref      text,
  destination    text,
  lovelace       numeric(20) CHECK (lovelace >= 0),
  reason         text,
  -- body hash of the transaction that was reviewed (and, if approved, submitted)
  tx_hash        text CHECK (tx_hash ~ '^[0-9a-f]{64}$'),
  status         text NOT NULL CHECK (status IN
                   ('received', 'rejected', 'approved', 'submitted', 'failed')),
  risk           text CHECK (risk IN ('low', 'medium', 'high')),
  decided_by     text CHECK (decided_by IN ('checks', 'policy', 'ai')),
  summary        text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reviews_owner_created ON reviews (owner_pkh, created_at DESC);
-- One review can move a given vault at most once.
CREATE UNIQUE INDEX IF NOT EXISTS reviews_vault_submitted
  ON reviews (vault_ref) WHERE status = 'submitted';

CREATE TABLE IF NOT EXISTS review_events (
  review_id    uuid NOT NULL REFERENCES reviews (id),
  seq          integer NOT NULL CHECK (seq >= 0),
  -- e.g. decode, owner_signed, single_vault_input, outputs, daily_limit, ai_review, sign, submit
  step         text NOT NULL,
  outcome      text NOT NULL CHECK (outcome IN ('pass', 'fail', 'info')),
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  duration_ms  integer,
  at           timestamptz NOT NULL,
  prev_hash    text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  hash         text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (review_id, seq)
);

CREATE TABLE IF NOT EXISTS chain_calls (
  id           bigserial PRIMARY KEY,
  review_id    uuid REFERENCES reviews (id),
  -- provider method: fetchAddressUTxOs, fetchUTxOs, fetchProtocolParameters, submitTx, get, ...
  method       text NOT NULL,
  -- arguments, with nothing secret in them (addresses, tx hashes, CBOR)
  args         jsonb NOT NULL DEFAULT '[]'::jsonb,
  ok           boolean NOT NULL,
  error        text,
  duration_ms  integer NOT NULL,
  at           timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS chain_calls_review ON chain_calls (review_id, id);

CREATE TABLE IF NOT EXISTS ai_calls (
  id                  bigserial PRIMARY KEY,
  review_id           uuid NOT NULL REFERENCES reviews (id),
  reviewer            text NOT NULL,          -- simulated | claude
  model               text,
  approve             boolean NOT NULL,
  risk                text NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
  rationale           text NOT NULL,
  signals             jsonb NOT NULL DEFAULT '[]'::jsonb,
  input_tokens        integer,
  output_tokens       integer,
  cache_read_tokens   integer,
  -- the system prompt it ran with: version tag and sha256 of its exact text
  prompt_version      text,
  prompt_sha256       text CHECK (prompt_sha256 ~ '^[0-9a-f]{64}$'),
  turns               integer,
  tool_calls          integer,
  duration_ms         integer NOT NULL,
  at                  timestamptz NOT NULL
);

-- The agent's run, step by step. kind:
--   context      what the model was given: model, effort, prompt version and
--                hash, tool names, and the withdrawal facts as sent
--   turn         one model response: stop reason, tokens
--   tool_call    a tool the model asked for, with its input
--   tool_result  what the guardian answered (or the error)
-- Tools are read-only and scoped to the review being decided: the model cannot
-- look up other owners, sign, or move funds.
CREATE TABLE IF NOT EXISTS ai_steps (
  review_id   uuid NOT NULL REFERENCES reviews (id),
  seq         integer NOT NULL CHECK (seq >= 0),
  kind        text NOT NULL CHECK (kind IN ('context', 'turn', 'tool_call', 'tool_result')),
  name        text,
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  at          timestamptz NOT NULL,
  PRIMARY KEY (review_id, seq)
);

-- One Telegram chat per owner, linked with a CIP-8 signature over a one-time
-- code the bot gave that chat (proves both ends: the chat and the key).
CREATE TABLE IF NOT EXISTS telegram_links (
  owner_pkh   text PRIMARY KEY CHECK (owner_pkh ~ '^[0-9a-f]{56}$'),
  chat_id     bigint NOT NULL UNIQUE,
  linked_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notifications (
  id          bigserial PRIMARY KEY,
  owner_pkh   text NOT NULL,
  channel     text NOT NULL CHECK (channel IN ('telegram')),
  -- review | policy | freeze | link
  kind        text NOT NULL,
  review_id   uuid REFERENCES reviews (id),
  ok          boolean NOT NULL,
  error       text,
  at          timestamptz NOT NULL
);

-- Append-only: the trace cannot be rewritten through the database either.
CREATE OR REPLACE FUNCTION refuse_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS review_events_append_only ON review_events;
CREATE TRIGGER review_events_append_only BEFORE UPDATE OR DELETE ON review_events
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

DROP TRIGGER IF EXISTS chain_calls_append_only ON chain_calls;
CREATE TRIGGER chain_calls_append_only BEFORE UPDATE OR DELETE ON chain_calls
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

DROP TRIGGER IF EXISTS ai_calls_append_only ON ai_calls;
CREATE TRIGGER ai_calls_append_only BEFORE UPDATE OR DELETE ON ai_calls
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

DROP TRIGGER IF EXISTS ai_steps_append_only ON ai_steps;
CREATE TRIGGER ai_steps_append_only BEFORE UPDATE OR DELETE ON ai_steps
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

DROP TRIGGER IF EXISTS notifications_append_only ON notifications;
CREATE TRIGGER notifications_append_only BEFORE UPDATE OR DELETE ON notifications
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- What the guardian approved per owner in the last 24 h (daily limit check).
CREATE OR REPLACE VIEW owner_spent_24h AS
  SELECT owner_pkh, COALESCE(SUM(lovelace), 0) AS lovelace
  FROM reviews
  WHERE status IN ('approved', 'submitted') AND created_at > now() - interval '24 hours'
  GROUP BY owner_pkh;
