-- Profile database schema v1: provider configurations, persisted models, and OAuth credentials.
-- Foreign keys are intentionally omitted across all tables; cross-table checks and cascading deletes
-- are performed explicitly inside business store transactions.

CREATE TABLE llm_providers (
  provider_id          TEXT    NOT NULL,
  protocol             TEXT    NOT NULL CHECK (protocol IN ('completions', 'responses', 'anthropic', 'gemini')),
  is_active            INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
  name                 TEXT    NOT NULL,
  icon                 TEXT,
  dev_id               TEXT,
  auth_type            TEXT    NOT NULL CHECK (auth_type IN ('none', 'api_key', 'oauth')),
  api_key              TEXT,
  base_url             TEXT    NOT NULL,
  headers_json         TEXT,
  extra_body_json      TEXT,
  protocol_params_json TEXT    NOT NULL,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (provider_id, protocol)
);

-- Guarantees at most one active protocol row exists per provider_id.
-- Callers switching protocols must clear is_active before activating or inserting another active row.
CREATE UNIQUE INDEX idx_llm_providers_one_active
  ON llm_providers(provider_id)
  WHERE is_active = 1;

CREATE TABLE llm_models (
  provider_id          TEXT    NOT NULL,
  id                   TEXT    NOT NULL,
  name                 TEXT,
  source               TEXT    NOT NULL CHECK (source IN ('manual', 'remote')),
  enabled              INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  context_window       INTEGER NOT NULL CHECK (context_window > 0),
  max_output           INTEGER CHECK (max_output IS NULL OR max_output > 0),
  supports_tools       INTEGER NOT NULL DEFAULT 1 CHECK (supports_tools IN (0, 1)),
  supports_image       INTEGER NOT NULL DEFAULT 0 CHECK (supports_image IN (0, 1)),
  supports_audio       INTEGER NOT NULL DEFAULT 0 CHECK (supports_audio IN (0, 1)),
  supports_video       INTEGER NOT NULL DEFAULT 0 CHECK (supports_video IN (0, 1)),
  supports_thinking    INTEGER NOT NULL DEFAULT 0 CHECK (supports_thinking IN (0, 1)),
  supports_temperature INTEGER NOT NULL DEFAULT 1 CHECK (supports_temperature IN (0, 1)),
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (provider_id, id)
);

CREATE TABLE embed_providers (
  provider_id          TEXT    PRIMARY KEY,
  protocol             TEXT    NOT NULL CHECK (protocol IN ('openai', 'gemini')),
  name                 TEXT    NOT NULL,
  icon                 TEXT,
  auth_type            TEXT    NOT NULL CHECK (auth_type IN ('none', 'api_key', 'oauth')),
  api_key              TEXT,
  base_url             TEXT    NOT NULL,
  headers_json         TEXT,
  extra_body_json      TEXT,
  protocol_params_json TEXT    NOT NULL,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE TABLE embed_models (
  provider_id TEXT    NOT NULL,
  id          TEXT    NOT NULL,
  name        TEXT,
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  dim         INTEGER NOT NULL CHECK (dim > 0),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (provider_id, id)
);

CREATE TABLE rerank_providers (
  provider_id     TEXT    PRIMARY KEY,
  name            TEXT    NOT NULL,
  icon            TEXT,
  auth_type       TEXT    NOT NULL CHECK (auth_type IN ('none', 'api_key', 'oauth')),
  api_key         TEXT,
  base_url        TEXT    NOT NULL,
  headers_json    TEXT,
  extra_body_json TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE rerank_models (
  provider_id TEXT    NOT NULL,
  id          TEXT    NOT NULL,
  name        TEXT,
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (provider_id, id)
);

CREATE TABLE stt_providers (
  provider_id     TEXT    PRIMARY KEY,
  name            TEXT    NOT NULL,
  icon            TEXT,
  auth_type       TEXT    NOT NULL CHECK (auth_type IN ('none', 'api_key', 'oauth')),
  api_key         TEXT,
  base_url        TEXT    NOT NULL,
  headers_json    TEXT,
  extra_body_json TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE stt_models (
  provider_id TEXT    NOT NULL,
  id          TEXT    NOT NULL,
  name        TEXT,
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (provider_id, id)
);

CREATE TABLE tts_providers (
  provider_id     TEXT    PRIMARY KEY,
  protocol        TEXT    NOT NULL CHECK (protocol IN ('siliconflow', 'dashscope', 'gpt-sovits')),
  name            TEXT    NOT NULL,
  icon            TEXT,
  auth_type       TEXT    NOT NULL CHECK (auth_type IN ('none', 'api_key', 'oauth')),
  api_key         TEXT,
  base_url        TEXT    NOT NULL,
  headers_json    TEXT,
  extra_body_json TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE tts_models (
  provider_id TEXT    NOT NULL,
  id          TEXT    NOT NULL,
  name        TEXT,
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (provider_id, id)
);

CREATE TABLE tts_voices (
  character_name TEXT    NOT NULL,
  provider_id    TEXT    NOT NULL,
  model_id       TEXT    NOT NULL,
  source         TEXT    NOT NULL CHECK (source IN ('auto', 'manual')),
  voice_id       TEXT    NOT NULL,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (character_name, provider_id, model_id)
);

CREATE TABLE provider_oauth_credentials (
  provider_id   TEXT    PRIMARY KEY,
  access_token  TEXT    NOT NULL,
  refresh_token TEXT    NOT NULL,
  expires_at    INTEGER NOT NULL,
  account_id    TEXT,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE model_bindings (
  module      TEXT    PRIMARY KEY CHECK (module IN (
    'memory-llm', 'narrative-llm', 'vision',
    'narrative-embed', 'narrative-rerank', 'tts', 'stt'
  )),
  provider_id TEXT    NOT NULL,
  model_id    TEXT    NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE settings (
  key        TEXT    PRIMARY KEY,
  value_json TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE skills (
  dir_name      TEXT    PRIMARY KEY,
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  market_source TEXT    CHECK (market_source IS NULL OR market_source IN ('skillhub', 'clawhub')),
  updated_at    INTEGER NOT NULL
);
