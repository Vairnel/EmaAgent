-- Initial data.db schema: usage_records (no foreign keys; application services manage relationships).

CREATE TABLE usage_records (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  turn_id TEXT,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  capability TEXT NOT NULL CHECK (capability IN ('llm', 'vision', 'embed', 'rerank', 'stt', 'tts')),
  status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'cancelled')),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  cache_read_input_tokens INTEGER CHECK (cache_read_input_tokens IS NULL OR cache_read_input_tokens >= 0),
  cache_write_input_tokens INTEGER CHECK (cache_write_input_tokens IS NULL OR cache_write_input_tokens >= 0),
  quantity REAL CHECK (quantity IS NULL OR quantity >= 0),
  unit TEXT,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  error_code TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_usage_records_created_id
  ON usage_records (created_at DESC, id DESC);

CREATE INDEX idx_usage_records_session_created_id
  ON usage_records (session_id, created_at DESC, id DESC);

CREATE INDEX idx_usage_records_turn_created_id
  ON usage_records (turn_id, created_at ASC, id ASC);
