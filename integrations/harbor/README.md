# FreeHandTS Harbor Adapter

Optional host-only Python adapter (`freehandts-harbor`) for running the built FreeHandTS TypeScript runtime (`dist/freehandts-runtime.mjs`) inside [Harbor](https://github.com/laude-institute/harbor) benchmark task containers. Normal `fht` / `freehandts` installations have no Python or Harbor dependency.

## Requirements

- **Host (benchmark runner):** Python `>= 3.12` with `harbor` installed (`pip install harbor` or `uv pip install harbor`).
- **Build host (when installing from source):** Node.js `>= 22.12.0` to build `dist/freehandts-runtime.mjs`.
- **Task container image:** Node.js `>= 22.12.0` and POSIX `sh` (Python is not required inside the task container).

## Setup & Installation

Build the standalone container runtime from the repository root, then install the Python adapter into the environment that runs `harbor`:

```sh
# 1. Build dist/freehandts-runtime.mjs from the repository root
npm ci
npm run build

# 2. Install as a self-contained wheel (embeds dist/freehandts-runtime.mjs)
uv pip install --python /path/to/harbor-venv/bin/python ./integrations/harbor
# or: pip install --no-build-isolation ./integrations/harbor
```

For active development, install editably (reads `dist/freehandts-runtime.mjs` live from the checkout) or point `PYTHONPATH` directly at the source tree:

```sh
uv pip install --python /path/to/harbor-venv/bin/python -e ./integrations/harbor
# Or without installing:
PYTHONPATH=integrations/harbor/src harbor run ...
```

## Invocation

Import path: `freehandts_harbor:FreehandTSAgent`.

```sh
# OpenAI Responses (default provider)
export OPENAI_API_KEY=...
harbor run -p tasks/<task> \
  -a freehandts_harbor:FreehandTSAgent \
  -m openai/gpt-6-astra \
  --ak reasoning_effort=high

# Custom endpoint / proxy with a dedicated credential env var
export MY_PROXY_KEY=...
harbor run -p tasks/<task> \
  -a freehandts_harbor:FreehandTSAgent \
  -m openai/gpt-6-astra \
  --base-url http://<proxy>/v1 \
  --api-key-name MY_PROXY_KEY \
  --ak max_turns=40 \
  --ak max_cost_usd=2.0

# Anthropic Messages
export ANTHROPIC_API_KEY=...
harbor run -p tasks/<task> \
  -a freehandts_harbor:FreehandTSAgent \
  -m anthropic/claude-opus-4-6 \
  --ak reasoning_effort=high

# Keyless local/proxy endpoint with explicit token pricing
harbor run -p tasks/<task> \
  -a freehandts_harbor:FreehandTSAgent \
  -m my-local-model \
  --ak api_base=http://127.0.0.1:8080/v1 \
  --ak auth=none \
  --ak 'pricing_per_token={"input":1e-5,"cached_input":1e-6,"output":5e-5}'
```

## Options & Overrides

### Harbor Connection Flags

- `--base-url <URL>` (or `--ak api_base=<URL>`): Inference API base URL including API version (for example `http://<host>:<port>/v1`).
- `--api-key-name <VAR>` (or `--ak api_key_env=<VAR>`): Name of the environment variable holding the inference API key.
- `--api-format <openai_responses|openai_chat_completions|anthropic_messages|google_generate_content>` (or `--ak provider=<openai-responses|openai-chat|anthropic|gemini>`): Wire protocol.
- `--ae <VAR>=<VALUE>`: Agent-scoped environment variable (takes precedence over ambient host `os.environ` for the configured `api_key_env`).

### Adapter Kwargs (`--ak`)

| Option | Default | Description |
| :--- | :--- | :--- |
| `session_root` | Auto (`mktemp -d`) | Explicit base directory inside the container. Each trial creates its own exclusive mode-`0700` `fht-session.XXXXXX` subdirectory (preserving any pre-existing caller files). When omitted, a writable base is probed under `$HOME/.freehandts/harbor`, `$TMPDIR`, `/var/tmp`, or `/freehandts/harbor`. |
| `runtime_bundle` | Packaged / `dist/freehandts-runtime.mjs` | Override host path to `freehandts-runtime.mjs` (also overridable via `FREEHANDTS_HARBOR_RUNTIME`). |
| `prompt_path` | Verbatim FreeHandTS prompt | Optional host path to a custom `prompt.md`. |
| `poll_interval_s` | `60.0` | Polling interval in seconds for `.state/meta.json`. |

Standard FreeHandTS `AgentConfig` fields (such as `reasoning_effort`, `max_turns`, `max_output_tokens`, `max_cost_usd`, `pricing_per_token`, `compaction`, `stream`, `prompt_cache_key`, `workdir`, `shell_environment_policy`, `request_max_retries`, `stream_max_retries`, `unbounded_connection_retries`, `service_tier`) are also accepted via `--ak` and validated before container setup. Benchmark defaults set `stream=false`, `prompt_cache_key=false`, `auth="api_key"`, and `pricing_per_token=null` (using built-in model pricing when known and reporting `cost_usd=null` when unknown).

## Container Isolation, Credentials & Logs

- **Non-root safe staging:** Uploaded files are staged in a unique temporary directory outside the session directory with world-readable host modes, then copied into the uniquely owned session directory as the container's agent user.
- **Credential separation:** Raw `api_key` kwargs are rejected. `FreehandTSAgent.extra_env` filters sensitive and harness-internal variables out of Harbor's `scoped_exec_env` overlay while preserving normal non-sensitive environment variables. Only the single configured `api_key_env` variable is forwarded to the runtime process when `auth` is `api_key`/`auto` (none when `auth=none`). `FREEHANDTS_HOME` points at an isolated directory cleaned up after every run (including pre-run errors and cancellations), and by default `shell_environment_policy` excludes sensitive variables from the agent's `bash` tool subprocesses. Forwarded secrets are redacted from captured logs and never written to `config.json`, `run.sh`, or metadata.
- **Accounting, errors & cancellation:** `.state/meta.json` is polled during execution and refreshed on normal exit, runtime error, or cancellation (`SIGTERM` sent to the recorded runtime PID). Partial/final tokens, `cost_usd` (`null` when `cost_known` is `false`), `exit_code`, `status`, `runtime.stdout.log`/`runtime.stderr.log`, and the full session tree (`harness/`) are saved under the trial's agent logs directory.

## Offline Verification

With `dist/freehandts-runtime.mjs` built and `harbor` available in your Python 3.12+ venv:

```sh
/path/to/harbor-venv/bin/python -m unittest discover -s integrations/harbor/tests -v
```
