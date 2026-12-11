-- Dos Llaves guardian — audit trail schema (PostgreSQL 14+).
--
-- Every withdrawal request becomes a `review`. Everything the guardian does
-- while handling it is recorded as it happens:
--   review_events  each check, decision and signature, in order (the trace)
--   chain_calls    every request the guardian made to the chain provider
--   ai_calls       every call to the AI reviewer, with tokens and latency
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
  duration_ms         integer NOT NULL,
  at                  timestamptz NOT NULL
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

-- What the guardian approved per owner in the last 24 h (daily limit check).
CREATE OR REPLACE VIEW owner_spent_24h AS
  SELECT owner_pkh, COALESCE(SUM(lovelace), 0) AS lovelace
  FROM reviews
  WHERE status IN ('approved', 'submitted') AND created_at > now() - interval '24 hours'
  GROUP BY owner_pkh;
