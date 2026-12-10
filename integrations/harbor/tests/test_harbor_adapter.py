"""Offline unit, packaging, and end-to-end Harbor Trial tests for FreeHandTSAgent."""

from __future__ import annotations

import os

# Keep offline tests deterministic without LiteLLM fetching remote pricing maps.
os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

import asyncio
import hashlib
import json
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
import warnings
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parents[3]
HARBOR_PKG_ROOT = REPO_ROOT / "integrations" / "harbor"
HARBOR_SRC = HARBOR_PKG_ROOT / "src"
if str(HARBOR_SRC) not in sys.path:
    sys.path.insert(0, str(HARBOR_SRC))
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from harbor.agents.factory import AgentFactory
from harbor.environments.base import BaseEnvironment, ExecResult
from harbor.models.agent.context import AgentContext
from harbor.models.environment_type import EnvironmentType
from harbor.models.trial.config import (
    AgentConfig,
    EnvironmentConfig as TrialEnvironmentConfig,
    TaskConfig,
    TrialConfig,
)
from harbor.trial.trial import Trial
from harbor.utils.import_path import import_class

from freehandts_harbor import (
    VERBATIM_PROMPT,
    FreehandTSAgent,
    build_benchmark_config,
    resolve_runtime_bundle,
)


class _LoopbackResponsesServer:
    """Deterministic local OpenAI Responses fixture server bound to 127.0.0.1:0."""

    def __init__(
        self,
        *,
        mode: str = "write_answer",
        workdir: Path | None = None,
        expected_model: str = "loopback-fixture",
        probe_env_vars: tuple[str, ...] = ("OPENAI_API_KEY",),
        answer_filename: str = "answer.txt",
        answer_text: str = "freehand",
        input_tokens_per_call: int = 120,
        cached_tokens_per_call: int = 20,
        output_tokens_per_call: int = 15,
    ) -> None:
        self.mode = mode
        self.workdir = workdir
        self.expected_model = expected_model
        self.probe_env_vars = probe_env_vars
        self.answer_filename = answer_filename
        self.answer_text = answer_text
        self.input_tokens_per_call = input_tokens_per_call
        self.cached_tokens_per_call = cached_tokens_per_call
        self.output_tokens_per_call = output_tokens_per_call
        self.requests: list[dict[str, Any]] = []
        self.first_request_event = threading.Event()
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def api_base(self) -> str:
        assert self._server is not None
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}/v1"

    def __enter__(self) -> _LoopbackResponsesServer:
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                body = json.loads(raw.decode("utf-8"))
                outer.requests.append(
                    {
                        "path": self.path,
                        "authorization": self.headers.get("Authorization"),
                        "body": body,
                    }
                )
                outer.first_request_event.set()

                if self.path != "/v1/responses" or body.get("model") != outer.expected_model:
                    self._send_json(400, {"error": {"message": "unexpected path or model"}})
                    return

                has_tool_result = any(
                    isinstance(item, dict) and item.get("type") == "function_call_output"
                    for item in body.get("input", [])
                )

                if outer.mode == "error_after_turn1" and has_tool_result:
                    self._send_json(
                        400,
                        {
                            "error": {
                                "code": "invalid_request_error",
                                "message": "synthetic backend error on turn 2",
                            }
                        },
                    )
                    return

                if outer.mode == "slow_for_cancel":
                    output = {
                        "type": "function_call",
                        "id": "item_slow",
                        "call_id": "call_slow",
                        "name": "bash",
                        "arguments": json.dumps(
                            {"command": "sleep 30", "timeout_s": 60, "description": "Sleep while awaiting cancel"}
                        ),
                    }
                elif outer.mode == "sigkill_runtime_turn1":
                    if not has_tool_result:
                        # Turn 1 completes normally so runtime flushes turn 1 tokens/cost to meta.json
                        # while status remains "running".
                        output = {
                            "type": "function_call",
                            "id": "item_step1",
                            "call_id": "call_step1",
                            "name": "bash",
                            "arguments": json.dumps(
                                {"command": "echo turn1-ok", "timeout_s": 10, "description": "Complete turn 1"}
                            ),
                        }
                    else:
                        # Turn 2 sends real SIGKILL to the runtime PID while meta.status is still "running".
                        cmd = 'kill -9 "$(cat "$FREEHANDTS_SESSION/.state/run.pid")"'
                        output = {
                            "type": "function_call",
                            "id": "item_kill",
                            "call_id": "call_kill",
                            "name": "bash",
                            "arguments": json.dumps(
                                {"command": cmd, "timeout_s": 10, "description": "Simulate OOM SIGKILL on runtime"}
                            ),
                        }
                elif has_tool_result:
                    output = {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "Done."}],
                    }
                else:
                    base = outer.workdir if outer.workdir else Path(".")
                    target = str(base / outer.answer_filename)
                    probe = str(base / "env_probe.json")
                    probe_vars = list(outer.probe_env_vars)
                    probe_lines = "; ".join(
                        f'printf "%s=%s\\n" {var} "${{{var}:-MISSING}}"' for var in probe_vars
                    )
                    cmd = (
                        f"printf '%s\\n' '{outer.answer_text}' > '{target}' && "
                        f"({probe_lines}) > '{probe}'"
                    )
                    output = {
                        "type": "function_call",
                        "id": "item_write",
                        "call_id": "call_write",
                        "name": "bash",
                        "arguments": json.dumps(
                            {
                                "command": cmd,
                                "timeout_s": 10,
                                "description": "Write answer and inspect bash environment",
                            }
                        ),
                    }

                payload = {
                    "id": f"fixture-{len(outer.requests)}",
                    "status": "completed",
                    "model": body["model"],
                    "output": [output],
                    "usage": {
                        "input_tokens": outer.input_tokens_per_call,
                        "input_tokens_details": {"cached_tokens": outer.cached_tokens_per_call},
                        "output_tokens": outer.output_tokens_per_call,
                    },
                }
                self._send_json(200, payload)

            def _send_json(self, status: int, data: dict[str, Any]) -> None:
                raw_out = json.dumps(data).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw_out)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(raw_out)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc_info: Any) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)


def _parse_probe_file(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            out[k] = v
    return out


class LocalSubprocessEnvironment(BaseEnvironment):
    """Offline local Harbor BaseEnvironment backed by real POSIX subprocesses.

    Uses the real inherited ``BaseEnvironment._merge_env`` and ``scoped_exec_env``
    ContextVar overlays (with authentic ``persistent_env < per-exec env < scoped_env``
    precedence) and optionally simulates non-root container constraints.
    """

    def __init__(
        self,
        environment_dir: Path,
        environment_name: str,
        session_id: str,
        trial_paths: Any,
        task_env_config: Any,
        logger: Any = None,
        **kwargs: Any,
    ) -> None:
        self._override_home: str | None = kwargs.pop("override_home", None)
        self._override_tmpdir: str | None = kwargs.pop("override_tmpdir", None)
        self._override_path: str | None = kwargs.pop("override_path", None)
        self._readonly_uploads: bool = bool(kwargs.pop("readonly_uploads", False))
        self._workdir: str | None = kwargs.pop("workdir", None)
        self._fail_upload_file: BaseException | None = kwargs.pop("fail_upload_file", None)
        self._fail_install: bool = bool(kwargs.pop("fail_install", False))
        self._forced_run_exit_code: int | None = kwargs.pop("forced_run_exit_code", None)
        self._forced_meta_on_run: dict[str, Any] | None = kwargs.pop("forced_meta_on_run", None)
        self.exec_calls: list[dict[str, Any]] = []
        self._readonly_dirs: list[Path] = []
        self._detached_procs: list[asyncio.subprocess.Process] = []
        super().__init__(
            environment_dir=environment_dir,
            environment_name=environment_name,
            session_id=session_id,
            trial_paths=trial_paths,
            task_env_config=task_env_config,
            logger=logger,
            **kwargs,
        )

    @staticmethod
    def type() -> EnvironmentType:
        return EnvironmentType.DOCKER

    @property
    def is_mounted(self) -> bool:
        return True

    def _validate_definition(self) -> None:
        return

    async def start(self, force_build: bool) -> None:
        self.trial_paths.verifier_dir.mkdir(parents=True, exist_ok=True)
        self.trial_paths.agent_dir.mkdir(parents=True, exist_ok=True)
        if self._workdir:
            Path(self._workdir).mkdir(parents=True, exist_ok=True)

    async def stop(self, delete: bool) -> None:
        for proc in self._detached_procs:
            if proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except Exception:
                    pass
        self._detached_procs.clear()
        for path in reversed(self._readonly_dirs):
            try:
                for p in [path, *path.rglob("*")]:
                    try:
                        p.chmod(0o755 if p.is_dir() else 0o644)
                    except OSError:
                        pass
                shutil.rmtree(path, ignore_errors=True)
            except OSError:
                pass
        self._readonly_dirs.clear()

    def _map_path(self, raw: str) -> str:
        tests_dir = str(self.trial_paths.trial_dir / "_env_tests")
        verifier_dir = str(self.trial_paths.verifier_dir)
        agent_dir = str(self.trial_paths.agent_dir)
        if raw == "/tests" or raw.startswith("/tests/"):
            return tests_dir + raw[len("/tests") :]
        if raw == "/logs/verifier" or raw.startswith("/logs/verifier/"):
            return verifier_dir + raw[len("/logs/verifier") :]
        if raw == "/logs/agent" or raw.startswith("/logs/agent/"):
            return agent_dir + raw[len("/logs/agent") :]
        return raw

    def _map_command(self, command: str) -> str:
        tests_dir = str(self.trial_paths.trial_dir / "_env_tests")
        verifier_dir = str(self.trial_paths.verifier_dir)
        agent_dir = str(self.trial_paths.agent_dir)
        return (
            command.replace("/tests/", f"{tests_dir}/")
            .replace("/logs/verifier/", f"{verifier_dir}/")
            .replace("/logs/verifier", verifier_dir)
            .replace("/logs/agent/", f"{agent_dir}/")
            .replace("/logs/agent", agent_dir)
        )

    async def exec(
        self,
        command: str,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        timeout_sec: int | None = None,
        user: str | int | None = None,
    ) -> ExecResult:
        # Use Harbor's real BaseEnvironment._merge_env (persistent < per-exec < scoped_exec_env).
        overlay = self._merge_env(env) or {}
        merged_env = {
            "PATH": self._override_path if self._override_path is not None else os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": self._override_home if self._override_home is not None else os.environ.get("HOME", "/tmp"),
            "TMPDIR": self._override_tmpdir if self._override_tmpdir is not None else os.environ.get("TMPDIR", "/tmp"),
            "HARBOR_VERIFIER_DIR": str(self.trial_paths.verifier_dir),
            "HARBOR_WORKDIR": self._workdir or str(self.trial_paths.trial_dir),
            **overlay,
        }

        mapped_command = self._map_command(command)
        mapped_cwd = self._map_path(cwd) if cwd else (self._workdir or str(self.trial_paths.trial_dir))
        self.exec_calls.append(
            {
                "command": mapped_command,
                "cwd": mapped_cwd,
                "env": dict(env or {}),
                "merged_overlay": dict(overlay),
            }
        )

        if self._fail_install and 'cp -f -- "$stage/src/freehandts-runtime.mjs"' in mapped_command:
            return ExecResult(stdout="", stderr="simulated install failure\n", return_code=1)

        if (
            self._forced_run_exit_code is not None
            and not mapped_command.startswith("sh -c ")
            and "/src/run.sh" in mapped_command
        ):
            if self._forced_meta_on_run is not None and "FREEHANDTS_SESSION" in merged_env:
                meta_path = Path(merged_env["FREEHANDTS_SESSION"]) / ".state" / "meta.json"
                meta_path.parent.mkdir(parents=True, exist_ok=True)
                meta_path.write_text(json.dumps(self._forced_meta_on_run, indent=1) + "\n", encoding="utf-8")
            return ExecResult(stdout="", stderr="", return_code=self._forced_run_exit_code)

        proc = await asyncio.create_subprocess_shell(
            mapped_command,
            cwd=mapped_cwd,
            env=merged_env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.communicate()
            raise
        except asyncio.CancelledError:
            self._detached_procs.append(proc)
            asyncio.create_task(proc.wait())
            raise

        raw_rc = int(proc.returncode or 0)
        # Match POSIX / docker exec convention (128 + signal) when terminated by signal.
        normalized_rc = 128 + abs(raw_rc) if raw_rc < 0 else raw_rc
        return ExecResult(
            stdout=stdout_b.decode("utf-8", errors="replace"),
            stderr=stderr_b.decode("utf-8", errors="replace"),
            return_code=normalized_rc,
        )

    async def upload_file(self, source_path: Path | str, target_path: str) -> None:
        if self._fail_upload_file is not None:
            raise self._fail_upload_file
        src = Path(source_path)
        dst = Path(self._map_path(target_path))
        if src.resolve() == dst.resolve():
            return
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        if self._readonly_uploads:
            dst.chmod(0o444)

    async def upload_dir(self, source_dir: Path | str, target_dir: str) -> None:
        src = Path(source_dir)
        dst = Path(self._map_path(target_dir))
        if src.resolve() == dst.resolve():
            return
        if dst.exists():
            shutil.rmtree(dst)
        shutil.copytree(src, dst)
        if self._readonly_uploads:
            self._readonly_dirs.append(dst)
            for item in sorted(dst.rglob("*"), reverse=True):
                item.chmod(0o555 if item.is_dir() else 0o444)
            dst.chmod(0o555)

    async def download_file(self, source_path: str, target_path: Path | str) -> None:
        src = Path(self._map_path(source_path))
        dst = Path(target_path)
        if src.resolve() == dst.resolve():
            return
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)

    async def download_dir(self, source_dir: str, target_dir: Path | str) -> None:
        src = Path(self._map_path(source_dir))
        dst = Path(target_dir)
        if src.resolve() == dst.resolve():
            return
        if dst.exists():
            shutil.rmtree(dst)
        shutil.copytree(src, dst)


def _make_local_env(root: Path, **kwargs: Any) -> LocalSubprocessEnvironment:
    from harbor.models.task.config import EnvironmentConfig as TaskEnvConfig
    from harbor.models.trial.paths import TrialPaths

    trial_dir = root / "trial"
    trial_dir.mkdir(parents=True, exist_ok=True)
    env_dir = root / "env"
    env_dir.mkdir(parents=True, exist_ok=True)
    if "override_home" not in kwargs:
        home_dir = root / "home"
        home_dir.mkdir(parents=True, exist_ok=True)
        kwargs["override_home"] = str(home_dir)
    return LocalSubprocessEnvironment(
        environment_dir=env_dir,
        environment_name="local-test",
        session_id="test-session",
        trial_paths=TrialPaths(trial_dir=trial_dir),
        task_env_config=TaskEnvConfig(),
        **kwargs,
    )


def _write_task_dir(task_dir: Path, *, answer_filename: str = "answer.txt", expected_text: str = "freehand") -> None:
    (task_dir / "tests").mkdir(parents=True, exist_ok=True)
    (task_dir / "task.toml").write_text(
        'schema_version = "1.4"\n'
        "[agent]\ntimeout_sec = 60\n"
        "[verifier]\ntimeout_sec = 30\n",
        encoding="utf-8",
    )
    (task_dir / "instruction.md").write_text(
        f"Write the single line `{expected_text}` followed by a newline into {answer_filename}.\n",
        encoding="utf-8",
    )
    test_sh = task_dir / "tests" / "test.sh"
    test_sh.write_text(
        "#!/bin/sh\n"
        'mkdir -p "$HARBOR_VERIFIER_DIR"\n'
        f'if printf "{expected_text}\\n" | cmp -s - "$HARBOR_WORKDIR/{answer_filename}"; then\n'
        '    echo 1 > "$HARBOR_VERIFIER_DIR/reward.txt"\n'
        "else\n"
        '    echo 0 > "$HARBOR_VERIFIER_DIR/reward.txt"\n'
        "fi\n",
        encoding="utf-8",
    )
    test_sh.chmod(0o755)


class TestHarborAdapter(unittest.IsolatedAsyncioTestCase):
    def test_harbor_importer_and_factory(self) -> None:
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            cls = import_class("freehandts_harbor:FreehandTSAgent", label="agent")
        self.assertIs(cls, FreehandTSAgent)
        deprecations = [w for w in caught if issubclass(w.category, DeprecationWarning)]
        self.assertEqual(deprecations, [])

        with tempfile.TemporaryDirectory() as td:
            agent_cfg = AgentConfig(
                import_path="freehandts_harbor:FreehandTSAgent",
                model_name="openai/gpt-6-astra",
                base_url="http://127.0.0.1:9999/v1",
                model_api_key_name="BENCH_KEY",
                env={
                    "BENCH_KEY": "secret-1",
                    "EXTRA_HOST_TOKEN": "secret-2",
                    "NORMAL_VAR": "keep-me",
                    "FREEHANDTS_SESSION": "/should-not-hijack",
                },
                kwargs={"reasoning_effort": "medium", "max_turns": "12"},
            )
            agent = AgentFactory.create_agent_from_config(agent_cfg, logs_dir=Path(td))
            self.assertIsInstance(agent, FreehandTSAgent)
            self.assertEqual(agent.name(), "freehandts")
            self.assertTrue(agent.version())
            self.assertTrue(agent.capabilities.base_url)
            self.assertTrue(agent.capabilities.reasoning_effort)

            # Supported Harbor extra_env property exposes only non-sensitive, non-internal vars.
            self.assertEqual(agent.extra_env, {"NORMAL_VAR": "keep-me"})

            cfg, shielded = agent._build_config()
            self.assertEqual(cfg["model"], "gpt-6-astra")
            self.assertEqual(cfg["provider"], "openai-responses")
            self.assertEqual(cfg["api_base"], "http://127.0.0.1:9999/v1")
            self.assertEqual(cfg["api_key_env"], "BENCH_KEY")
            self.assertEqual(cfg["reasoning_effort"], "medium")
            self.assertEqual(cfg["max_turns"], 12)
            self.assertIn("BENCH_KEY", shielded)
            self.assertIn("EXTRA_HOST_TOKEN", shielded)
            self.assertEqual(set(cfg["shell_environment_policy"]["exclude"]), {"BENCH_KEY", "EXTRA_HOST_TOKEN"})

    def test_config_overrides_and_validation(self) -> None:
        cfg, shielded = build_benchmark_config(
            model_name="anthropic/claude-opus-4-6",
            overrides={
                "pricing_per_token": '{"input": 5e-6, "cached_input": 5e-7, "output": 2.5e-5}',
                "compaction": '{"enabled": true, "threshold_tokens": 50000}',
                "stream": "true",
                "max_cost_usd": "0.25",
                "workdir": "/workspace",
            },
        )
        self.assertEqual(cfg["provider"], "anthropic")
        self.assertEqual(cfg["model"], "claude-opus-4-6")
        self.assertEqual(cfg["api_base"], "https://api.anthropic.com/v1")
        self.assertEqual(cfg["api_key_env"], "ANTHROPIC_API_KEY")
        self.assertTrue(cfg["stream"])
        self.assertEqual(cfg["max_cost_usd"], 0.25)
        self.assertEqual(cfg["workdir"], "/workspace")
        self.assertEqual(cfg["pricing_per_token"]["input"], 5e-6)
        self.assertTrue(cfg["compaction"]["enabled"])
        self.assertEqual(cfg["compaction"]["threshold_tokens"], 50000)
        self.assertEqual(cfg["compaction"]["reserve_tokens"], 16384)
        self.assertEqual(shielded, ["ANTHROPIC_API_KEY"])

        with self.assertRaisesRegex(ValueError, "Do not pass raw secrets"):
            build_benchmark_config(overrides={"api_key": "sk-never-allow"})

        for bad in (
            {"provider": "unknown-provider"},
            {"auth": "magic"},
            {"reasoning_effort": "turbo"},
            {"max_turns": "0"},
            {"pricing_per_token": "{not-json"},
            {"api_key_env": "BAD VAR;rm -rf /"},
            {"workdir": "/tmp/bad\npath"},
        ):
            with self.assertRaises(ValueError, msg=f"expected ValueError for {bad}"):
                build_benchmark_config(overrides=bad)

        with tempfile.TemporaryDirectory() as td:
            with self.assertRaises(ValueError):
                FreehandTSAgent(logs_dir=Path(td), poll_interval_s=-1)
            with self.assertRaises(ValueError):
                FreehandTSAgent(logs_dir=Path(td), session_root="/tmp/bad\nroot")

    async def test_node_version_gate(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            fake_bin = root / "bin"
            fake_bin.mkdir()

            env_missing = _make_local_env(root / "missing", override_path="/nonexistent", override_tmpdir=str(root))
            agent = FreehandTSAgent(logs_dir=root / "logs1")
            with self.assertRaisesRegex(RuntimeError, r"Node\.js >= 22\.12\.0"):
                await agent.setup(env_missing)

            old_node = fake_bin / "node"
            old_node.write_text("#!/bin/sh\nprintf '22.11.9'\nexit 2\n", encoding="utf-8")
            old_node.chmod(0o755)
            env_old = _make_local_env(
                root / "old",
                override_path=f"{fake_bin}:/usr/bin:/bin",
                override_tmpdir=str(root),
            )
            agent2 = FreehandTSAgent(logs_dir=root / "logs2")
            with self.assertRaisesRegex(RuntimeError, r"22\.11\.9.*22\.12\.0"):
                await agent2.setup(env_old)

            env_ok = _make_local_env(root / "ok", override_tmpdir=str(root))
            agent3 = FreehandTSAgent(logs_dir=root / "logs3")
            await agent3.setup(env_ok)
            self.assertTrue(agent3.root)
            self.assertTrue(Path(agent3.root).is_dir())

    async def test_non_root_unwritable_home_readonly_stage_and_quoted_session_root(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            workdir = root / "app"
            workdir.mkdir()
            unwritable_home = root / "ro-home"
            unwritable_home.mkdir()
            unwritable_home.chmod(0o555)
            isolated_tmp = root / "tmp"
            isolated_tmp.mkdir()

            try:
                with _LoopbackResponsesServer(mode="write_answer", workdir=workdir) as srv:
                    env = _make_local_env(
                        root / "e1",
                        override_home=str(unwritable_home),
                        override_tmpdir=str(isolated_tmp),
                        readonly_uploads=True,
                        workdir=str(workdir),
                    )
                    await env.start(force_build=False)
                    try:
                        agent = FreehandTSAgent(
                            logs_dir=root / "logs1",
                            model_name="loopback-fixture",
                            api_base=srv.api_base,
                            auth="none",
                            workdir=str(workdir),
                            request_max_retries=0,
                            stream_max_retries=0,
                            unbounded_connection_retries=False,
                        )
                        ctx = AgentContext()
                        await agent.setup(env)
                        self.assertTrue(agent.root.startswith(str(isolated_tmp)))
                        self.assertEqual(stat.S_IMODE(Path(agent.root).stat().st_mode), 0o700)

                        await agent.run("Write the answer.", env, ctx)
                        self.assertEqual((workdir / "answer.txt").read_text(encoding="utf-8"), "freehand\n")
                        self.assertIsNone(ctx.cost_usd)
                        self.assertFalse(ctx.metadata["cost_known"])
                        self.assertEqual(ctx.n_input_tokens, 240)
                        self.assertEqual(ctx.n_cache_tokens, 40)
                        self.assertEqual(ctx.n_output_tokens, 30)
                    finally:
                        await env.stop(delete=True)

                workdir2 = root / "app 2"
                workdir2.mkdir()
                tricky_session_base = str(isolated_tmp / "session dir 'quoted' $safe")
                with _LoopbackResponsesServer(mode="write_answer", workdir=workdir2) as srv:
                    env2 = _make_local_env(
                        root / "e2",
                        override_tmpdir=str(isolated_tmp),
                        workdir=str(workdir2),
                    )
                    await env2.start(force_build=False)
                    try:
                        agent2 = FreehandTSAgent(
                            logs_dir=root / "logs2",
                            model_name="loopback-fixture",
                            session_root=tricky_session_base,
                            api_base=srv.api_base,
                            auth="none",
                            workdir=str(workdir2),
                            request_max_retries=0,
                            stream_max_retries=0,
                            unbounded_connection_retries=False,
                        )
                        ctx2 = AgentContext()
                        await agent2.setup(env2)
                        self.assertTrue(agent2.root.startswith(tricky_session_base + "/fht-session."))
                        await agent2.run("Write the answer.", env2, ctx2)
                        self.assertEqual((workdir2 / "answer.txt").read_text(encoding="utf-8"), "freehand\n")
                    finally:
                        await env2.stop(delete=True)
            finally:
                unwritable_home.chmod(0o755)

    async def test_real_merge_env_trial_key_mode_isolates_extra_tokens_and_preserves_task_env(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            workdir = root / "app"
            workdir.mkdir()
            task_dir = root / "task" / "write-answer"
            _write_task_dir(task_dir)

            secret_token = "secret-bench-token-9876"
            extra_host_token = "extra-host-token-should-not-leak"
            unused_openai_key = "unused-openai-key-should-not-leak"
            decoy_host_env = "decoy-host-openai-key-0000"

            probe_vars = (
                "CUSTOM_HARBOR_KEY",
                "EXTRA_HOST_TOKEN",
                "OPENAI_API_KEY",
                "NORMAL_AGENT_VAR",
                "CONTAINER_TASK_VAR",
            )
            with (
                _LoopbackResponsesServer(
                    mode="write_answer",
                    workdir=workdir,
                    probe_env_vars=probe_vars,
                ) as srv,
                patch.dict(os.environ, {"OPENAI_API_KEY": decoy_host_env}, clear=False),
            ):
                trial_cfg = TrialConfig(
                    task=TaskConfig(path=task_dir),
                    trials_dir=root / "trials",
                    agent=AgentConfig(
                        import_path="freehandts_harbor:FreehandTSAgent",
                        model_name="loopback-fixture",
                        base_url=srv.api_base,
                        model_api_key_name="CUSTOM_HARBOR_KEY",
                        env={
                            "CUSTOM_HARBOR_KEY": secret_token,
                            "EXTRA_HOST_TOKEN": extra_host_token,
                            "OPENAI_API_KEY": unused_openai_key,
                            "NORMAL_AGENT_VAR": "keep-agent-env",
                        },
                        kwargs={
                            "workdir": str(workdir),
                            "reasoning_effort": "high",
                            "max_turns": 5,
                            "pricing_per_token": {
                                "input": 1e-5,
                                "cached_input": 1e-6,
                                "output": 5e-5,
                            },
                            "request_max_retries": 0,
                            "stream_max_retries": 0,
                            "unbounded_connection_retries": False,
                        },
                    ),
                    environment=TrialEnvironmentConfig(
                        import_path="test_harbor_adapter:LocalSubprocessEnvironment",
                        env={"CONTAINER_TASK_VAR": "keep-container-env"},
                        kwargs={"workdir": str(workdir), "override_tmpdir": str(root)},
                    ),
                )

                trial = await Trial.create(trial_cfg)
                result = await trial.run()

                self.assertIsNone(result.exception_info)
                self.assertIsNotNone(result.verifier_result)
                self.assertEqual(result.verifier_result.rewards, {"reward": 1.0})
                self.assertIsNotNone(result.agent_info)
                self.assertEqual(result.agent_info.name, "freehandts")
                self.assertIsNotNone(result.agent_result)

                self.assertEqual(result.agent_result.n_input_tokens, 240)
                self.assertEqual(result.agent_result.n_cache_tokens, 40)
                self.assertEqual(result.agent_result.n_output_tokens, 30)
                self.assertAlmostEqual(result.agent_result.cost_usd or 0.0, 0.00354, places=6)
                self.assertEqual(result.agent_result.metadata["status"], "done")
                self.assertEqual(result.agent_result.metadata["exit_code"], 0)

                # Verify real BaseEnvironment._merge_env overlay during run.sh:
                # only the active key + normal non-sensitive vars reached the runtime process.
                run_calls = [
                    c
                    for c in trial.agent_environment.exec_calls
                    if not c["command"].startswith("sh -c ") and "/src/run.sh" in c["command"]
                ]
                self.assertEqual(len(run_calls), 1)
                merged_overlay = run_calls[0]["merged_overlay"]
                self.assertEqual(merged_overlay.get("CUSTOM_HARBOR_KEY"), secret_token)
                self.assertEqual(merged_overlay.get("NORMAL_AGENT_VAR"), "keep-agent-env")
                self.assertEqual(merged_overlay.get("CONTAINER_TASK_VAR"), "keep-container-env")
                self.assertNotIn("EXTRA_HOST_TOKEN", merged_overlay)
                self.assertNotIn("OPENAI_API_KEY", merged_overlay)

                # Runtime authenticated with the active key only.
                self.assertEqual(len(srv.requests), 2)
                for req in srv.requests:
                    self.assertEqual(req["authorization"], f"Bearer {secret_token}")

                # Agent bash tool saw normal task & non-sensitive agent vars, and ZERO credentials.
                probed = _parse_probe_file(workdir / "env_probe.json")
                self.assertEqual(probed["CUSTOM_HARBOR_KEY"], "MISSING")
                self.assertEqual(probed["EXTRA_HOST_TOKEN"], "MISSING")
                self.assertEqual(probed["OPENAI_API_KEY"], "MISSING")
                self.assertEqual(probed["NORMAL_AGENT_VAR"], "keep-agent-env")
                self.assertEqual(probed["CONTAINER_TASK_VAR"], "keep-container-env")

                # No secrets leaked into downloaded files or metadata.
                harness_dir = Path(result.agent_result.metadata["logs"])
                self.assertTrue((harness_dir / "config.json").is_file())
                self.assertEqual((harness_dir / "prompt.md").read_text(encoding="utf-8"), VERBATIM_PROMPT)
                self.assertTrue((harness_dir / "transcript.json").is_file())
                self.assertTrue((harness_dir / ".state" / "meta.json").is_file())
                for leaked in (secret_token, extra_host_token, unused_openai_key, decoy_host_env):
                    self.assertNotIn(leaked, json.dumps(result.agent_result.metadata))
                    for f in harness_dir.rglob("*"):
                        if f.is_file():
                            self.assertNotIn(leaked, f.read_text(encoding="utf-8", errors="ignore"))

    async def test_real_merge_env_trial_auth_none_blocks_scoped_extra_tokens_and_preserves_normal_env(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            workdir = root / "app"
            workdir.mkdir()
            task_dir = root / "task" / "write-answer"
            _write_task_dir(task_dir)

            probe_vars = (
                "OPENAI_API_KEY",
                "EXTRA_HOST_TOKEN",
                "ANTHROPIC_API_KEY",
                "NORMAL_AGENT_VAR",
                "CONTAINER_TASK_VAR",
            )
            with (
                _LoopbackResponsesServer(
                    mode="write_answer",
                    workdir=workdir,
                    probe_env_vars=probe_vars,
                ) as srv,
                patch.dict(os.environ, {"OPENAI_API_KEY": "ambient-should-not-be-sent"}, clear=False),
            ):
                trial_cfg = TrialConfig(
                    task=TaskConfig(path=task_dir),
                    trials_dir=root / "trials",
                    agent=AgentConfig(
                        import_path="freehandts_harbor:FreehandTSAgent",
                        model_name="loopback-fixture",
                        base_url=srv.api_base,
                        env={
                            "OPENAI_API_KEY": "scoped-openai-token",
                            "EXTRA_HOST_TOKEN": "scoped-extra-token",
                            "ANTHROPIC_API_KEY": "scoped-anthropic-token",
                            "NORMAL_AGENT_VAR": "allowed-agent-var",
                        },
                        kwargs={
                            "auth": "none",
                            "workdir": str(workdir),
                            "request_max_retries": 0,
                            "stream_max_retries": 0,
                            "unbounded_connection_retries": False,
                        },
                    ),
                    environment=TrialEnvironmentConfig(
                        import_path="test_harbor_adapter:LocalSubprocessEnvironment",
                        env={"CONTAINER_TASK_VAR": "allowed-container-var"},
                        kwargs={"workdir": str(workdir), "override_tmpdir": str(root)},
                    ),
                )

                trial = await Trial.create(trial_cfg)
                result = await trial.run()

                self.assertIsNone(result.exception_info)
                self.assertEqual(result.verifier_result.rewards, {"reward": 1.0})
                self.assertEqual(len(srv.requests), 2)
                for req in srv.requests:
                    self.assertIsNone(req["authorization"])

                # Real _merge_env overlay must not carry any tokens under auth=none.
                run_calls = [
                    c
                    for c in trial.agent_environment.exec_calls
                    if not c["command"].startswith("sh -c ") and "/src/run.sh" in c["command"]
                ]
                self.assertEqual(len(run_calls), 1)
                merged_overlay = run_calls[0]["merged_overlay"]
                self.assertNotIn("OPENAI_API_KEY", merged_overlay)
                self.assertNotIn("EXTRA_HOST_TOKEN", merged_overlay)
                self.assertNotIn("ANTHROPIC_API_KEY", merged_overlay)
                self.assertEqual(merged_overlay.get("NORMAL_AGENT_VAR"), "allowed-agent-var")
                self.assertEqual(merged_overlay.get("CONTAINER_TASK_VAR"), "allowed-container-var")

                # Bash tool sees normal env vars and zero tokens.
                probed = _parse_probe_file(workdir / "env_probe.json")
                self.assertEqual(probed["OPENAI_API_KEY"], "MISSING")
                self.assertEqual(probed["EXTRA_HOST_TOKEN"], "MISSING")
                self.assertEqual(probed["ANTHROPIC_API_KEY"], "MISSING")
                self.assertEqual(probed["NORMAL_AGENT_VAR"], "allowed-agent-var")
                self.assertEqual(probed["CONTAINER_TASK_VAR"], "allowed-container-var")

    async def test_pre_run_upload_install_failure_and_cancellation_clean_stage_home_and_set_terminal_state(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            isolated_tmp = root / "tmp"
            isolated_tmp.mkdir()
            ro_home = root / "ro-home"
            ro_home.mkdir()
            ro_home.chmod(0o555)
            try:
                # 1. Upload failure before runtime launch
                env_upload_err = _make_local_env(
                    root / "e_up_err",
                    override_home=str(ro_home),
                    override_tmpdir=str(isolated_tmp),
                    fail_upload_file=RuntimeError("simulated upload boom"),
                )
                agent1 = FreehandTSAgent(logs_dir=root / "logs_up_err", model_name="loopback-fixture", auth="none")
                ctx1 = AgentContext()
                await agent1.setup(env_upload_err)
                home1 = Path(agent1._home_dir)
                self.assertTrue(home1.is_dir())
                with self.assertRaisesRegex(RuntimeError, "simulated upload boom"):
                    await agent1.run("Do task.", env_upload_err, ctx1)
                self.assertFalse(home1.exists(), "Isolated HOME must be removed on upload failure")
                self.assertEqual(list(isolated_tmp.glob("fht-stage.*")), [], "Staging dir must be removed on upload failure")
                self.assertIsNotNone(ctx1.metadata)
                self.assertEqual(ctx1.metadata["status"], "error")
                self.assertIn("simulated upload boom", ctx1.metadata.get("finish_summary", ""))

                # 2. Install command failure before runtime launch
                env_inst_err = _make_local_env(
                    root / "e_inst_err",
                    override_home=str(ro_home),
                    override_tmpdir=str(isolated_tmp),
                    fail_install=True,
                )
                agent2 = FreehandTSAgent(logs_dir=root / "logs_inst_err", model_name="loopback-fixture", auth="none")
                ctx2 = AgentContext()
                await agent2.setup(env_inst_err)
                home2 = Path(agent2._home_dir)
                self.assertTrue(home2.is_dir())
                with self.assertRaisesRegex(RuntimeError, "could not install runtime"):
                    await agent2.run("Do task.", env_inst_err, ctx2)
                self.assertFalse(home2.exists(), "Isolated HOME must be removed on install failure")
                self.assertEqual(list(isolated_tmp.glob("fht-stage.*")), [], "Staging dir must be removed on install failure")
                self.assertIsNotNone(ctx2.metadata)
                self.assertEqual(ctx2.metadata["status"], "error")
                self.assertIn("could not install runtime", ctx2.metadata.get("finish_summary", ""))

                # 3. Cancellation during upload before runtime launch
                env_up_cancel = _make_local_env(
                    root / "e_up_cancel",
                    override_home=str(ro_home),
                    override_tmpdir=str(isolated_tmp),
                    fail_upload_file=asyncio.CancelledError(),
                )
                agent3 = FreehandTSAgent(logs_dir=root / "logs_up_cancel", model_name="loopback-fixture", auth="none")
                ctx3 = AgentContext()
                await agent3.setup(env_up_cancel)
                home3 = Path(agent3._home_dir)
                self.assertTrue(home3.is_dir())
                with self.assertRaises(asyncio.CancelledError):
                    await agent3.run("Do task.", env_up_cancel, ctx3)
                self.assertFalse(home3.exists(), "Isolated HOME must be removed on pre-run cancellation")
                self.assertEqual(list(isolated_tmp.glob("fht-stage.*")), [], "Staging dir must be removed on pre-run cancellation")
                self.assertIsNotNone(ctx3.metadata)
                self.assertEqual(ctx3.metadata["status"], "interrupted")
                self.assertTrue(ctx3.metadata.get("cancelled"))
            finally:
                ro_home.chmod(0o755)

    async def test_exit_137_and_143_while_meta_running_map_terminal_status_and_preserve_usage(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            workdir = root / "app"
            workdir.mkdir()

            # 1. Real SIGKILL (exit 137) after turn 1 flushes meta.json with status="running"
            with _LoopbackResponsesServer(mode="sigkill_runtime_turn1", workdir=workdir) as srv:
                env = _make_local_env(root / "e_137", override_tmpdir=str(root), workdir=str(workdir))
                await env.start(force_build=False)
                try:
                    agent = FreehandTSAgent(
                        logs_dir=root / "logs_137",
                        model_name="loopback-fixture",
                        api_base=srv.api_base,
                        auth="none",
                        workdir=str(workdir),
                        pricing_per_token={"input": 1e-5, "cached_input": 1e-6, "output": 5e-5},
                        request_max_retries=0,
                        stream_max_retries=0,
                        unbounded_connection_retries=False,
                    )
                    ctx = AgentContext()
                    await agent.setup(env)
                    with self.assertRaisesRegex(RuntimeError, r"exited with code 137"):
                        await agent.run("Trigger SIGKILL.", env, ctx)

                    self.assertEqual(ctx.n_input_tokens, 120)
                    self.assertEqual(ctx.n_cache_tokens, 20)
                    self.assertEqual(ctx.n_output_tokens, 15)
                    self.assertAlmostEqual(ctx.cost_usd or 0.0, 0.00177, places=6)
                    self.assertEqual(ctx.metadata["status"], "error")
                    self.assertEqual(ctx.metadata["exit_code"], 137)
                    self.assertTrue(ctx.metadata.get("finish_summary"))
                finally:
                    await env.stop(delete=True)

            # 2. Signal interrupt (exit 143) while meta.json still reports status="running"
            env_143 = _make_local_env(
                root / "e_143",
                override_tmpdir=str(root),
                workdir=str(workdir),
                forced_run_exit_code=143,
                forced_meta_on_run={
                    "turn": 1,
                    "t0": 1.0,
                    "status": "running",
                    "finish_summary": None,
                    "input_tokens": 300,
                    "cached_tokens": 50,
                    "output_tokens": 40,
                    "cost_usd": 0.00455,
                    "cost_known": True,
                },
            )
            await env_143.start(force_build=False)
            try:
                agent_143 = FreehandTSAgent(
                    logs_dir=root / "logs_143",
                    model_name="loopback-fixture",
                    auth="none",
                    workdir=str(workdir),
                )
                ctx_143 = AgentContext()
                await agent_143.setup(env_143)
                with self.assertRaisesRegex(RuntimeError, r"exited with code 143"):
                    await agent_143.run("Interrupted externally.", env_143, ctx_143)

                self.assertEqual(ctx_143.n_input_tokens, 300)
                self.assertEqual(ctx_143.n_cache_tokens, 50)
                self.assertEqual(ctx_143.n_output_tokens, 40)
                self.assertAlmostEqual(ctx_143.cost_usd or 0.0, 0.00455, places=6)
                self.assertEqual(ctx_143.metadata["status"], "interrupted")
                self.assertTrue(ctx_143.metadata.get("cancelled"))
                self.assertEqual(ctx_143.metadata["exit_code"], 143)
            finally:
                await env_143.stop(delete=True)

    async def test_shared_session_root_sequential_and_parallel_trials_are_isolated_with_independent_metering(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            shared_root = root / "shared-session-root"
            shared_root.mkdir()

            # Pre-populate caller files AND stale meta/transcript directly inside shared_root.
            caller_file = shared_root / "caller-keep.txt"
            caller_file.write_text("caller-owned\n", encoding="utf-8")
            (shared_root / ".state").mkdir()
            stale_meta = shared_root / ".state" / "meta.json"
            stale_meta_payload = json.dumps(
                {"status": "done", "turn": 9, "input_tokens": 9999, "output_tokens": 888, "cost_usd": 9.99, "cost_known": True}
            )
            stale_meta.write_text(stale_meta_payload, encoding="utf-8")
            stale_transcript = shared_root / "transcript.json"
            stale_transcript.write_text('{"items": []}\n', encoding="utf-8")

            # Sequential distinct tasks sharing explicit session_root
            work_a = root / "work_a"
            work_b = root / "work_b"
            work_a.mkdir()
            work_b.mkdir()
            with (
                _LoopbackResponsesServer(
                    mode="write_answer",
                    workdir=work_a,
                    answer_filename="a.txt",
                    answer_text="alpha",
                    input_tokens_per_call=100,
                    cached_tokens_per_call=10,
                    output_tokens_per_call=12,
                ) as srv_a,
                _LoopbackResponsesServer(
                    mode="write_answer",
                    workdir=work_b,
                    answer_filename="b.txt",
                    answer_text="beta",
                    input_tokens_per_call=200,
                    cached_tokens_per_call=40,
                    output_tokens_per_call=25,
                ) as srv_b,
            ):
                env_seq = _make_local_env(root / "env_seq", override_tmpdir=str(root))
                await env_seq.start(force_build=False)
                try:
                    agent_a = FreehandTSAgent(
                        logs_dir=root / "logs_a",
                        model_name="loopback-fixture",
                        session_root=str(shared_root),
                        api_base=srv_a.api_base,
                        auth="none",
                        workdir=str(work_a),
                        pricing_per_token={"input": 1e-5, "cached_input": 1e-6, "output": 5e-5},
                        request_max_retries=0,
                        stream_max_retries=0,
                        unbounded_connection_retries=False,
                    )
                    ctx_a = AgentContext()
                    await agent_a.setup(env_seq)
                    await agent_a.run("Write alpha to a.txt.", env_seq, ctx_a)

                    agent_b = FreehandTSAgent(
                        logs_dir=root / "logs_b",
                        model_name="loopback-fixture",
                        session_root=str(shared_root),
                        api_base=srv_b.api_base,
                        auth="none",
                        workdir=str(work_b),
                        pricing_per_token={"input": 1e-5, "cached_input": 1e-6, "output": 5e-5},
                        request_max_retries=0,
                        stream_max_retries=0,
                        unbounded_connection_retries=False,
                    )
                    ctx_b = AgentContext()
                    await agent_b.setup(env_seq)
                    await agent_b.run("Write beta to b.txt.", env_seq, ctx_b)

                    self.assertNotEqual(agent_a.root, agent_b.root)
                    self.assertEqual((work_a / "a.txt").read_text(encoding="utf-8"), "alpha\n")
                    self.assertEqual((work_b / "b.txt").read_text(encoding="utf-8"), "beta\n")

                    # Independent metering for each sequential trial (neither carries stale or prior totals)
                    self.assertEqual(ctx_a.n_input_tokens, 200)
                    self.assertEqual(ctx_a.n_cache_tokens, 20)
                    self.assertEqual(ctx_a.n_output_tokens, 24)
                    self.assertAlmostEqual(ctx_a.cost_usd or 0.0, 0.00302, places=6)

                    self.assertEqual(ctx_b.n_input_tokens, 400)
                    self.assertEqual(ctx_b.n_cache_tokens, 80)
                    self.assertEqual(ctx_b.n_output_tokens, 50)
                    self.assertAlmostEqual(ctx_b.cost_usd or 0.0, 0.00578, places=6)
                finally:
                    await env_seq.stop(delete=True)

            # Parallel trials sharing the same explicit session_root
            work_p1 = root / "work_p1"
            work_p2 = root / "work_p2"
            work_p1.mkdir()
            work_p2.mkdir()
            with (
                _LoopbackResponsesServer(
                    mode="write_answer",
                    workdir=work_p1,
                    answer_filename="p1.txt",
                    answer_text="parallel-one",
                    input_tokens_per_call=150,
                    cached_tokens_per_call=30,
                    output_tokens_per_call=10,
                ) as srv_p1,
                _LoopbackResponsesServer(
                    mode="write_answer",
                    workdir=work_p2,
                    answer_filename="p2.txt",
                    answer_text="parallel-two",
                    input_tokens_per_call=250,
                    cached_tokens_per_call=50,
                    output_tokens_per_call=20,
                ) as srv_p2,
            ):
                env_p1 = _make_local_env(root / "env_p1", override_tmpdir=str(root), workdir=str(work_p1))
                env_p2 = _make_local_env(root / "env_p2", override_tmpdir=str(root), workdir=str(work_p2))
                await env_p1.start(force_build=False)
                await env_p2.start(force_build=False)
                try:
                    agent_p1 = FreehandTSAgent(
                        logs_dir=root / "logs_p1",
                        model_name="loopback-fixture",
                        session_root=str(shared_root),
                        api_base=srv_p1.api_base,
                        auth="none",
                        workdir=str(work_p1),
                        pricing_per_token={"input": 1e-5, "cached_input": 1e-6, "output": 5e-5},
                        request_max_retries=0,
                        stream_max_retries=0,
                        unbounded_connection_retries=False,
                    )
                    agent_p2 = FreehandTSAgent(
                        logs_dir=root / "logs_p2",
                        model_name="loopback-fixture",
                        session_root=str(shared_root),
                        api_base=srv_p2.api_base,
                        auth="none",
                        workdir=str(work_p2),
                        pricing_per_token={"input": 1e-5, "cached_input": 1e-6, "output": 5e-5},
                        request_max_retries=0,
                        stream_max_retries=0,
                        unbounded_connection_retries=False,
                    )
                    ctx_p1 = AgentContext()
                    ctx_p2 = AgentContext()

                    async def _run_one(agent: FreehandTSAgent, env: LocalSubprocessEnvironment, ctx: AgentContext, text: str) -> None:
                        await agent.setup(env)
                        await agent.run(text, env, ctx)

                    await asyncio.gather(
                        _run_one(agent_p1, env_p1, ctx_p1, "Write parallel-one."),
                        _run_one(agent_p2, env_p2, ctx_p2, "Write parallel-two."),
                    )

                    self.assertNotEqual(agent_p1.root, agent_p2.root)
                    self.assertEqual((work_p1 / "p1.txt").read_text(encoding="utf-8"), "parallel-one\n")
                    self.assertEqual((work_p2 / "p2.txt").read_text(encoding="utf-8"), "parallel-two\n")
                    self.assertEqual(ctx_p1.n_input_tokens, 300)
                    self.assertEqual(ctx_p1.n_cache_tokens, 60)
                    self.assertEqual(ctx_p1.n_output_tokens, 20)
                    self.assertEqual(ctx_p2.n_input_tokens, 500)
                    self.assertEqual(ctx_p2.n_cache_tokens, 100)
                    self.assertEqual(ctx_p2.n_output_tokens, 40)
                finally:
                    await env_p1.stop(delete=True)
                    await env_p2.stop(delete=True)

            # Pre-existing caller files in shared_root must remain completely untouched.
            self.assertEqual(caller_file.read_text(encoding="utf-8"), "caller-owned\n")
            self.assertEqual(stale_meta.read_text(encoding="utf-8"), stale_meta_payload)
            self.assertEqual(stale_transcript.read_text(encoding="utf-8"), '{"items": []}\n')

    async def test_error_preserves_partial_accounting_metadata_and_logs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            workdir = root / "app"
            workdir.mkdir()
            with _LoopbackResponsesServer(mode="error_after_turn1", workdir=workdir) as srv:
                env = _make_local_env(root / "env", override_tmpdir=str(root), workdir=str(workdir))
                await env.start(force_build=False)
                try:
                    agent = FreehandTSAgent(
                        logs_dir=root / "logs",
                        model_name="loopback-fixture",
                        api_base=srv.api_base,
                        auth="none",
                        workdir=str(workdir),
                        pricing_per_token={"input": 1e-5, "cached_input": 1e-6, "output": 5e-5},
                        request_max_retries=0,
                        stream_max_retries=0,
                        unbounded_connection_retries=False,
                    )
                    ctx = AgentContext()
                    await agent.setup(env)
                    with self.assertRaisesRegex(RuntimeError, r"exited with code 1"):
                        await agent.run("Write the answer.", env, ctx)

                    self.assertEqual(ctx.n_input_tokens, 120)
                    self.assertEqual(ctx.n_cache_tokens, 20)
                    self.assertEqual(ctx.n_output_tokens, 15)
                    self.assertAlmostEqual(ctx.cost_usd or 0.0, 0.00177, places=6)
                    self.assertEqual(ctx.metadata["status"], "error")
                    self.assertEqual(ctx.metadata["exit_code"], 1)
                    self.assertTrue((root / "logs" / "harness" / ".state" / "meta.json").is_file())
                    self.assertTrue((root / "logs" / "harness" / "log" / "harness.log").is_file())

                    empty_ctx = AgentContext()
                    agent.populate_context_post_run(empty_ctx)
                    self.assertEqual(empty_ctx.n_input_tokens, 120)
                    self.assertAlmostEqual(empty_ctx.cost_usd or 0.0, 0.00177, places=6)
                finally:
                    await env.stop(delete=True)

    async def test_cancellation_terminates_runtime_and_saves_logs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            workdir = root / "app"
            workdir.mkdir()
            with _LoopbackResponsesServer(mode="slow_for_cancel", workdir=workdir) as srv:
                env = _make_local_env(root / "env", override_tmpdir=str(root), workdir=str(workdir))
                await env.start(force_build=False)
                try:
                    agent = FreehandTSAgent(
                        logs_dir=root / "logs",
                        model_name="loopback-fixture",
                        api_base=srv.api_base,
                        auth="none",
                        workdir=str(workdir),
                        poll_interval_s=0.2,
                        request_max_retries=0,
                        stream_max_retries=0,
                        unbounded_connection_retries=False,
                    )
                    ctx = AgentContext()
                    await agent.setup(env)
                    task = asyncio.create_task(agent.run("Run slow command.", env, ctx))

                    for _ in range(100):
                        if srv.first_request_event.is_set() and (Path(agent.root) / ".state" / "run.pid").is_file():
                            break
                        await asyncio.sleep(0.05)
                    self.assertTrue(srv.first_request_event.is_set())
                    pid = int((Path(agent.root) / ".state" / "run.pid").read_text(encoding="utf-8").strip())

                    await asyncio.sleep(0.3)
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await asyncio.wait_for(task, timeout=10.0)

                    with self.assertRaises(ProcessLookupError):
                        os.kill(pid, 0)

                    self.assertIsNotNone(ctx.metadata)
                    self.assertTrue(ctx.metadata.get("cancelled"))
                    self.assertEqual(ctx.metadata.get("status"), "interrupted")
                    self.assertEqual(ctx.n_input_tokens, 120)
                    self.assertEqual(ctx.n_output_tokens, 15)
                    self.assertTrue((root / "logs" / "harness" / ".state" / "meta.json").is_file())
                finally:
                    await env.stop(delete=True)

    def test_wheel_and_sdist_package_runtime_bundle(self) -> None:
        if str(HARBOR_PKG_ROOT) not in sys.path:
            sys.path.insert(0, str(HARBOR_PKG_ROOT))
        import _build_backend  # type: ignore[import-not-found]

        repo_bundle = resolve_runtime_bundle()
        expected_sha = hashlib.sha256(repo_bundle.read_bytes()).hexdigest()

        with tempfile.TemporaryDirectory() as td:
            out = Path(td)
            wheel_name = _build_backend.build_wheel(str(out))
            sdist_name = _build_backend.build_sdist(str(out))
            wheel_path = out / wheel_name
            sdist_path = out / sdist_name
            self.assertTrue(wheel_path.is_file())
            self.assertTrue(sdist_path.is_file())

            with zipfile.ZipFile(wheel_path) as zf:
                names = set(zf.namelist())
                self.assertIn("freehandts_harbor/_runtime/freehandts-runtime.mjs", names)
                self.assertIn("freehandts_harbor/_runtime/metadata.json", names)
                self.assertIn("freehandts_harbor/prompt.md", names)
                self.assertIn("freehandts_harbor/default_config.json", names)
                bundled_sha = hashlib.sha256(
                    zf.read("freehandts_harbor/_runtime/freehandts-runtime.mjs")
                ).hexdigest()
                self.assertEqual(bundled_sha, expected_sha)

            with tarfile.open(sdist_path, "r:gz") as tf:
                members = set(tf.getnames())
                self.assertTrue(any(m.endswith("/src/freehandts_harbor/_runtime/freehandts-runtime.mjs") for m in members))

            site = out / "isolated-site"
            with zipfile.ZipFile(wheel_path) as zf:
                zf.extractall(site)

            probe = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    (
                        "import freehandts_harbor as fh; "
                        "p = fh.resolve_runtime_bundle(); "
                        "print(p); "
                        "assert '_runtime' in p.parts"
                    ),
                ],
                cwd=str(out),
                env={**os.environ, "PYTHONPATH": str(site)},
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("freehandts-runtime.mjs", probe.stdout)


if __name__ == "__main__":
    unittest.main()
