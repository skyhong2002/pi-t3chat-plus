<div align="center">

<a href="assets/showcase.png" target="_blank">
<img src="assets/showcase.png" alt="pi-t3chat showcase" width="90%" style="border: 1px solid #30363d; border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.4); padding: 8px; background: #0d1117;" />
</a>

<sub>pi-t3chat running in Pi — 50+ frontier models via t3.chat subscription</sub>

# pi-t3chat-plus

### t3.chat models in [Pi](https://github.com/earendil-works/pi-coding-agent) — 50+ frontier AI models via your t3.chat subscription

[![GitHub stars](https://img.shields.io/github/stars/skyhong2002/pi-t3chat-plus?style=flat-square&color=blue)](https://github.com/skyhong2002/pi-t3chat-plus)
[![License: MIT](https://img.shields.io/badge/License-MIT-green?style=flat-square)](https://opensource.org/licenses/MIT)
[![Models: 50+](https://img.shields.io/badge/Models-50+-blueviolet?style=flat-square)](#models)
[![TLS: Chrome 142](https://img.shields.io/badge/TLS-Chrome_142-orange?style=flat-square)](#tls-impersonation)

**Claude Fable-5 · GPT-5.6 · Gemini 3.5 · Grok 4.3 · DeepSeek V4 · Llama 4 · Qwen 3 · 50+ more**

</div>

---

## About this fork

**pi-t3chat-plus** is a maintained fork of [vibheksoni/pi-t3chat](https://github.com/vibheksoni/pi-t3chat) (MIT). It tracks upstream and adds:

- **Works with the current t3.chat bundle** — model parsing handles the new field order, cost helpers, `Set`-wrapped feature lists and the `model-helpers` chunk; legacy models are hidden.
- **Correct usage numbers** — t3.chat now answers tRPC calls as a streamed JSONL batch; upstream read it as all zeros. `t3chat-status` now shows the 4-hour base and monthly allowances with reset times.
- **Ephemeral requests** — agent turns no longer pile up as threads in your t3.chat sidebar.
- **`PI_CODING_AGENT_DIR` support** — an isolated Pi install keeps its own t3.chat login.
- **Local quota endpoint** — [`quota-server.ts`](#t3-code-usage-limits) serves your t3.chat limits on `127.0.0.1`, in the format [T3 Code](https://github.com/pingdotgg/t3code) reads as an HTTP usage source.
- **Gateway mode** — [`proxy-server.ts`](#serve-t3chat-models-to-other-machines-gateway) runs the proxy standalone behind an OpenAI-compatible gateway, so Pi on other machines can use one t3.chat login without cookies of their own.

## Overview

**pi-t3chat** is a [Pi coding agent](https://github.com/earendil-works/pi-coding-agent) extension that bridges t3.chat's multi-model API into Pi's OpenAI-compatible provider interface. It spins up a local proxy that translates OpenAI Chat Completions calls to t3.chat's SSE streaming format — with full TLS fingerprint impersonation, dynamic model discovery, text-based tool calling, and MCP wrapper tool discovery.

## How It Works

```
Pi  →  Local Proxy (127.0.0.1:42101)  →  t3.chat API (https://t3.chat/api/chat)
         OpenAI-compatible HTTP           SSE streaming with TLS impersonation
```

The extension spins up a local HTTP proxy that translates OpenAI Chat Completions API calls to t3.chat's SSE format. All requests to t3.chat use **wreq-js** for TLS fingerprint impersonation (Chrome 142) — standard `fetch()` gets blocked by t3.chat's bot detection.

## Features

- **50+ frontier AI models** — Claude, GPT, Gemini, Grok, DeepSeek, Llama, Qwen, and more through a single t3.chat subscription
- **Dynamic model discovery** — scrapes t3.chat's JS bundles to fetch model definitions; zero hardcoding
- **TLS fingerprint impersonation** — wreq-js with Chrome 142 emulation bypasses t3.chat's bot detection
- **Text-based tool calling** — injects tool definitions as text; model emits `tool:` fenced blocks; proxy converts to OpenAI `tool_calls`
- **MCP wrapper tools** — `mcp__` prefixed tools are grouped into MCP servers with `list_mcps` / `list_mcp_tools` / `call_mcp` discovery protocol
- **False refusal correction** — auto-retries when the model claims it "can't access tools" while tools are available
- **Credit tracking** — real-time balance, usage percentages, and subscription tier via tRPC endpoints
- **Cookie-based auth** — no API keys; uses your existing t3.chat browser session

## Tool Calling

t3.chat models don't all support OpenAI-native function calling. This extension implements a **text-based tool calling protocol**:

1. **Injection** — OpenAI tool definitions are injected into the system prompt as text instructions
2. **Emission** — The model emits `tool:<name>` fenced code blocks in its response
3. **Parsing** — The proxy parses these blocks and converts them to OpenAI `tool_calls` format
4. **False refusal correction** — If the model claims it "can't access tools" while tools are available, the proxy automatically retries with a correction prompt (up to 2 retries)

Example tool block emitted by the model:

````
```tool:read_file
{"path": "/src/index.ts"}
```
````

For models that support native tool calling via the SSE stream, the proxy also handles structured `tool_calls` deltas.

### MCP Wrapper Tools

Tools with `mcp__` prefixes (e.g. `mcp__exa__web_search`) are automatically grouped into MCP servers. Instead of injecting all MCP tool definitions into the system prompt, the proxy injects three wrapper tools:

- **`list_mcps`** — List all available MCP groups
- **`list_mcp_tools`** — List tools within one MCP group
- **`call_mcp`** — Execute a specific MCP tool by group + tool name

The model discovers tools on-demand through a multi-round loop (max 6 rounds), reducing prompt size dramatically when many MCP tools are available.

## Installation

### Git (recommended)

```bash
pi extension add https://github.com/skyhong2002/pi-t3chat-plus.git
```

### Local dev

```bash
git clone https://github.com/skyhong2002/pi-t3chat-plus.git
cd pi-t3chat-plus
pi extension add .
```

## Setup

1. **Sign in to t3.chat** in your browser
2. Open DevTools → Application → Cookies → `t3.chat`
3. Run `/login t3chat` in Pi
4. Paste your full Cookie header string
5. Paste your `convex-session-id` value
6. Select a model with `/model t3chat/<model-id>`

## Commands

| Command | Description |
|---------|-------------|
| `/login t3chat` | Sign in using t3.chat cookies |
| `t3chat-status` | Show auth status, credits, 4-hour and monthly usage with reset times |
| `t3chat-logout` | Sign out and clear stored credentials |
| `t3chat-refresh` | Refresh model catalog from t3.chat |

## Models

Models are fetched **dynamically** by scraping t3.chat's JavaScript bundles — zero hardcoding. The catalog is cached for 10 minutes and refreshed on demand.

Run `t3chat-refresh` after new models are added to t3.chat.

### Notable Models

| Model | Description |
|-------|-------------|
| `claude-fable-5` | Anthropic's autonomous knowledge work model |
| `sonoma-dusk-alpha` | 2M token context window |
| `fast` | Efficient open model |
| 50+ more | Anthropic, Google, OpenAI, xAI, DeepSeek, Meta, Alibaba, Xiaomi, MiniMax, Moonshot, GLM, InclusionAI |

## T3 Code usage limits

`quota-server.ts` is a small standalone server (no Pi session needed) that reads your t3.chat limits with the stored login and serves them on loopback:

| Path | Returns |
|------|---------|
| `GET /quota` | T3 Code HTTP quota source (`version: 1`) with a **Base (4h)** and a **Monthly** window |
| `GET /status` | Normalized numbers: balance, tier, usage band, both windows with reset times |
| `GET /healthz` | `{"ok":true}` |

Readings are cached for 60 seconds, and when t3.chat is briefly unreachable the last good reading is served for up to 15 minutes (marked `X-Quota-Stale: true`). The server only listens on `127.0.0.1` and refuses requests whose `Host` is not loopback.

### Run it

Requires Node 22.18+ (it runs the TypeScript directly) and a git checkout of this repo with `npm install` done — Node will not run TypeScript from inside `node_modules`, so an npm-installed copy cannot host the server.

```bash
PI_T3CHAT_QUOTA_INSTANCE=pi-t3chat node quota-server.ts
curl http://127.0.0.1:18318/quota
```

On macOS, keep it running as a launchd agent:

```bash
scripts/install-quota-agent.sh --instance pi-t3chat            # add --agent-dir DIR for an isolated Pi install
scripts/install-quota-agent.sh --uninstall
```

| Variable | Default | Meaning |
|----------|---------|---------|
| `PI_T3CHAT_QUOTA_PORT` | `18318` | Port on `127.0.0.1` |
| `PI_T3CHAT_QUOTA_INSTANCE` | — | T3 Code provider instance id that spends this quota; `/quota?instance=<id>` overrides it |
| `PI_T3CHAT_QUOTA_TOKEN` | — | When set, requests need `Authorization: Bearer <token>` |
| `PI_T3CHAT_QUOTA_TTL` | `60` | Seconds to cache a reading (15–3600) |
| `PI_CODING_AGENT_DIR` | — | Pi agent dir holding `pi-t3chat-auth/credentials.json` (defaults to `~/.config/pi-t3chat-auth`) |

### Add it to T3 Code

Settings → Providers → Usage providers → **Add HTTP source**, URL `http://127.0.0.1:18318/quota` (put the token in the key field if you set one). Or in `~/.t3/userdata/settings.json`:

```json
"usageLimitSources": {
  "t3chat": {
    "kind": "http",
    "label": "T3 Chat",
    "url": "http://127.0.0.1:18318/quota",
    "enabled": true
  }
}
```

With `PI_T3CHAT_QUOTA_INSTANCE` set to the id of your Pi provider instance in T3 Code, the bars show under **Usage → Limits** and in the details of threads running on that provider.

## Serve t3.chat models to other machines (gateway)

One machine holds the t3.chat login and runs the proxy as a service; an OpenAI-compatible gateway (for example [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)) publishes its models; Pi on every other machine talks to the gateway.

```
Pi (gateway mode) → gateway  t3-<id>  →  proxy-server.ts (127.0.0.1:18320)  →  t3.chat
                    Bearer client key      Bearer proxy key, bare <id>
```

### 1. Run the standalone proxy

`proxy-server.ts` serves the same proxy Pi uses internally, without Pi:

| Path | Auth | Purpose |
|------|------|---------|
| `GET /health` | none | `{"ok":true}` |
| `GET /v1/models` | Bearer | t3.chat catalog ids (`claude-fable-5`, `gemini-4-neon`, …) |
| `POST /v1/chat/completions` | Bearer | OpenAI Chat Completions, streaming or not |

It listens on `127.0.0.1` only and exits if the port is taken (no fallback port). It refuses to start without a key of at least 32 characters. Logs go to stderr with timestamps and never contain the key or cookies.

| Variable | Default | Meaning |
|----------|---------|---------|
| `PI_T3CHAT_PROXY_PORT` | `18320` | Port on `127.0.0.1` |
| `PI_T3CHAT_PROXY_KEY_FILE` | — | File whose first line is the bearer key (preferred; keep it `chmod 600`) |
| `PI_T3CHAT_PROXY_KEY` | — | The key itself, when no key file is used |
| `PI_CODING_AGENT_DIR` | — | Pi agent dir holding `pi-t3chat-auth/credentials.json` (defaults to `~/.config/pi-t3chat-auth`) |

```bash
umask 077; node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))' > ~/.config/t3chat-proxy.key
PI_T3CHAT_PROXY_KEY_FILE=~/.config/t3chat-proxy.key node proxy-server.ts
```

Upstream failures become real HTTP statuses while that is still possible: before the first streamed byte, a t3.chat 4xx is passed through with an OpenAI-style error body, and a t3.chat 5xx or network failure is a 502. The standalone `proxy-server.ts` answers **424** instead of any 5xx (502/503/500): the gateway's HAProxy marks an engine down on a single 5xx, and a t3.chat problem must not take every other model on that engine down with it. Streaming responses send their headers only once t3.chat produces its first event. An error after that ends the stream with an error chunk and `data: [DONE]`, never with an empty "successful" reply.

### 2. Keep it running (macOS launchd)

`scripts/install-agent.sh` installs either server as a launchd agent. It validates everything before it touches a running agent, waits for the old agent to unload, and removes the new one again if its health check does not come up.

```bash
scripts/install-agent.sh proxy --key-file ~/.config/t3chat-proxy.key   # [--port 18320] [--agent-dir DIR] [--node PATH]
scripts/install-agent.sh proxy --key-file ~/.config/t3chat-proxy.key --dry-run   # print the plist only
scripts/install-agent.sh proxy --uninstall
```

The proxy agent is `dev.pi-t3chat-plus.proxy` and logs to `~/Library/Logs/pi-t3chat-proxy.log`. `--key-file` must exist and must not be readable by group or others. Only its path goes into the plist, never the key. (`scripts/install-agent.sh quota …` installs the quota endpoint; `scripts/install-quota-agent.sh` still works and does the same.)

### 3. Publish the models on the gateway as `t3-<id>`

The convention is that the gateway exposes every t3.chat model as `t3-<id>` (`t3-claude-fable-5`, `t3-gemini-4-neon`), so t3.chat models never collide with models the gateway serves from other accounts. With CLIProxyAPI, an `openai-compatibility` entry does this:

```yaml
openai-compatibility:
  - name: t3chat
    base-url: http://127.0.0.1:18320/v1
    api-key-entries:
      - api-key: <contents of the proxy key file>
    models:
      - name: claude-fable-5
        alias: t3-claude-fable-5
```

### 4. Point Pi at the gateway

Set these where Pi runs. The extension then starts no local proxy and needs no t3.chat cookie:

| Variable | Default | Meaning |
|----------|---------|---------|
| `PI_T3CHAT_GATEWAY_URL` | — | Gateway base URL, e.g. `http://127.0.0.1:8317/v1`. Setting it turns on gateway mode |
| `PI_T3CHAT_GATEWAY_KEY_FILE` | `~/.config/ai-gateway/t3-client.key` | File holding the gateway client key |

The `t3chat` provider then lists the gateway's `/v1/models` ids that start with `t3-`. The context window, name and reasoning flag come from t3.chat's public model catalog, looked up by the id without `t3-` (no login is needed for this). If the gateway is unreachable when Pi starts, the provider is registered with no models and a warning; `t3chat-refresh` loads them later without a restart. `/login t3chat` is not needed. `t3chat-status` shows credits only when this machine also has a local login; otherwise it tells you that quota lives on the gateway host.

### Limitations

- **Text-based tool protocol.** Tools still go through the prompt-injected `tool:` block protocol described in [Tool Calling](#tool-calling), not native function calling. Models occasionally emit malformed blocks or narrate instead of calling.
- **Lossy tool schemas.** Only each tool's name, its description (cut to 160 characters) and its top-level argument names reach the model. Argument types, nested objects, enums and other JSON Schema constraints are dropped and not enforced.
- **Approximate usage.** `usage` token counts are estimated from text length; t3.chat does not report real token counts. Use them for rough budgeting, not billing.

## TLS Impersonation

t3.chat blocks requests with non-browser TLS fingerprints. This extension uses [wreq-js](https://github.com/sqdshguy/wreq-js) — a Node.js/TypeScript HTTP client powered by native Rust [wreq](https://github.com/0x676e67/wreq) bindings — to impersonate Chrome 142's TLS/JA3/HTTP2 fingerprint on every request.

## File Structure

```
pi-t3chat-plus/
├── index.ts     — Pi extension entry point, provider registration, commands
├── proxy.ts     — OpenAI-compatible HTTP proxy → t3.chat SSE
├── chat.ts      — t3.chat SSE streaming via wreq-js
├── sse.ts       — SSE stream parser for t3.chat events
├── tools.ts     — Text-based tool calling protocol (injection, parsing, correction)
├── mcp.ts       — MCP wrapper tools (list_mcps / list_mcp_tools / call_mcp)
├── catalog.ts   — Model discovery by scraping t3.chat JS bundles
├── models.ts    — Model resolution (name → ID lookup)
├── usage.ts     — Credit tracking via tRPC endpoints
├── quota.ts     — t3.chat usage → T3 Code HTTP quota format
├── quota-server.ts — Standalone loopback quota endpoint
├── proxy-server.ts — Standalone t3.chat upstream proxy for a gateway
├── gateway.ts   — Gateway mode: t3- model list from an OpenAI-compatible gateway
├── scripts/install-agent.sh — macOS launchd installer (quota | proxy)
├── scripts/install-quota-agent.sh — Compatibility wrapper for install-agent.sh quota
├── test/        — node --test suite
├── auth.ts      — Cookie-based credential storage
├── config.ts    — Chat config options
└── package.json — Package metadata
```

## Endpoints Used

| URL | Method | Purpose |
|-----|--------|---------|
| `/api/chat` | POST | Chat message (SSE stream) |
| `/api/trpc/getCustomerData` | GET | Credit balance, usage % |
| `/api/trpc/getSubscriptionData` | GET | Subscription tier |
| `/api/trpc/getPricingProducts` | GET | Pricing tiers |
| `/api/trpc/getModelStatuses` | GET | Model operational status |
| `/api/trpc/getAllModelBenchmarks` | GET | Model benchmark scores |
| `/api/trpc/auth.getActiveSessions` | GET | Active browser sessions |
| `/api/status` | GET | Deployment status |

## License

MIT — © 2026 Vibhek Soni (original pi-t3chat), © 2026 Sky Hong (fork changes). See [LICENSE](LICENSE).
