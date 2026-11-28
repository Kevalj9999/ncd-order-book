-- NCD Order Book schema.
-- Applied automatically on app startup (see src/db.js:migrate). Idempotent.
--
-- IDs are UUIDs generated in application code (crypto.randomUUID()), so no
-- Postgres extension (pgcrypto/uuid-ossp) is required.

CREATE TABLE IF NOT EXISTS clients (
  client_code   TEXT PRIMARY KEY,
  pan           TEXT NOT NULL,
  category      TEXT NOT NULL CHECK (category IN ('I','II','III','IV')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_clients_pan ON clients (pan);

CREATE TABLE IF NOT EXISTS issues (
  id             UUID PRIMARY KEY,
  name           TEXT NOT NULL,
  face_value_paise BIGINT NOT NULL,
  min_units      BIGINT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  next_sequence  BIGINT NOT NULL DEFAULT 1,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at      TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS series (
  issue_id       UUID NOT NULL REFERENCES issues(id),
  code           TEXT NOT NULL,
  tenor_months   INT,
  coupon_bps     INT,
  frequency      TEXT,
  cap_units      BIGINT NOT NULL,
  accepted_units BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (issue_id, code)
);

CREATE TABLE IF NOT EXISTS categories (
  issue_id            UUID NOT NULL REFERENCES issues(id),
  code                TEXT NOT NULL CHECK (code IN ('I','II','III','IV')),
  quota_units         BIGINT NOT NULL,
  accepted_units      BIGINT NOT NULL DEFAULT 0,
  per_pan_limit_paise BIGINT, -- NULL = no per-PAN limit
  PRIMARY KEY (issue_id, code)
);

-- Tracks how much of a PAN's per-category limit has been consumed by OPEN
-- (accepted, not-withdrawn) applications, scoped per issue. Only consulted
-- when the category has a per_pan_limit_paise set.
CREATE TABLE IF NOT EXISTS pan_usage (
  issue_id   UUID NOT NULL REFERENCES issues(id),
  pan        TEXT NOT NULL,
  category   TEXT NOT NULL,
  used_paise BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (issue_id, pan, category)
);

CREATE TABLE IF NOT EXISTS applications (
  id            UUID PRIMARY KEY,
  issue_id      UUID NOT NULL REFERENCES issues(id),
  client_code   TEXT NOT NULL REFERENCES clients(client_code),
  pan           TEXT NOT NULL,
  category      TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'accepted' CHECK (status IN ('accepted','withdrawn')),
  total_units   BIGINT NOT NULL,
  amount_paise  BIGINT NOT NULL,
  sequence_no   BIGINT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  withdrawn_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_applications_issue ON applications (issue_id);
CREATE INDEX IF NOT EXISTS idx_applications_client ON applications (client_code);
CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_issue_seq ON applications (issue_id, sequence_no);

CREATE TABLE IF NOT EXISTS application_lines (
  application_id UUID NOT NULL REFERENCES applications(id),
  series_code    TEXT NOT NULL,
  units          BIGINT NOT NULL,
  PRIMARY KEY (application_id, series_code)
);

-- Idempotency keys are scoped to (client_code, issue_id, key) and are only
-- ever written AFTER a successful (accepted) application commits in the same
-- transaction. A declined attempt never writes a row here, so it does not
-- burn the key - the client (or a legitimate retry) can try again. See
-- README "Idempotency" section.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  client_code     TEXT NOT NULL,
  issue_id        UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  application_id  UUID NOT NULL,
  response_status INT NOT NULL,
  response_body   JSONB NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (client_code, issue_id, idempotency_key)
);
