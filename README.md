# SubAPI

A local, OpenAI-compatible **Chat Completions** endpoint backed by the Codex and Claude Code CLIs you already have installed and signed in to. Point an application at it during development so it runs on your CLI subscription instead of a metered API key. For production, change the base URL, key, and model to a real API provider.

```text
Your app (OpenAI SDK or HTTP)
    → http://127.0.0.1:8787/v1/chat/completions
    → one `codex exec` or `claude -p` subprocess per request
    → the provider, using the CLI's own login
```

- Node 22+, no npm dependencies, no build step.
- Built for one developer on macOS or Linux.
- Never reads or copies credentials, never calls private provider endpoints, never rotates accounts. Every request uses the logged-in account's allowance.

## Contents

- [Quick start](#quick-start)
- [Connect an application](#connect-an-application)
- [Models and thinking effort](#models-and-thinking-effort)
- [Using a subscription efficiently](#using-a-subscription-efficiently)
- [Usage limits and the automatic pause](#usage-limits-and-the-automatic-pause)
- [API reference](#api-reference)
- [Error codes](#error-codes)
- [Configuration](#configuration)
- [Remote access](#remote-access)
- [Operations: logs, sandbox, shutdown](#operations-logs-sandbox-shutdown)
- [Security model](#security-model)
- [Development and troubleshooting](#development-and-troubleshooting)

## Quick start

**1. Sign in to the CLI(s) you plan to use.** One working provider is enough.

```sh
codex login
claude auth login
```

**2. Configure and check.**

```sh
cp .env.example .env
npm run doctor
```

`doctor` checks that each CLI is installed, supports the isolation flags the gateway uses, and is logged in with a subscription. It makes no model request and exits nonzero if either CLI has a problem. If you only use one CLI, you can ignore the other CLI's errors. The flags were last checked against Codex **0.172.0** and Claude Code **2.1.333**. Older versions may be missing some of them.

**3. Start the gateway.**

```sh
npm start          # or: npm run dev  (restarts on file changes)
```

**4. Send a request.**

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"claude","messages":[{"role":"user","content":"Say hello in one sentence."}]}'
```

**5. Run a live end-to-end check** from a second terminal. This spends a small amount of allowance.

```sh
npm run smoke -- claude
npm run smoke -- codex
```

If `SUBAPI_API_KEY` is set, every request, including `/health`, needs `Authorization: Bearer <key>`. The smoke script adds it for you.

## Connect an application

| Setting | Development (SubAPI) | Production |
| --- | --- | --- |
| Base URL | `http://127.0.0.1:8787/v1` | Your provider's OpenAI-compatible base URL |
| API key | `local-dev`, or your `SUBAPI_API_KEY` | A real provider API key |
| Model | `claude`, `codex`, `provider/model`, or an [alias](#aliases) | A model your provider serves |
| API | Chat Completions | Chat Completions |

`local-dev` is a placeholder for SDKs that insist on a key. It works only while gateway authentication is disabled. The gateway key protects this local service and is never passed to a CLI.

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url=os.getenv("OPENAI_BASE_URL", "http://127.0.0.1:8787/v1"),
    api_key=os.getenv("OPENAI_API_KEY", "local-dev"),
    max_retries=0,
    timeout=150,
)
response = client.chat.completions.create(
    model=os.getenv("OPENAI_MODEL", "claude"),
    messages=[{"role": "user", "content": "Write a short greeting."}],
)
print(response.choices[0].message.content)
```

More examples are in [examples/](examples/): [client.mjs](examples/client.mjs) (JavaScript) and [client.py](examples/client.py) (Python streaming). Install `openai` in your **application**, not in this gateway.

**Client settings that matter:**

- **Retries.** Set `max_retries=0`, or use backoff that honours `Retry-After`. A tight retry loop wastes allowance on transient errors, and once a provider is [paused](#usage-limits-and-the-automatic-pause) it just collects 429s.
- **Timeout.** A request can wait in the queue for up to `SUBAPI_QUEUE_TIMEOUT_MS` (5 min) and then run for up to `SUBAPI_TIMEOUT_MS` (2 min). A shorter client timeout is fine: when the client disconnects, the gateway cancels the request and frees its place. But under load, slow requests will then fail on the client side.
- **Concurrency.** Sending far more requests at once than `SUBAPI_MAX_CONCURRENCY` gains nothing, because the extra requests just queue.

This is a Chat Completions adapter. Anthropic's native Messages API is a different protocol. Compare behaviour against the real production model before relying on results.

## Models and thinking effort

| Request `model` | Provider | CLI model |
| --- | --- | --- |
| `claude` | Claude | `SUBAPI_CLAUDE_MODEL`, default **`sonnet`** |
| `claude/opus`, `claude/sonnet`, `claude/haiku` | Claude | as named |
| `claude-…` (a full model ID, e.g. `claude-opus-5-5`) | Claude | as named |
| `codex` | Codex | `SUBAPI_CODEX_MODEL`, otherwise the CLI's default |
| `codex/<model>` | Codex | as named |
| `local` (or no `model`) | `SUBAPI_DEFAULT_PROVIDER` (default `codex`) | that provider's default |
| an alias from `SUBAPI_MODELS_FILE` | as configured | as configured |

**Claude thinking effort.** The default is **`low`** (`SUBAPI_CLAUDE_EFFORT`). To change it for one request, send the standard `reasoning_effort` field with `low`, `medium`, `high`, `xhigh` or `max`. `minimal` is treated as `low`, and any other value returns 400. The effort is passed to the CLI as `--effort`. For Codex, `reasoning_effort` counts as an [unsupported tuning field](#unsupported-parameters).

```json
{ "model": "claude/opus", "reasoning_effort": "high", "messages": [{ "role": "user", "content": "…" }] }
```

Anything the request doesn't set falls back to the defaults. A plain `"claude"` request runs as `--model sonnet --effort low`.

### Aliases

To keep an existing application's model names unchanged, map them in a JSON file:

```json
{
  "my-production-model": { "provider": "codex" },
  "my-fast-model": { "provider": "claude", "model": "sonnet" }
}
```

Set `SUBAPI_MODELS_FILE=path/to/models.json` (relative to the directory you start from). See [models.example.json](models.example.json). Unknown model names return `404 model_not_found` instead of being routed to some provider. `GET /v1/models` lists `local`, `codex`, `claude`, and your aliases. It doesn't check which models your account can actually use.

## Using a subscription efficiently

A subscription is a usage allowance that resets on a time window, not a dollar balance. A workload that costs a certain amount through the API can use up a subscription window much faster than that figure suggests. What drives usage through this gateway:

- **Model and effort.** Opus with extended thinking uses the allowance many times faster than Sonnet at `low`. That's why the defaults are `sonnet`/`low`. Opt in to more per request.
- **No conversation state.** Each request starts a fresh CLI process and sends the full conversation history again. Long histories are paid for again on every turn, so trim them in your application.
- **Fixed overhead.** The CLI adds its own prompt overhead, about 0.8k input tokens for a one-line Claude prompt. Many tiny requests cost more than a few batched ones.
- **Concurrency changes speed, not total cost.** The same work costs the same allowance at any concurrency. Higher concurrency just uses up a window faster, and more requests are in progress (and lost) when the limit hits. The default of 2 spreads work across the reset window.
- **Body size.** `SUBAPI_MAX_BODY_BYTES` caps request size (default 1 MiB, about 250k tokens of text). A multi-MiB request can exceed the model's context window and fail on the provider side even if the gateway accepts it.

## Usage limits and the automatic pause

When a CLI reports a subscription usage limit (for example, Claude's *"You've hit your session limit"*), the gateway **pauses that provider**. Until the limit resets:

- its requests immediately return `429 provider_rate_limit`, with a `Retry-After` header and a message giving the resume time;
- **no CLI process is started**, so client retries cost nothing;
- requests already in the queue for that provider fail the same way when they reach a slot;
- the other provider keeps working.

**When the pause ends:**

| Situation | Pause ends |
| --- | --- |
| Claude reports its reset time (`rate_limit_event`) | at that time, plus 5 seconds |
| No reset time is available (Codex) | after `SUBAPI_LIMIT_PAUSE_MS` (default 15 min); the next request tries the CLI and pauses again if the limit still applies |
| The Claude CLI is now logged in to a **different account** | automatically, within about 10 seconds of the next request |
| You resume it manually | immediately |

**Switching accounts.** Each pause records a fingerprint of the Claude account that hit the limit. The fingerprint is a truncated SHA-256 of the email and org ID reported by `claude auth status`, which uses no allowance; it's kept in memory and never logged. While paused, the gateway re-checks the CLI's login at most every 10 seconds, and lifts the pause as soon as the account differs. Switching back to the limited account keeps the pause. Codex reports no account identity, so resume it manually after switching.

**Manual resume:**

```sh
curl -X POST 'http://127.0.0.1:8787/admin/resume?provider=claude'   # or provider=codex; omit to resume all
```

Add the `Authorization` header if `SUBAPI_API_KEY` is set. The response lists what was resumed. If the limit still applies, the next request pauses again.

**Paid extra usage.** After the plan limit, Claude can continue on paid extra usage. With the default `SUBAPI_ALLOW_EXTRA_USAGE=false`, a request the CLI reports as billed to extra usage still returns its answer, but Claude is then paused until the plan window resets. Set it to `true` to keep running on extra usage.

**Checking pause status.** `GET /health` lists `paused_providers` with `paused_until`, `reason` (`usage_limit` or `extra_usage`), and `known_reset`. The log records `provider_paused` and `provider_resumed` events. The pause is kept in memory only: after a restart, the first request tries the CLI again.

**How a limit is detected.** Either a CLI error message matching limit wording ("hit your … limit", "session/weekly limit", "usage limit", "rate limit", "quota", "out of credits", and similar), or a failed Claude run right after the CLI reported its limit window as `rejected`. Set `SUBAPI_LIMIT_PAUSE_MS=0` to turn pausing off. Limit errors are still returned as 429.

## API reference

### Endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /v1/chat/completions` | Chat completion, streaming or not |
| `GET /v1/models` | Routing names and aliases (no account probe) |
| `GET /health` | `status`, `active_requests`, `queued_requests`, `paused_providers`. Doesn't check CLI login |
| `POST /admin/resume[?provider=claude\|codex]` | Lift a usage-limit pause now |
| `POST /v1/responses` | Not implemented. Returns `501` |

### Supported behaviour

| Feature | Behaviour |
| --- | --- |
| Messages | `system`, `developer`, `user`, `assistant`, `tool` roles with text content (string or text parts), serialized in order into the prompt. Stateless per request |
| Responses | One choice (`n=1`), OpenAI-shaped bodies, `usage` from the CLI's reported counts (never estimated) |
| Streaming (`stream: true`) | SSE chunks with a stable ID, finish reason, and `[DONE]`. Usage chunk with `stream_options.include_usage` |
| Claude streaming | Forwards text deltas as they arrive. Reasoning is never forwarded |
| Codex streaming | Sends the final message when the CLI finishes. **Not token-by-token** |
| `response_format: json_object` | Prompts for JSON and checks that the output is a JSON object |
| `response_format: json_schema` | Passes the schema to the CLI and checks JSON shape locally. Schema enforcement is left to the CLI. Claude schemas are limited to 64 KiB |
| Function calling (`tools`) | **Experimental emulation** through a JSON envelope. Returns standard `tool_calls` for your app to execute |
| Tool control | `tool_choice` `auto` / `none` / `required` / named function. `parallel_tool_calls: false` |
| `reasoning_effort` | Claude only. See [thinking effort](#models-and-thinking-effort) |
| `user`, `metadata` | Accepted and ignored. `store` must be `false` if present |
| Cancellation | A client disconnect, timeout, or shutdown kills the CLI's process group |
| Queueing | Up to `SUBAPI_MAX_CONCURRENCY` requests run at once. The rest wait first-in, first-out, up to `SUBAPI_MAX_QUEUE` |

**Function calling notes.** Function calls and JSON responses are buffered until the complete JSON can be parsed, even when streaming. The gateway checks function names, that arguments are JSON objects, the requested `tool_choice`, and how many calls were made in parallel. **Parameter schemas go into the prompt and are not validated**, so validate arguments in your app before executing anything. `function.strict: true` is rejected; with `SUBAPI_IGNORE_UNSUPPORTED_PARAMS=true` it is treated as `false` and reported as ignored. The gateway never executes functions. To continue after a call, append the returned assistant message plus one `role: "tool"` message per `tool_call_id`.

```json
{
  "model": "claude",
  "messages": [{ "role": "user", "content": "What is the weather in Kochi?" }],
  "tools": [{
    "type": "function",
    "function": {
      "name": "weather",
      "description": "Look up the weather in a city",
      "parameters": { "type": "object", "properties": { "city": { "type": "string" } }, "required": ["city"] }
    }
  }],
  "tool_choice": "auto"
}
```

### Unsupported parameters

`temperature`, `top_p`, `max_tokens`, `max_completion_tokens`, `stop`, `presence_penalty`, `frequency_penalty`, `seed`, `logit_bias`, `logprobs`, `top_logprobs`, `service_tier`, and `reasoning_effort` for Codex are **rejected with 400**, because the CLIs can't honour them. If a client always sends them, set `SUBAPI_IGNORE_UNSUPPORTED_PARAMS=true`: they are then ignored and listed in the `X-SubAPI-Ignored-Params` response header. **This does not limit tokens or change sampling.** Any other unknown field always fails.

Not implemented: the Responses API, embeddings, audio, image input/output, batches, stored completions, `n > 1`, native provider function calling, and combining `tools` with `response_format`.

### Compatibility limits

This is a development adapter around coding agents, not a raw model API. The conversation is placed in a prompt rather than sent as native message roles. Instructions, defaults, prompt overhead, and latency differ from a production API. Each request is a fresh process with the full history. The gateway has no conversation cache and doesn't retry anything.

### Response headers

| Header | Meaning |
| --- | --- |
| `X-Request-Id` | Matches the `request_id` in the gateway log |
| `X-SubAPI-Provider` | `claude` or `codex` |
| `X-SubAPI-Ignored-Params` | Parameters ignored under `SUBAPI_IGNORE_UNSUPPORTED_PARAMS=true` |
| `Retry-After` | On every 429. For a paused provider, the seconds until the pause ends |

### Errors in streams

Errors that happen before a stream starts use the HTTP status and an OpenAI-shaped `{"error": {...}}` body. Once SSE has started, a failure arrives as `data: {"error": ...}` followed by `data: [DONE]`, with no successful finish chunk. **Streaming clients must check for this.**

## Error codes

`error.code` in the response body:

| Status | Code | Meaning / action |
| --- | --- | --- |
| 400 | `invalid_request`, `invalid_json`, `invalid_model` | Malformed request, or an unsupported parameter. `error.param` names the field |
| 401 | `invalid_api_key` | Missing or wrong `Authorization: Bearer` gateway key |
| 403 | `invalid_host`, `origin_not_allowed` | Non-localhost `Host` without a gateway key, or a browser origin not in `SUBAPI_CORS_ORIGINS` |
| 404 | `model_not_found`, `not_found` | Unknown model or alias, or an unknown path |
| 405 | `method_not_allowed` | Wrong HTTP method (see the `Allow` header) |
| 413 | `body_too_large` | Body exceeds `SUBAPI_MAX_BODY_BYTES` |
| 415 | `unsupported_media_type` | Not `application/json`, or a compressed body |
| 429 | `provider_rate_limit` | The CLI account hit its usage limit; the provider is [paused](#usage-limits-and-the-automatic-pause) |
| 429 | `concurrency_limit` | The queue is full (`SUBAPI_MAX_QUEUE`) |
| 429 | `queue_timeout` | Waited longer than `SUBAPI_QUEUE_TIMEOUT_MS` for a slot |
| 499 | `cancelled`, `slow_client` | Client disconnected, or stopped reading a stream (logged only) |
| 501 | `unsupported_endpoint` | `/v1/responses` |
| 502 | `provider_error` | The CLI failed for another reason. Run `npm run doctor` and check model access |
| 502 | `invalid_provider_output`, `empty_provider_output` | The CLI's output couldn't be used (bad JSON, invalid tool call, no answer) |
| 502 | `output_limit` | CLI output exceeded `SUBAPI_MAX_OUTPUT_BYTES` |
| 503 | `provider_authentication` | The CLI isn't logged in. Sign in again |
| 503 | `cli_unavailable` | CLI executable not found. Check `SUBAPI_CODEX_BIN` / `SUBAPI_CLAUDE_BIN` |
| 503 | `server_stopping` | The gateway is shutting down |
| 504 | `provider_timeout` | The CLI ran longer than `SUBAPI_TIMEOUT_MS` |

Error messages never include raw CLI output, because it can echo prompts.

## Configuration

Settings are read from `.env` in the project directory at startup (see [.env.example](.env.example)). **Restart the gateway after any change.** Invalid values stop startup with an error naming the variable.

| Variable | Default | Allowed values / notes |
| --- | --- | --- |
| `SUBAPI_HOST` | `127.0.0.1` | Anything other than loopback requires `SUBAPI_API_KEY` |
| `SUBAPI_PORT` | `8787` | 0–65535 |
| `SUBAPI_API_KEY` | unset (auth off) | At least 24 characters for non-loopback binds. Required for tunnels |
| `SUBAPI_DEFAULT_PROVIDER` | `codex` | `codex` or `claude`. Used for `model: "local"` or no model |
| `SUBAPI_CLAUDE_MODEL` | `sonnet` | Default model for `model: "claude"` |
| `SUBAPI_CLAUDE_EFFORT` | `low` | `low`, `medium`, `high`, `xhigh`, `max`. A request's `reasoning_effort` overrides it |
| `SUBAPI_CODEX_MODEL` | unset (CLI default) | Default model for `model: "codex"` |
| `SUBAPI_MODELS_FILE` | unset | Path to a JSON alias file |
| `SUBAPI_MAX_CONCURRENCY` | `2` | 1–32 CLI processes at once |
| `SUBAPI_MAX_QUEUE` | `100` | 0–10000. `0` rejects any request without a free slot |
| `SUBAPI_QUEUE_TIMEOUT_MS` | `300000` (5 min) | 0–3600000. `0` waits indefinitely |
| `SUBAPI_TIMEOUT_MS` | `120000` (2 min) | 100–3600000. Per CLI run |
| `SUBAPI_MAX_BODY_BYTES` | `1048576` (1 MiB) | 1–16777216 |
| `SUBAPI_MAX_OUTPUT_BYTES` | `8388608` (8 MiB) | 1024–67108864. stdout and stderr combined |
| `SUBAPI_LIMIT_PAUSE_MS` | `900000` (15 min) | 0–86400000. Pause length when the reset time is unknown. `0` disables pausing |
| `SUBAPI_ALLOW_EXTRA_USAGE` | `false` | `true` lets Claude keep running on paid extra usage |
| `SUBAPI_IGNORE_UNSUPPORTED_PARAMS` | `false` | `true` ignores tuning parameters instead of rejecting them |
| `SUBAPI_CORS_ORIGINS` | empty | Comma-separated exact origins, e.g. `http://localhost:3000`. CORS does not replace the gateway key |
| `SUBAPI_CODEX_BIN`, `SUBAPI_CLAUDE_BIN` | `codex`, `claude` on `PATH` | Absolute paths if the CLIs aren't on `PATH` |
| `SUBAPI_SANDBOX_DIR` | `./sandbox` | Working directories and logs |

## Remote access

Nothing is exposed automatically. Before any remote access, generate a gateway key and put it in `.env`:

```sh
node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))'
# .env:  SUBAPI_API_KEY=<that value>
```

**SSH tunnel (recommended).** If your application runs on a machine you can SSH into:

```sh
npm run tunnel -- user@remote-host            # remote port 8787
npm run tunnel -- user@remote-host 18787      # another remote port
```

This forwards **the remote machine's** loopback port to your local gateway over SSH. On that machine, use `http://127.0.0.1:8787/v1` and the gateway key. It's encrypted, supports streaming, and opens no public listener. Ctrl+C closes it. Start the gateway separately with `npm start`.

**LAN.** Set `SUBAPI_HOST=0.0.0.0` plus a gateway key. The server speaks plain HTTP, so put it behind an HTTPS reverse proxy or a private network for sensitive prompts.

**Public URL.** A separately installed Cloudflare Quick Tunnel works with `cloudflared tunnel --url http://127.0.0.1:8787`. Use the printed URL plus `/v1` and the gateway key. Quick Tunnels [don't support SSE](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/), so use `stream: false` with them.

## Operations: logs, sandbox, shutdown

**Logs.** Each request logs one JSON line to stdout and appends it to `sandbox/logs/gateway-YYYY-MM-DD.jsonl`, which survives restarts. Lines hold `time`, `request_id`, `method`, `status`, `provider`, `error` (code), `queued_ms`, and `duration_ms`. **They never contain prompts, model output, CLI stderr, or credentials.** The pause also logs `{"event":"provider_paused", provider, reason, paused_until, known_reset}` and `{"event":"provider_resumed", provider, reason}`, where the reason is `account_changed` or `manual`. Streaming requests are logged with status 200 even when they fail mid-stream; check the `error` field.

Useful queries:

```sh
jq -r '[.status, (.error // "ok")] | @tsv' sandbox/logs/gateway-$(date -u +%F).jsonl | sort | uniq -c
jq -c 'select(.event)' sandbox/logs/gateway-*.jsonl          # pause / resume history
```

**Sandbox.** Each request runs in its own `sandbox/work/req-*` directory, deleted when the request ends. Startup removes any left behind by a killed gateway. `sandbox/` is git-ignored.

**Shutdown.** Ctrl+C or `SIGTERM`. Queued requests get `503 server_stopping`, running CLIs are terminated, and in-flight responses finish with an error.

## Security model

- **Isolation (best effort, not a security boundary).** Each CLI runs with no shell, prompts passed through stdin, and a throwaway working directory.
  - Codex runs read-only, with shell execution, plugins, hooks, connectors, browser and computer use, web search, and user config/rules disabled.
  - Claude runs with its default system prompt replaced by a short API-assistant instruction (saving about 2.4k prompt tokens), an empty tool list, an empty strict MCP config, safe mode, no slash commands, and user/project settings disabled.
  - Organization-managed policy can still affect either CLI. **Do not expose this gateway to untrusted users.**
- **Credentials.** The gateway never reads or copies credential files. API-key, base-URL, and cloud-provider variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, and others) are removed from the CLI's environment, so a stray key never switches a request to metered API billing. Codex is forced to ChatGPT login. Claude's `--bare` mode is avoided because it doesn't use subscription login. Run the gateway as the same OS user, in the same login environment, as your signed-in CLIs.
- **Account fingerprint.** For the pause, the gateway runs `claude auth status` and keeps only a truncated hash of the email and org ID in memory.
- **Persistence.** Ephemeral and no-session-persistence flags limit what the CLIs store. Provider telemetry, credential refreshes, and the CLIs' own logs are outside the gateway's control.

## Development and troubleshooting

### Project layout

```text
src/
  index.js      startup: config, sandbox, logger, signal handling
  config.js     .env parsing/validation, model routing and defaults
  server.js     HTTP server, auth/CORS, FIFO slot queue, SSE, /health, /admin/resume
  protocol.js   request validation and normalization, prompt building, tool-call parsing
  providers.js  CLI command lines, subprocess runner, event parsing, account fingerprint
  limits.js     usage-limit pause (reset times, extra usage, account switching)
  errors.js     OpenAI-shaped errors, CLI failure classification
  sandbox.js    work-dir cleanup, JSONL file logger
scripts/        doctor, smoke, tunnel
test/           node:test suites and a fake CLI fixture (test/fixtures/cli.mjs)
examples/       OpenAI SDK clients (JavaScript, Python)
```

### Tests

```sh
npm test                              # in-memory HTTP transport
SUBAPI_TEST_TRANSPORT=tcp npm test    # same tests over real loopback sockets
```

The tests run real child processes against a fake CLI. They don't need a login and spend no allowance. `npm run smoke -- <provider>` is the separate live check against a running gateway.

Coverage notes: live Claude requests have been run through the gateway on macOS. The usage-limit detection uses the Claude CLI's own message wording and `rate_limit_event` fields, and is tested with the fake CLI; it hasn't yet been seen against a real limited Claude account. Codex limit detection relies on message wording alone.

### Troubleshooting

| Symptom | Check |
| --- | --- |
| Every Claude request gets an immediate 429 | `curl -s localhost:8787/health`: is `claude` in `paused_providers`? Wait for `paused_until`, switch the CLI account, or `POST /admin/resume` |
| `502 provider_error` | `npm run doctor`; that the model name is available on your plan; network access |
| `503 provider_authentication` | `claude auth login` / `codex login` as the same OS user that runs the gateway |
| `429 queue_timeout` or `concurrency_limit` | The client is sending more than the slots can serve. Reduce client parallelism, or raise `SUBAPI_MAX_CONCURRENCY` (this uses up the allowance faster) |
| `413 body_too_large` | Trim the conversation, or raise `SUBAPI_MAX_BODY_BYTES` |
| `504 provider_timeout` | Long generations or high effort. Raise `SUBAPI_TIMEOUT_MS` or lower the effort |
| Allowance used up much faster than expected | The logs' request rate, the model/effort defaults, and the client's retry behaviour. See [Using a subscription efficiently](#using-a-subscription-efficiently) |
| A CLI update breaks requests | `npm run doctor` reports missing flags. Adapt [src/providers.js](src/providers.js) |

### References

[Claude Code programmatic usage](https://code.claude.com/docs/en/headless) · [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference) · [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode) · [Chat Completions reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
