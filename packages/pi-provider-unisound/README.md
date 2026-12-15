# @d3ara1n/pi-provider-unisound

[![npm version](https://img.shields.io/npm/v/@d3ara1n/pi-provider-unisound)](https://www.npmjs.com/package/@d3ara1n/pi-provider-unisound) [![npm downloads](https://img.shields.io/npm/dm/@d3ara1n/pi-provider-unisound)](https://www.npmjs.com/package/@d3ara1n/pi-provider-unisound) [![license](https://img.shields.io/npm/l/@d3ara1n/pi-provider-unisound)](https://www.npmjs.com/package/@d3ara1n/pi-provider-unisound)

Unisound (云知声) MaaS provider for [Pi Coding Agent](https://pi.dev) — registers separate pay-as-you-go and U Plan model catalogs via the platform's OpenAI-compatible API.

## Providers

| Provider ID | Name | Billing | API Key Env |
|---|---|---|---|
| `unisound` | Unisound MaaS | Pay-as-you-go | `$UNISOUND_API_KEY` |
| `unisound-plan` | Unisound MaaS (U Plan) | Subscription | `$UNISOUND_PLAN_API_KEY` |

Both channels share `https://maas-api.unisound.com/v1`. Each requires its own key.

### U Plan and existing Token Plan subscriptions

[U Plan](https://maas.unisound.com/docs/token-plan/overview) offers Free, Standard and Plus tiers. U2 Flash and U2 Med draw from a rolling five-hour points allowance and a weekly allowance. U2 RadiMed has a separate allowance for the subscription period.

Unisound has discontinued Token Plan sales and renewals. Existing subscriptions remain valid until expiry, and [Unisound requires you to wait until then](https://maas.unisound.com/docs/token-plan/upgrade-notice) before switching. Keep `unisound-plan` as the provider ID. After activating U Plan, check the dedicated key in Subscription Management and update `/login` or `UNISOUND_PLAN_API_KEY` if it differs. Run `pi update --models` to refresh the catalog.

## Models

Each channel **refreshes its own catalog** from `GET /v1/models`. The same
base URL can return different lists for pay-as-you-go and U Plan keys.
The lists may also vary with account access.

- **Network refresh**: each registration fetches the live catalog with its
  own key during interactive startup when the persisted snapshot is older
  than 4 hours, and replaces the registered model list. `pi update
  --models` forces an immediate refresh.
- **Offline restore**: the last-seen catalog is persisted to
  `~/.pi/agent/models-store.json` and restored on offline startups
  (`PI_OFFLINE=1`).
- **Metadata**: `context_window` / `max_output` come from the live catalog.
  Modalities, thinking behavior and pricing are not exposed by the
  endpoint and fall back to the shipped specs per model id; models new to
  the catalog get conservative family defaults (text-only input, on/off
  thinking).
- **Fallback**: only when there is no cached or live catalog, use the
  channel's shipped IDs. Pay-as-you-go defaults to the full known catalog.
  U Plan defaults to `u2-flash`, `u2-med`, and `u2-radimed`. These
  lists do not filter models returned by a live refresh.
- **API selection**: U Plan uses Responses for those three models.
  Other combinations use Chat Completions.

### Chat Completions reasoning settings (shipped specs)

| Family | Thinking levels |
|---|---|
| U2 Flash | on/off (`thinking.type`) — `reasoning_effort` accepted but ignored |
| U2 | always on (cannot disable) |
| U2 Med, Doubao Seed 2.1 | off / low / medium / high (`reasoning_effort`) |
| GLM-5.2, GLM-5.1, GLM-5, DeepSeek V4 Pro | off / high / max (`reasoning_effort`) |
| DeepSeek V4 Flash 0731, V4.1 Flash | off / low / high / max (`reasoning_effort`) |
| Hy3 | off / low / high (`reasoning_effort`) |
| Hy4 Preview | off / high (`reasoning_effort`) |
| MiMo V2.6 | on/off (`thinking.type`) — effort levels indistinguishable |
| Qwen3.8 Max / Flash | off (`reasoning_effort: none`) / low / medium / xhigh |
| GLM-5.3 / 5.3 Flash, Kimi K3 | low / high / max, always on (`reasoning_effort`) |
| MiniMax M2.5 | always on (cannot disable) |
| others | on/off (`thinking.type`) — levels unverified |

`u2-radimed` is registered without thinking. Pay-as-you-go U2 pricing is
in [Pricing](#pricing). U Plan models and third-party models without
published prices have zero cost estimates in pi.

## Compatibility

- **Thinking**: Chat Completions uses `thinking.type` for the U2 toggle; Responses sends `reasoning.effort`. `u2-flash` exposes off / high, `u2-med` exposes off / low / medium / high, and `u2-radimed` does not offer reasoning options.
- **Reasoning effort**: `glm-5.2` exposes off / high / max, and `kimi-k3` is always on with low / high / max. Gateway alias levels (e.g. `minimal` → `low` on `u2-med`) are hidden.
- **Image input**: `u2-flash` is text-only; `u2-med` and `u2-radimed` accept images.
- **Context overflow** errors match pi's built-in patterns, so auto-compaction works. Declared context windows are conservative, so pi compacts before the gateway rejects an oversized request.
- **Caching**: the API reports cache-hit tokens, which pi shows as cache-read tokens in the cost estimate.
- Tool calls, streaming, and usage reporting follow the standard OpenAI shapes.

## Pricing

pi tracks cost in USD. Unisound lists CNY prices, so `cost` fields are FX-converted estimates (~7.1 CNY/USD) for pi's status-bar display only — not real billing. List prices (input / cache-hit / output, CNY per million tokens): `u2-flash` 1/0.2/2 (limited-time promos such as the Sept–Oct 2026 free month excluded), `u2` 1/0.02/2, `u2-med` 8/2/28, `u2-radimed` 15/4/20. U Plan models have subscription billing → `cost` 0. Cache-write pricing is not published.

## Installation

```bash
pi install npm:@d3ara1n/pi-provider-unisound
```

Or add to `~/.pi/agent/settings.json`:

```jsonc
{
  "extensions": [
    "/absolute/path/to/pi-extensions/packages/pi-provider-unisound"
  ]
}
```

Set your API key (pay-as-you-go):

```bash
export UNISOUND_API_KEY="sk-..."
```

For U Plan, use the dedicated subscription key.

```bash
export UNISOUND_PLAN_API_KEY="your-u-plan-key"
```

Or use `/login` in pi to store them in `~/.pi/agent/auth.json`:

```json
{
  "unisound": { "type": "api_key", "key": "sk-..." },
  "unisound-plan": { "type": "api_key", "key": "your-u-plan-key" }
}
```

Then switch models with `/model unisound/u2-flash` or `/model unisound-plan/u2-flash`.

## Getting an API Key

- For pay-as-you-go, create a key in [API Key Management](https://maas.unisound.com/admin/project/api-key).
- For U Plan, claim the free tier or subscribe on the [U Plan page](https://maas.unisound.com/token-plan), then copy the automatically assigned key from [Subscription Management → U Plan](https://maas.unisound.com/admin/subscript).

Note that model access is scoped per key — a key without permission for a model returns `no model <id> permission`.

## Dependencies

None — this is a standalone provider with no pi-extension dependencies. It uses pi's built-in Responses and Chat Completions transports.

## Usage Quota Reporting

Check U Plan points in [Subscription Management](https://maas.unisound.com/admin/subscript). Unisound does not document a quota or balance endpoint for model API keys. This extension does not access your console session.
