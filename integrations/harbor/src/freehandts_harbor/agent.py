"""Harbor benchmark adapter for the standalone FreeHandTS TypeScript runtime.

Invocation example::

    harbor run -p tasks/<task> -a freehandts_harbor:FreehandTSAgent \
        -m openai/gpt-6-astra --ak reasoning_effort=high

The host side validates options, checks that the task container provides
Node.js >= 22.12, provisions uniquely owned writable session and home
directories (including for non-root container users), uploads the built
``freehandts-runtime.mjs`` bundle along with ``config.json``, ``prompt.md``,
and ``task.md``, polls ``.state/meta.json`` for token/cost accounting, and
downloads session artifacts and logs afterwards.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shlex
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any

try:
    from harbor.agents.base import BaseAgent
    from harbor.environments.base import BaseEnvironment
    from harbor.models.agent.context import AgentContext
except ImportError as exc:  # pragma: no cover - exercised when harbor is absent
    raise ImportError(
        "The FreeHandTS Harbor adapter requires the optional `harbor` package "
        "(Python 3.12+). Install Harbor in your benchmark environment with "
        "`pip install harbor` or `uv pip install harbor`."
    ) from exc

try:
    from harbor.agents.agent_auth_resolution import (
        ModelApiFormat,
        ModelConnectionSpec,
        ProviderAccess,
    )
except ImportError:  # pragma: no cover - compatibility with older harbor releases
    ModelApiFormat = None  # type: ignore[assignment]
    ModelConnectionSpec = None  # type: ignore[assignment]
    ProviderAccess = None  # type: ignore[assignment]

try:
    from harbor.utils.env import is_sensitive_env_key as _harbor_is_sensitive_env_key
except ImportError:  # pragma: no cover - compatibility with older harbor releases
    _harbor_is_sensitive_env_key = None  # type: ignore[assignment]

from .defaults import (
    HARNESS_INTERNAL_ENV_KEYS,
    VERBATIM_PROMPT,
    build_benchmark_config,
    get_version,
    is_sensitive_env_key as _default_is_sensitive_env_key,
    resolve_runtime_bundle,
    validate_safe_path_str,
)


def _is_sensitive_env_key(key: str) -> bool:
    if _harbor_is_sensitive_env_key is not None:
        return bool(_harbor_is_sensitive_env_key(key))
    return _default_is_sensitive_env_key(key)

log = logging.getLogger("freehandts.harbor")

ENV_NOTE = "<environment>\ncwd: {workdir} (the task's container; you are {user})\n</environment>\n\n"

_NODE_VERSION_CHECK = (
    'const [maj, min] = process.versions.node.split(".").map(Number); '
    'process.stdout.write(process.versions.node); '
    'process.exit(maj > 22 || (maj === 22 && min >= 12) ? 0 : 2);'
)

_RUN_SH = """#!/bin/sh
set -eu
if [ -z "${FREEHANDTS_SESSION:-}" ]; then
    echo "FREEHANDTS_SESSION is not set" >&2
    exit 1
fi
mkdir -p "$FREEHANDTS_SESSION/.state"
printf '%s\\n' "$$" > "$FREEHANDTS_SESSION/.state/run.pid"
exec node "$FREEHANDTS_SESSION/src/freehandts-runtime.mjs"
"""

_PROVISION_EXPLICIT_SCRIPT = """
set -eu
base="$1"
mkdir -p "$base"
sess=$(mktemp -d "$base/fht-session.XXXXXX")
if ! mkdir -p "$sess/src" "$sess/log" "$sess/.state" \
    || ! touch "$sess/.state/.w" \
    || ! rm -f "$sess/.state/.w"; then
    rm -rf -- "$sess" 2>/dev/null || true
    exit 1
fi
chmod 700 "$sess" 2>/dev/null || true

home_dir=""
for hbase in "${TMPDIR:-/tmp}" /var/tmp "$base"; do
    [ -n "$hbase" ] || continue
    if mkdir -p "$hbase" 2>/dev/null; then
        if home_dir=$(mktemp -d "$hbase/fht-home.XXXXXX" 2>/dev/null); then
            chmod 700 "$home_dir" 2>/dev/null || true
            break
        fi
    fi
done
if [ -z "$home_dir" ]; then
    rm -rf -- "$sess" 2>/dev/null || true
    echo "could not create isolated home directory" >&2
    exit 1
fi
printf 'FHT_SESSION=%s\\n' "$sess"
printf 'FHT_HOME=%s\\n' "$home_dir"
""".strip()

_PROVISION_AUTO_SCRIPT = """
set -eu
uid=$(id -u 2>/dev/null || echo 1)
picked_base=""
for cand in "${HOME:-}/.freehandts/harbor" "${TMPDIR:-/tmp}" /var/tmp /freehandts/harbor; do
    case "$cand" in
        ""|/.freehandts/harbor)
            if [ "$uid" != "0" ]; then
                continue
            fi
            ;;
    esac
    if mkdir -p "$cand" 2>/dev/null; then
        if sess=$(mktemp -d "$cand/fht-session.XXXXXX" 2>/dev/null); then
            if mkdir -p "$sess/src" "$sess/log" "$sess/.state" 2>/dev/null \
                && touch "$sess/.state/.w" 2>/dev/null \
                && rm -f "$sess/.state/.w"; then
                chmod 700 "$sess" 2>/dev/null || true
                picked_base="$cand"
                break
            fi
            rm -rf -- "$sess" 2>/dev/null || true
        fi
    fi
done
if [ -z "$picked_base" ]; then
    echo "no writable harness base directory" >&2
    exit 1
fi
if ! home_dir=$(mktemp -d "$picked_base/fht-home.XXXXXX" 2>/dev/null); then
    rm -rf -- "$sess" 2>/dev/null || true
    echo "could not create isolated home directory" >&2
    exit 1
fi
chmod 700 "$home_dir" 2>/dev/null || true
printf 'FHT_SESSION=%s\\n' "$sess"
printf 'FHT_HOME=%s\\n' "$home_dir"
""".strip()

_MKTEMP_STAGE_SCRIPT = """
set -eu
root="$1"
parent=$(dirname "$root")
for base in "$parent" "${TMPDIR:-/tmp}" /var/tmp; do
    [ -n "$base" ] || continue
    if [ -d "$base" ] && stage=$(mktemp -d "$base/fht-stage.XXXXXX" 2>/dev/null); then
        chmod 755 "$stage" 2>/dev/null || true
        printf 'FHT_STAGE=%s\\n' "$stage"
        exit 0
    fi
done
echo "could not create writable staging directory" >&2
exit 1
""".strip()

_INSTALL_STAGE_SCRIPT = """
set -eu
root="$1"
stage="$2"
mkdir -p "$root/src" "$root/log" "$root/.state"
cp -f -- "$stage/src/freehandts-runtime.mjs" "$root/src/freehandts-runtime.mjs"
cp -f -- "$stage/src/run.sh" "$root/src/run.sh"
cp -f -- "$stage/prompt.md" "$root/prompt.md"
cp -f -- "$stage/config.json" "$root/config.json"
cp -f -- "$stage/task.md" "$root/task.md"
chmod 755 "$root/src/run.sh"
chmod 644 "$root/src/freehandts-runtime.mjs" "$root/prompt.md" "$root/config.json" "$root/task.md"
chmod -R u+rwX "$root"
chmod 700 "$root" 2>/dev/null || true
rm -rf -- "$stage" 2>/dev/null || true
""".strip()

_STOP_PID_NODE = (
    'const fs = require("node:fs");'
    'const f = process.argv[1];'
    'if (!f || !fs.existsSync(f)) process.exit(0);'
    'const m = fs.readFileSync(f, "utf8").match(/\\d+/);'
    'const pid = m ? Number(m[0]) : 0;'
    'if (!pid) process.exit(0);'
    'try { process.kill(pid, "SIGTERM"); } catch { process.exit(0); }'
    'const deadline = Date.now() + 2000;'
    'const t = setInterval(() => {'
    '  try { process.kill(pid, 0); } catch { clearInterval(t); process.exit(0); }'
    '  if (Date.now() >= deadline) {'
    '    try { process.kill(pid, "SIGKILL"); } catch {}'
    '    clearInterval(t);'
    '    process.exit(0);'
    '  }'
    '}, 50);'
)


def _extract_marker(stdout: str | None, prefix: str) -> str | None:
    if not stdout:
        return None
    for line in reversed(stdout.splitlines()):
        stripped = line.strip()
        if stripped.startswith(prefix):
            return stripped[len(prefix) :]
    return None


def _redact_secrets(text: str, secrets: list[str]) -> str:
    result = text
    for secret in secrets:
        if secret:
            result = result.replace(secret, "[REDACTED]")
    return result


def _terminal_error_summary(exit_code: int | None, error_detail: str | None) -> str | None:
    if error_detail:
        return error_detail
    if exit_code is None or exit_code == 0:
        return None
    sig_names = {
        130: "SIGINT",
        -2: "SIGINT",
        137: "SIGKILL",
        -9: "SIGKILL",
        139: "SIGSEGV",
        -11: "SIGSEGV",
        143: "SIGTERM",
        -15: "SIGTERM",
    }
    sig = sig_names.get(exit_code)
    if sig:
        return f"runtime terminated with exit code {exit_code} ({sig})"
    return f"runtime exited with code {exit_code}"


class FreehandTSAgent(BaseAgent):
    """Harbor ``BaseAgent`` running the built FreeHandTS runtime inside task containers."""

    if hasattr(BaseAgent, "capabilities") and hasattr(BaseAgent.capabilities, "model_copy"):
        capabilities = BaseAgent.capabilities.model_copy(
            update={"base_url": True, "reasoning_effort": True}
        )

    if ModelConnectionSpec is not None and ProviderAccess is not None and ModelApiFormat is not None:
        MODEL_CONNECTION = ModelConnectionSpec(
            default_provider="openai",
            agent_provider_access=ProviderAccess(
                api_key_candidate_names=["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"],
                base_url_candidate_names=[],
            ),
            supported_api_formats=[
                ModelApiFormat.OPENAI_RESPONSES,
                ModelApiFormat.OPENAI_CHAT_COMPLETIONS,
                ModelApiFormat.ANTHROPIC_MESSAGES,
                ModelApiFormat.GOOGLE_GENERATE_CONTENT,
            ],
            api_key_destination_names={
                "openai_responses": "OPENAI_API_KEY",
                "openai_chat_completions": "OPENAI_API_KEY",
                "anthropic_messages": "ANTHROPIC_API_KEY",
                "google_generate_content": "GEMINI_API_KEY",
                "default": "OPENAI_API_KEY",
            },
            base_url_destination_names={"default": None},
            default_api_format_by_provider={
                "openai": ModelApiFormat.OPENAI_RESPONSES,
                "anthropic": ModelApiFormat.ANTHROPIC_MESSAGES,
                "gemini": ModelApiFormat.GOOGLE_GENERATE_CONTENT,
                "google": ModelApiFormat.GOOGLE_GENERATE_CONTENT,
                "default": ModelApiFormat.OPENAI_RESPONSES,
            },
        )

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        logger: logging.Logger | None = None,
        mcp_servers: Any = None,
        skills_dir: str | None = None,
        *args: Any,
        extra_env: dict[str, str] | None = None,
        base_url: str | None = None,
        model_api_key_name: str | None = None,
        model_api_format: Any = None,
        skip_model_parsing: bool = False,
        load_trajectory: str | Path | None = None,
        environment_logs_dir: Any = None,
        **kwargs: Any,
    ) -> None:
        overrides = dict(kwargs)
        raw_session_root = overrides.pop("session_root", None)
        raw_runtime_bundle = overrides.pop("runtime_bundle", None)
        raw_prompt_path = overrides.pop("prompt_path", None)
        raw_poll_interval = overrides.pop("poll_interval_s", 60.0)
        raw_kw_base_url = overrides.pop("base_url", None)
        overrides.pop("override_setup_timeout_sec", None)

        effective_base_url = base_url if base_url is not None else raw_kw_base_url
        super_kwargs: dict[str, Any] = {
            "extra_env": extra_env,
            "load_trajectory": load_trajectory,
            "environment_logs_dir": environment_logs_dir,
        }
        if ModelConnectionSpec is not None:
            super_kwargs.update(
                base_url=effective_base_url,
                model_api_key_name=model_api_key_name,
                model_api_format=model_api_format,
                skip_model_parsing=skip_model_parsing,
            )

        super().__init__(
            logs_dir,
            model_name,
            logger,
            mcp_servers,
            skills_dir,
            *args,
            **super_kwargs,
            **overrides,
        )

        # Ensure attributes exist even on older Harbor BaseAgent signatures.
        if not hasattr(self, "_extra_env"):
            self._extra_env = dict(extra_env) if extra_env else {}
        if not hasattr(self, "_base_url"):
            self._base_url = effective_base_url
        if not hasattr(self, "_model_api_key_name"):
            self._model_api_key_name = model_api_key_name
        if not hasattr(self, "_model_api_format"):
            self._model_api_format = model_api_format
        if not hasattr(self, "skip_model_parsing"):
            self.skip_model_parsing = skip_model_parsing

        self._explicit_session_root: str | None = (
            validate_safe_path_str(str(raw_session_root), "session_root")
            if raw_session_root is not None
            else None
        )
        self._runtime_bundle_override: str | Path | None = raw_runtime_bundle
        self._prompt_path_override: Path | None = (
            Path(raw_prompt_path).expanduser().resolve()
            if raw_prompt_path is not None
            else None
        )
        try:
            poll_val = float(raw_poll_interval)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"poll_interval_s must be a positive number, got {raw_poll_interval!r}") from exc
        if poll_val <= 0 or poll_val != poll_val:
            raise ValueError(f"poll_interval_s must be a positive number, got {raw_poll_interval!r}")
        self._poll_interval_s = poll_val

        self.overrides: dict[str, Any] = overrides
        self.root: str = ""
        self._home_dir: str = ""
        self._user: str = "root"
        self._container_node_version: str | None = None
        self._context: AgentContext | None = None
        self._t0: float = 0.0

        # Fail fast on invalid config overrides before container setup.
        self._build_config()

    @staticmethod
    def name() -> str:
        return "freehandts"

    def version(self) -> str | None:
        return get_version()

    @property
    def extra_env(self) -> dict[str, str]:
        """Expose only non-sensitive agent env overlays to Harbor Trial's scoped_exec_env.

        Harbor's Trial wraps ``setup()`` and ``run()`` in
        ``environment.scoped_exec_env(agent.extra_env)``, which takes precedence over
        per-exec ``env`` inside ``BaseEnvironment._merge_env``. Keeping credentials and
        harness-internal vars out of this overlay prevents unused or ambient host tokens
        from leaking into setup commands, ``auth=none`` runs, or the agent's bash tool,
        while preserving legitimate non-sensitive task environment variables. The single
        active runtime API key (when ``auth`` is ``api_key``/``auto``) is passed solely
        to the runtime process via ``_resolve_run_env``.
        """
        cfg, _ = self._build_config()
        blocked: set[str] = set(HARNESS_INTERNAL_ENV_KEYS)
        for name in (cfg.get("api_key_env"), self._model_api_key_name):
            if isinstance(name, str) and name:
                blocked.add(name)
        return {
            key: value
            for key, value in self._extra_env.items()
            if key not in blocked and not _is_sensitive_env_key(key)
        }

    def _build_config(self) -> tuple[dict[str, Any], list[str]]:
        return build_benchmark_config(
            model_name=self.model_name,
            overrides=self.overrides,
            base_url=self._base_url,
            model_api_key_name=self._model_api_key_name,
            model_api_format=self._model_api_format,
            skip_model_parsing=self.skip_model_parsing,
            extra_env=self._extra_env,
            logger=self.logger,
        )

    def _load_prompt(self) -> str:
        if self._prompt_path_override is not None:
            if not self._prompt_path_override.is_file():
                raise FileNotFoundError(
                    f"Configured prompt_path does not exist: {self._prompt_path_override}"
                )
            return self._prompt_path_override.read_text(encoding="utf-8")
        return VERBATIM_PROMPT

    def _resolve_run_env(self, cfg: dict[str, Any]) -> tuple[dict[str, str], list[str]]:
        """Build the minimal container execution env with strict credential separation."""
        run_env: dict[str, str] = {
            "FREEHANDTS_SESSION": self.root,
            "FREEHANDTS_HOME": self._home_dir,
        }
        forwarded_secrets: list[str] = []

        if cfg.get("auth") in ("api_key", "auto"):
            target_var = cfg.get("api_key_env")
            if isinstance(target_var, str) and target_var:
                candidate_sources: list[str] = []
                for name in (self._model_api_key_name, target_var):
                    if isinstance(name, str) and name and name not in candidate_sources:
                        candidate_sources.append(name)

                value: str | None = None
                for source in (self._extra_env, os.environ):
                    for key in candidate_sources:
                        raw = source.get(key)
                        if isinstance(raw, str) and raw.strip():
                            value = raw.strip()
                            break
                    if value is not None:
                        break

                if value is not None:
                    run_env[target_var] = value
                    forwarded_secrets.append(value)

        return run_env, forwarded_secrets

    async def _provision_workspace(self, environment: BaseEnvironment) -> None:
        if self._explicit_session_root is not None:
            cmd = (
                f"sh -c {shlex.quote(_PROVISION_EXPLICIT_SCRIPT)} -- "
                f"{shlex.quote(self._explicit_session_root)}"
            )
        else:
            cmd = f"sh -c {shlex.quote(_PROVISION_AUTO_SCRIPT)}"

        res = await environment.exec(cmd)
        session_dir = _extract_marker(res.stdout, "FHT_SESSION=")
        home_dir = _extract_marker(res.stdout, "FHT_HOME=")
        if res.return_code != 0 or not session_dir or not home_dir:
            detail = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()[-600:]
            raise RuntimeError(
                f"freehandts setup failed: could not provision a writable session directory "
                f"(agent user {self._user}, exit {res.return_code}): {detail}"
            )
        self.root = session_dir
        self._home_dir = home_dir

    async def setup(self, environment: BaseEnvironment) -> None:
        user_res = await environment.exec("id -un 2>/dev/null || id -u")
        self._user = (user_res.stdout or "").strip() or "unknown"

        node_res = await environment.exec(f"node -e {shlex.quote(_NODE_VERSION_CHECK)}")
        found_version = (node_res.stdout or "").strip()
        if node_res.return_code != 0:
            if node_res.return_code == 127 or not found_version:
                detail = (node_res.stderr or "").strip()[-400:]
                raise RuntimeError(
                    "freehandts setup failed: Node.js >= 22.12.0 is required in the task container, "
                    f"but `node` was not found (exit {node_res.return_code}): {detail}"
                )
            raise RuntimeError(
                f"freehandts setup failed: task container has Node.js {found_version}, "
                "but FreeHandTS requires Node.js >= 22.12.0."
            )
        self._container_node_version = found_version

        await self._provision_workspace(environment)
        log.info(
            "freehandts %s: container user=%s node=%s session=%s",
            self.version(),
            self._user,
            self._container_node_version,
            self.root,
        )

    async def _create_stage_dir(self, environment: BaseEnvironment) -> str:
        cmd = f"sh -c {shlex.quote(_MKTEMP_STAGE_SCRIPT)} -- {shlex.quote(self.root)}"
        res = await environment.exec(cmd)
        stage = _extract_marker(res.stdout, "FHT_STAGE=")
        if res.return_code != 0 or not stage:
            detail = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()[-500:]
            raise RuntimeError(
                f"freehandts: could not create staging directory (exit {res.return_code}): {detail}"
            )
        return stage

    def _collect_redaction_secrets(self, forwarded_secrets: list[str]) -> list[str]:
        secrets: list[str] = list(forwarded_secrets)
        for key, value in self._extra_env.items():
            if (
                isinstance(value, str)
                and value.strip()
                and (_is_sensitive_env_key(key) or key == self._model_api_key_name)
                and value.strip() not in secrets
            ):
                secrets.append(value.strip())
        return secrets

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        self._context = context
        self._t0 = time.monotonic()
        self.logs_dir.mkdir(parents=True, exist_ok=True)

        stage: str | None = None
        stage_cleaned = False
        poller: asyncio.Task[None] | None = None
        runtime_started = False
        exec_res: Any = None
        cancelled = False
        exec_exception: Exception | None = None
        forwarded_secrets: list[str] = []

        try:
            if not self.root or not self._home_dir:
                await self.setup(environment)

            cfg, _shielded = self._build_config()
            bundle_path = resolve_runtime_bundle(self._runtime_bundle_override)
            prompt_text = self._load_prompt()
            task_text = (
                ENV_NOTE.format(workdir=cfg["workdir"], user=self._user)
                + instruction.strip()
                + "\n"
            )

            stage = await self._create_stage_dir(environment)
            with tempfile.TemporaryDirectory() as td:
                tmp = Path(td)
                tmp_src = tmp / "src"
                tmp_src.mkdir(mode=0o755)

                runtime_dst = tmp_src / "freehandts-runtime.mjs"
                shutil.copyfile(bundle_path, runtime_dst)
                runtime_dst.chmod(0o644)

                run_sh = tmp_src / "run.sh"
                run_sh.write_text(_RUN_SH, encoding="utf-8")
                run_sh.chmod(0o755)
                tmp_src.chmod(0o755)

                prompt_file = tmp / "prompt.md"
                prompt_file.write_text(prompt_text, encoding="utf-8")
                prompt_file.chmod(0o644)

                config_file = tmp / "config.json"
                config_file.write_text(json.dumps(cfg, indent=1) + "\n", encoding="utf-8")
                config_file.chmod(0o644)

                task_file = tmp / "task.md"
                task_file.write_text(task_text, encoding="utf-8")
                task_file.chmod(0o644)

                await environment.upload_dir(tmp_src, f"{stage}/src")
                await environment.upload_file(prompt_file, f"{stage}/prompt.md")
                await environment.upload_file(config_file, f"{stage}/config.json")
                await environment.upload_file(task_file, f"{stage}/task.md")

            install_cmd = (
                f"sh -c {shlex.quote(_INSTALL_STAGE_SCRIPT)} -- "
                f"{shlex.quote(self.root)} {shlex.quote(stage)}"
            )
            install_res = await environment.exec(install_cmd)
            if install_res.return_code != 0:
                detail = ((install_res.stdout or "") + "\n" + (install_res.stderr or "")).strip()[-900:]
                raise RuntimeError(
                    f"freehandts: could not install runtime into {self.root} "
                    f"(agent user {self._user}, exit {install_res.return_code}): {detail}"
                )
            stage_cleaned = True

            log.info(
                "freehandts: model=%s provider=%s effort=%s api=%s",
                cfg["model"],
                cfg["provider"],
                cfg["reasoning_effort"],
                cfg["api_base"],
            )

            run_env, forwarded_secrets = self._resolve_run_env(cfg)
            run_cmd = f"sh {shlex.quote(f'{self.root}/src/run.sh')}"

            poller = asyncio.create_task(self._poll_meta(environment))
            runtime_started = True
            exec_res = await environment.exec(run_cmd, cwd=self.root, env=run_env)
            log.info("freehandts: run.sh exited %s", exec_res.return_code)
        except asyncio.CancelledError:
            cancelled = True
            raise
        except Exception as exc:
            exec_exception = exc
            raise
        finally:
            if poller is not None:
                poller.cancel()
                try:
                    await poller
                except (asyncio.CancelledError, Exception):
                    pass

            redaction_secrets = self._collect_redaction_secrets(forwarded_secrets)
            await self._finalize_run(
                environment=environment,
                exec_res=exec_res,
                cancelled=cancelled,
                exec_exception=exec_exception,
                forwarded_secrets=redaction_secrets,
                stage=None if stage_cleaned else stage,
                runtime_started=runtime_started,
            )

        if exec_res is not None and exec_res.return_code != 0:
            summary = self._error_summary(exec_res, self._collect_redaction_secrets(forwarded_secrets))
            log.warning(
                "freehandts runtime exited with code %s (preserving artifacts for verifier): %s",
                exec_res.return_code,
                summary,
            )

    async def _finalize_run(
        self,
        *,
        environment: BaseEnvironment,
        exec_res: Any,
        cancelled: bool,
        exec_exception: Exception | None,
        forwarded_secrets: list[str],
        stage: str | None = None,
        runtime_started: bool = False,
    ) -> None:
        async def _cleanup() -> None:
            if cancelled and runtime_started and self.root:
                try:
                    pid_file = f"{self.root}/.state/run.pid"
                    stop_cmd = (
                        f"node -e {shlex.quote(_STOP_PID_NODE)} -- {shlex.quote(pid_file)}"
                    )
                    await environment.exec(stop_cmd)
                except Exception:
                    log.debug("freehandts: could not stop container runtime on cancel", exc_info=True)

            if stage:
                try:
                    await environment.exec(f"rm -rf -- {shlex.quote(stage)} 2>/dev/null || true")
                except Exception:
                    log.debug("freehandts: could not clean up staging dir", exc_info=True)

            self._write_exec_logs(exec_res, forwarded_secrets)

            exit_code = exec_res.return_code if exec_res is not None else None
            error_detail: str | None = None
            if exec_exception is not None:
                error_detail = _redact_secrets(str(exec_exception), forwarded_secrets)[:500]
            elif exec_res is not None and exec_res.return_code != 0:
                error_detail = self._error_summary(exec_res, forwarded_secrets)

            try:
                await self._refresh(
                    environment,
                    exit_code=exit_code,
                    cancelled=cancelled,
                    error_detail=error_detail,
                    finalizing=True,
                )
            except Exception:
                log.warning("freehandts: could not refresh meta.json", exc_info=True)

            if self.root:
                try:
                    await environment.download_dir(self.root, self.logs_dir / "harness")
                except Exception:
                    log.warning("freehandts: could not download harness dir", exc_info=True)

            if self._home_dir and self._home_dir != self.root:
                home_to_remove = self._home_dir
                self._home_dir = ""
                try:
                    await environment.exec(f"rm -rf -- {shlex.quote(home_to_remove)} 2>/dev/null || true")
                except Exception:
                    log.debug("freehandts: could not clean up isolated home dir", exc_info=True)

        try:
            await asyncio.wait_for(_cleanup(), timeout=15.0)
        except Exception:
            log.warning("freehandts: post-run cleanup did not finish cleanly", exc_info=True)

    def _write_exec_logs(self, exec_res: Any, forwarded_secrets: list[str]) -> None:
        if exec_res is None:
            return
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        stdout = exec_res.stdout or ""
        stderr = exec_res.stderr or ""
        if stdout:
            (self.logs_dir / "runtime.stdout.log").write_text(
                _redact_secrets(stdout, forwarded_secrets),
                encoding="utf-8",
            )
        if stderr:
            (self.logs_dir / "runtime.stderr.log").write_text(
                _redact_secrets(stderr, forwarded_secrets),
                encoding="utf-8",
            )

    def _error_summary(self, exec_res: Any, forwarded_secrets: list[str]) -> str:
        ctx = self._context
        if ctx is not None and isinstance(ctx.metadata, dict):
            summary = ctx.metadata.get("finish_summary")
            if isinstance(summary, str) and summary.strip():
                return _redact_secrets(summary.strip(), forwarded_secrets)[:500]
        raw = ((exec_res.stderr or "") or (exec_res.stdout or "")).strip()
        if raw:
            return _redact_secrets(raw, forwarded_secrets)[-500:]
        fallback = _terminal_error_summary(getattr(exec_res, "return_code", None), None)
        return fallback or "see harness logs for details"

    async def _poll_meta(self, environment: BaseEnvironment) -> None:
        while True:
            await asyncio.sleep(self._poll_interval_s)
            try:
                await self._refresh(environment)
            except Exception:
                log.debug("freehandts: meta poll failed", exc_info=True)

    async def _refresh(
        self,
        environment: BaseEnvironment,
        *,
        exit_code: int | None = None,
        cancelled: bool = False,
        error_detail: str | None = None,
        finalizing: bool = False,
    ) -> None:
        meta: dict[str, Any] | None = None
        if self.root:
            meta_path = f"{self.root}/.state/meta.json"
            res = await environment.exec(f"cat -- {shlex.quote(meta_path)} 2>/dev/null")
            if res.return_code == 0 and (res.stdout or "").strip():
                try:
                    parsed = json.loads(res.stdout)
                    if isinstance(parsed, dict):
                        meta = parsed
                except ValueError:
                    log.debug("freehandts: ignoring invalid meta.json snapshot")

        ctx = self._context
        if ctx is None:
            return

        if meta is not None:
            self._apply_meta(
                ctx,
                meta,
                exit_code=exit_code,
                cancelled=cancelled,
                error_detail=error_detail,
                finalizing=finalizing,
            )
        elif finalizing:
            is_signal_interrupt = exit_code in (130, 143, -2, -15)
            terminal_status = (
                "interrupted" if (cancelled or is_signal_interrupt) else "error"
            )
            summary = _terminal_error_summary(exit_code, error_detail)
            metadata: dict[str, Any] = {
                "harness": self.name(),
                "version": self.version(),
                "status": terminal_status,
                "run_elapsed_s": round(time.monotonic() - self._t0, 1),
                "logs": str(self.logs_dir / "harness"),
            }
            if cancelled or is_signal_interrupt:
                metadata["cancelled"] = True
            if exit_code is not None:
                metadata["exit_code"] = exit_code
            if summary:
                metadata["finish_summary"] = summary
            ctx.metadata = metadata

    def _apply_meta(
        self,
        ctx: AgentContext,
        meta: dict[str, Any],
        *,
        exit_code: int | None = None,
        cancelled: bool = False,
        error_detail: str | None = None,
        finalizing: bool = False,
    ) -> None:
        ctx.n_input_tokens = int(meta.get("input_tokens") or 0)
        ctx.n_cache_tokens = int(meta.get("cached_tokens") or 0)
        ctx.n_output_tokens = int(meta.get("output_tokens") or 0)

        cost_known = meta.get("cost_known")
        if cost_known is False:
            ctx.cost_usd = None
        elif "cost_usd" in meta and meta["cost_usd"] is not None:
            ctx.cost_usd = float(meta["cost_usd"])
        else:
            ctx.cost_usd = None

        metadata: dict[str, Any] = {
            "harness": self.name(),
            "version": self.version(),
            **{k: v for k, v in meta.items() if k != "t0"},
            "run_elapsed_s": round(time.monotonic() - self._t0, 1),
            "logs": str(self.logs_dir / "harness"),
        }
        is_running_like = metadata.get("status") in (None, "", "running")
        is_signal_interrupt = exit_code in (130, 143, -2, -15)
        if cancelled or (finalizing and is_signal_interrupt):
            metadata["cancelled"] = True
            if is_running_like:
                metadata["status"] = "interrupted"
        elif finalizing and ((exit_code is not None and exit_code != 0) or error_detail is not None):
            if is_running_like:
                metadata["status"] = "error"
        if exit_code is not None:
            metadata["exit_code"] = exit_code
        summary = _terminal_error_summary(exit_code, error_detail) if finalizing else error_detail
        if summary and not metadata.get("finish_summary"):
            metadata["finish_summary"] = summary
        ctx.metadata = metadata

    def populate_context_post_run(self, context: AgentContext) -> None:
        if not context.is_empty():
            return
        local_meta = self.logs_dir / "harness" / ".state" / "meta.json"
        if not local_meta.is_file():
            return
        try:
            parsed = json.loads(local_meta.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if isinstance(parsed, dict):
            self._apply_meta(context, parsed)
