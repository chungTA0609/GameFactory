-- Mobile Game Agent Factory — Nullable LLM Token Metrics Migration (FCT-P0-10 / FND-09)
-- Allows tool_usage_records.{input_tokens, cached_input_tokens, output_tokens} to store
-- NULL when an LLM provider does not expose a token metric ("unknown"), distinguishing
-- unavailable provider metrics from real measured zero (e.g., 0-LLM deterministic tasks).
-- Never edit previously applied migrations 0001 or 0002.

ALTER TABLE tool_usage_records
  ALTER COLUMN input_tokens DROP NOT NULL,
  ALTER COLUMN input_tokens DROP DEFAULT,
  ALTER COLUMN cached_input_tokens DROP NOT NULL,
  ALTER COLUMN cached_input_tokens DROP DEFAULT,
  ALTER COLUMN output_tokens DROP NOT NULL,
  ALTER COLUMN output_tokens DROP DEFAULT;

COMMENT ON COLUMN tool_usage_records.input_tokens IS
  'Measured input tokens when exposed by provider; NULL means unknown/unavailable; 0 for 0-LLM deterministic handlers.';
COMMENT ON COLUMN tool_usage_records.cached_input_tokens IS
  'Measured cached input tokens when exposed by provider; NULL means unknown/unavailable; 0 for 0-LLM deterministic handlers.';
COMMENT ON COLUMN tool_usage_records.output_tokens IS
  'Measured output tokens when exposed by provider; NULL means unknown/unavailable; 0 for 0-LLM deterministic handlers.';
