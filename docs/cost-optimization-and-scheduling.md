# Advanced Cost Optimization & Resource-Aware Scheduling (FCT-P3-02)

## Billing Integrity & Cost Separation

Every cost report separates three distinct categories with **0 LLM tokens** consumed for aggregation or recommendations:

1. **LLM Cost (`llm`):** Input, cached input, output tokens, turns, retries, provider/model breakdowns. When `cachedInputIsSubsetOfInput: true`, cached tokens are subtracted from billable uncached input tokens so they are never double-counted.
2. **Asset API Cost (`asset_api`):** External asset-generation calls, failed billable attempts, provider breakdown. Deterministic local asset scripts (`asset_script`) are never counted as LLM calls.
3. **Build Infrastructure Cost (`build_infra`):** Measured Unity compile/build duration across Android and optional iOS builds. Local workstation builds never receive fabricated cloud USD rates.

### Unknown Telemetry Rules

- Unknown token or cost values are **never converted to `$0`**.
- Every metric explicitly tracks `measurementSource`: `measured | provider_reported | configured_estimate | unknown`.
- Whenever any category contains unknown costs, `overallComplete` is `false`, `missingCategories` lists the incomplete categories, and `knownSubtotalUsd` is explicitly labeled as a partial subtotal.
- Pricing rates live strictly in a versioned operator JSON config (`pricing.policy.example.json`), never hard-coded in source code.

## Read-Only CLI Commands (0 LLM)

```powershell
corepack pnpm run factory -- costs --project <key> [--feature <feature-id>] [--breakdown] [--pricing pricing.policy.json] [--json]
corepack pnpm run factory -- usage --project <key> --feature <feature-id> [--json]
corepack pnpm run factory -- scheduler status [--project <key>] [--json]
```
