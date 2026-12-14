# @d3ara1n/pi-provider-sensenova

[![npm version](https://img.shields.io/npm/v/@d3ara1n/pi-provider-sensenova)](https://www.npmjs.com/package/@d3ara1n/pi-provider-sensenova) [![npm downloads](https://img.shields.io/npm/dm/@d3ara1n/pi-provider-sensenova)](https://www.npmjs.com/package/@d3ara1n/pi-provider-sensenova) [![license](https://img.shields.io/npm/l/@d3ara1n/pi-provider-sensenova)](https://www.npmjs.com/package/@d3ara1n/pi-provider-sensenova)

SenseNova (商汤日日新) provider for [Pi Coding Agent](https://pi.dev) — registers the SenseNova Token Plan models via OpenAI-compatible API.

## Provider

| Provider ID | Name | API Key Env |
|---|---|---|
| `sensenova-plan` | SenseNova (Token Plan) | `$SENSENOVA_API_KEY` |

## Models

The model catalog is **refreshed from the live SenseNova API** (`GET /v1/models`) when the cached snapshot is stale — at most once every 4 hours, matching pi's built-in catalog cadence — so newly published models appear without a plugin update:

- **Network refresh**: pi fetches the live catalog with your API key during interactive startup when the persisted snapshot is older than 4 hours, and replaces the registered model list. `pi update --models` forces an immediate refresh.
- **Offline restore**: the last-seen catalog is persisted to `~/.pi/agent/models-store.json` and restored on offline startups (`PI_OFFLINE=1`).
- **Filtering**: chat models (`output_modalities` contains `"text"`) are registered; image-generation models (e.g. `sensenova-u1.5-lite`, which outputs `image`) are excluded automatically.
- **Metadata**: `context_length`, `max_output_length`, `pricing` and `supported_features` come from the live catalog; entries missing fields fall back to the shipped specs for known model ids, then to generic defaults. `thinkingLevelMap`/compat flags stay fixed.
- **Fallback**: a static list is used only until the first successful network refresh (or while the API is unreachable), so a fresh install keeps working immediately.

Image-generation models (e.g. `sensenova-u1.5-lite`, `sensenova-u1-fast`) are intentionally not registered — their output modality is image, not chat.

The shipped catalog provides these defaults. Live metadata takes precedence for input modalities and token limits.

| Model ID | Input | Context | Max output | API | Thinking in pi |
|---|---|---:|---:|---|---|
| `sensenova-6.9-flash` | Text, image | 1M | 384K | Chat Completions | off, low, high, max |
| `sensenova-6.8-flash` | Text, image | 1M | 128K | Chat Completions | off, low, medium, high |
| `sensenova-6.8-flash-lite` | Text, image | 256K | 64K | Responses | off, high |
| `deepseek-flash` | Text, image | 1M | 384K | Responses | off, high |
| `kimi-k3` | Text | 1M | 128K | Responses | off, high |
| `glm-5.3` | Text | 1M | 128K | Chat Completions | low, high, max |

SenseNova 6.9 Flash uses Chat Completions to expose all three native reasoning levels. On Responses, `high` turns thinking on at the model's default effort. Newly discovered models default to Chat Completions with off, low, medium and high when reasoning is available.

## Installation

```bash
pi install npm:@d3ara1n/pi-provider-sensenova
```

Or add to `~/.pi/agent/settings.json`:

```jsonc
{
  "extensions": [
    "/absolute/path/to/pi-extensions/packages/pi-provider-sensenova"
  ]
}
```

Set your API key:

```bash
export SENSENOVA_API_KEY="sk-..."
```

Or use `/login` in pi to store it in `~/.pi/agent/auth.json`:

```json
{ "sensenova-plan": { "type": "api_key", "key": "sk-..." } }
```

## Getting an API Key

1. Visit [SenseNova Platform](https://platform.sensenova.cn/console)
2. Go to 管理中心 → API-Key 管理 → 创建 API-Key
3. Copy the key immediately (it's shown only once)

The Token Plan is currently in **free public beta** — no credit card required, up to 1,500 calls per model every 5 hours, with up to 20 API keys.

## Dependencies

None — this is a standalone provider with no pi-extension dependencies. It uses pi's built-in Responses and Chat Completions transports.

## Usage Quota Reporting

Not yet implemented. SenseNova does not currently expose a public quota or balance API. When one becomes available, quota reporting will be added via `@d3ara1n/pi-usage-block-core`.
