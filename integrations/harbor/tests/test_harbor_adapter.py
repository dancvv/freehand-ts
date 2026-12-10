"""Offline unit, packaging, and end-to-end Harbor Trial tests for FreeHandTSAgent."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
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
        probe_env_var: str = "OPENAI_API_KEY",
    ) -> None:
        self.mode = mode
        self.workdir = workdir
        self.expected_model = expected_model
        self.probe_env_var = probe_env_var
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
                    cmd = "sleep 30"
                    output = {
                        "type": "function_call",
                        "id": "item_slow",
                        "call_id": "call_slow",
                        "name": "bash",
                        "arguments": json.dumps(
                            {"command": cmd, "timeout_s": 60, "description": "Sleep while awaiting cancel"}
                        ),
                    }
                elif has_tool_result:
                    output = {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "Done."}],
                    }
                else:
                    target = str((outer.workdir / "answer.txt") if outer.workdir else Path("answer.txt"))
                    probe = str((outer.workdir / "env_probe.txt") if outer.workdir else Path("env_probe.txt"))
                    var = outer.probe_env_var
                    cmd = (
                        f"printf 'freehand\\n' > '{target}' && "
                        f"printf '%s\\n' \"${{{var}:-MISSING}}\" > '{probe}'"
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
                                "description": "Write answer and check shell env",
                            }
                        ),
                    }

                payload = {
                    "id": f"fixture-{len(outer.requests)}",
                    "status": "completed",
                    "model": body["model"],
                    "output": [output],
                    "usage": {
                        "input_tokens": 120,
                        "input_tokens_details": {"cached_tokens": 20},
                        "output_tokens": 15,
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


class LocalSubprocessEnvironment(BaseEnvironment):
    """Offline local Harbor BaseEnvironment backed by real POSIX subprocesses.

    Supports simulating non-root container constraints (unwritable HOME,
    read-only uploaded stage files, custom PATH) for deterministic testing
    without a Docker daemon.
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
        merged_env = {
            "PATH": self._override_path if self._override_path is not None else os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": self._override_home if self._override_home is not None else os.environ.get("HOME", "/tmp"),
            "TMPDIR": self._override_tmpdir if self._override_tmpdir is not None else os.environ.get("TMPDIR", "/tmp"),
            "HARBOR_VERIFIER_DIR": str(self.trial_paths.verifier_dir),
            "HARBOR_WORKDIR": self._workdir or str(self.trial_paths.trial_dir),
        }
        scoped = getattr(self, "_scoped_exec_env", None)
        if isinstance(scoped, dict):
            merged_env.update(scoped)
        if env:
            merged_env.update(env)

        mapped_command = self._map_command(command)
        mapped_cwd = self._map_path(cwd) if cwd else (self._workdir or str(self.trial_paths.trial_dir))
        self.exec_calls.append({"command": mapped_command, "cwd": mapped_cwd, "env": dict(env or {})})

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
            # Keep the subprocess alive briefly like a detached container exec
            # so we test the adapter's explicit SIGTERM cleanup, while reaping
            # it automatically once it exits.
            self._detached_procs.append(proc)
            asyncio.create_task(proc.wait())
            raise

        return ExecResult(
            stdout=stdout_b.decode("utf-8", errors="replace"),
            stderr=stderr_b.decode("utf-8", errors="replace"),
            return_code=int(proc.returncode or 0),
        )

    async def upload_file(self, source_path: Path | str, target_path: str) -> None:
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
    return LocalSubprocessEnvironment(
        environment_dir=env_dir,
        environment_name="local-test",
        session_id="test-session",
        trial_paths=TrialPaths(trial_dir=trial_dir),
        task_env_config=TaskEnvConfig(),
        **kwargs,
    )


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
                kwargs={"reasoning_effort": "medium", "max_turns": "12"},
            )
            agent = AgentFactory.create_agent_from_config(agent_cfg, logs_dir=Path(td))
            self.assertIsInstance(agent, FreehandTSAgent)
            self.assertEqual(agent.name(), "freehandts")
            self.assertTrue(agent.version())
            self.assertTrue(agent.capabilities.base_url)
            self.assertTrue(agent.capabilities.reasoning_effort)

            cfg, shielded = agent._build_config()
            self.assertEqual(cfg["model"], "gpt-6-astra")
            self.assertEqual(cfg["provider"], "openai-responses")
            self.assertEqual(cfg["api_base"], "http://127.0.0.1:9999/v1")
            self.assertEqual(cfg["api_key_env"], "BENCH_KEY")
            self.assertEqual(cfg["reasoning_effort"], "medium")
            self.assertEqual(cfg["max_turns"], 12)
            self.assertEqual(shielded, ["BENCH_KEY"])
            self.assertEqual(cfg["shell_environment_policy"]["exclude"], ["BENCH_KEY"])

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

        # Raw secrets in kwargs must be rejected.
        with self.assertRaisesRegex(ValueError, "Do not pass raw secrets"):
            build_benchmark_config(overrides={"api_key": "sk-never-allow"})

        # Invalid enum / numeric / env var values must fail fast.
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

            # 1. Missing node binary in PATH
            env_missing = _make_local_env(root / "missing", override_path="/nonexistent", override_tmpdir=str(root))
            agent = FreehandTSAgent(logs_dir=root / "logs1")
            with self.assertRaisesRegex(RuntimeError, r"Node\.js >= 22\.12\.0"):
                await agent.setup(env_missing)

            # 2. Old node binary (22.11.9)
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

            # 3. Real system node >= 22.12 passes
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
                # Auto-provisioned unique directory under TMPDIR when HOME is unwritable,
                # with simulated read-only docker cp uploads.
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
                        self.assertIsNone(ctx.cost_usd)  # unknown model pricing -> None
                        self.assertFalse(ctx.metadata["cost_known"])
                        self.assertEqual(ctx.n_input_tokens, 240)
                        self.assertEqual(ctx.n_cache_tokens, 40)
                        self.assertEqual(ctx.n_output_tokens, 30)
                    finally:
                        await env.stop(delete=True)

                # Explicit session_root with spaces and quotes must work safely.
                workdir2 = root / "app 2"
                workdir2.mkdir()
                tricky_session = str(isolated_tmp / "session dir 'quoted' $safe")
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
                            session_root=tricky_session,
                            api_base=srv.api_base,
                            auth="none",
                            workdir=str(workdir2),
                            request_max_retries=0,
                            stream_max_retries=0,
                            unbounded_connection_retries=False,
                        )
                        ctx2 = AgentContext()
                        await agent2.setup(env2)
                        self.assertEqual(agent2.root, tricky_session)
                        await agent2.run("Write the answer.", env2, ctx2)
                        self.assertEqual((workdir2 / "answer.txt").read_text(encoding="utf-8"), "freehand\n")
                    finally:
                        await env2.stop(delete=True)
            finally:
                unwritable_home.chmod(0o755)

    async def test_end_to_end_harbor_trial_loopback_and_credential_separation(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            workdir = root / "app"
            workdir.mkdir()
            task_dir = root / "task" / "write-answer"
            (task_dir / "tests").mkdir(parents=True)
            (task_dir / "task.toml").write_text(
                'schema_version = "1.4"\n'
                "[agent]\ntimeout_sec = 60\n"
                "[verifier]\ntimeout_sec = 30\n",
                encoding="utf-8",
            )
            (task_dir / "instruction.md").write_text(
                "Write the single line `freehand` followed by a newline into answer.txt.\n",
                encoding="utf-8",
            )
            test_sh = task_dir / "tests" / "test.sh"
            test_sh.write_text(
                "#!/bin/sh\n"
                'mkdir -p "$HARBOR_VERIFIER_DIR"\n'
                'if printf "freehand\\n" | cmp -s - "$HARBOR_WORKDIR/answer.txt"; then\n'
                '    echo 1 > "$HARBOR_VERIFIER_DIR/reward.txt"\n'
                "else\n"
                '    echo 0 > "$HARBOR_VERIFIER_DIR/reward.txt"\n'
                "fi\n",
                encoding="utf-8",
            )
            test_sh.chmod(0o755)

            secret_token = "secret-bench-token-9876"
            decoy_token = "decoy-host-openai-key-0000"

            with (
                _LoopbackResponsesServer(
                    mode="write_answer",
                    workdir=workdir,
                    probe_env_var="CUSTOM_HARBOR_KEY",
                ) as srv,
                patch.dict(os.environ, {"OPENAI_API_KEY": decoy_token}, clear=False),
            ):
                trial_cfg = TrialConfig(
                    task=TaskConfig(path=task_dir),
                    trials_dir=root / "trials",
                    agent=AgentConfig(
                        import_path="freehandts_harbor:FreehandTSAgent",
                        model_name="loopback-fixture",
                        base_url=srv.api_base,
                        model_api_key_name="CUSTOM_HARBOR_KEY",
                        env={"CUSTOM_HARBOR_KEY": secret_token},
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

                # Token and cost accounting: 2 calls * (100 uncached*1e-5 + 20 cached*1e-6 + 15 out*5e-5)
                # = 2 * (0.001 + 0.00002 + 0.00075) = 0.00354
                self.assertEqual(result.agent_result.n_input_tokens, 240)
                self.assertEqual(result.agent_result.n_cache_tokens, 40)
                self.assertEqual(result.agent_result.n_output_tokens, 30)
                self.assertAlmostEqual(result.agent_result.cost_usd or 0.0, 0.00354, places=6)
                self.assertEqual(result.agent_result.metadata["status"], "done")
                self.assertEqual(result.agent_result.metadata["exit_code"], 0)
                self.assertEqual(result.agent_result.metadata["harness"], "freehandts")

                # Credential separation:
                # 1. Runtime sent the configured secret to the model endpoint (not the decoy).
                self.assertEqual(len(srv.requests), 2)
                for req in srv.requests:
                    self.assertEqual(req["authorization"], f"Bearer {secret_token}")
                # 2. The agent's bash tool could NOT read CUSTOM_HARBOR_KEY.
                self.assertEqual((workdir / "env_probe.txt").read_text(encoding="utf-8").strip(), "MISSING")
                # 3. Secret never leaked into downloaded config, logs, or metadata.
                harness_dir = Path(result.agent_result.metadata["logs"])
                self.assertTrue((harness_dir / "config.json").is_file())
                self.assertEqual((harness_dir / "prompt.md").read_text(encoding="utf-8"), VERBATIM_PROMPT)
                self.assertTrue((harness_dir / "transcript.json").is_file())
                self.assertTrue((harness_dir / ".state" / "meta.json").is_file())
                self.assertTrue((harness_dir / "log" / "harness.log").is_file())
                self.assertNotIn(secret_token, json.dumps(result.agent_result.metadata))
                for f in harness_dir.rglob("*"):
                    if f.is_file():
                        self.assertNotIn(secret_token, f.read_text(encoding="utf-8", errors="ignore"))

    async def test_auth_none_does_not_forward_ambient_host_key(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            workdir = root / "app"
            workdir.mkdir()
            with (
                _LoopbackResponsesServer(mode="write_answer", workdir=workdir) as srv,
                patch.dict(os.environ, {"OPENAI_API_KEY": "ambient-should-not-be-sent"}, clear=False),
            ):
                env = _make_local_env(root / "env", override_tmpdir=str(root), workdir=str(workdir))
                await env.start(force_build=False)
                try:
                    agent = FreehandTSAgent(
                        logs_dir=root / "logs",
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
                    await agent.run("Write the answer.", env, ctx)
                    self.assertEqual(len(srv.requests), 2)
                    for req in srv.requests:
                        self.assertIsNone(req["authorization"])
                finally:
                    await env.stop(delete=True)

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

                    # Turn 1 usage must be preserved despite Turn 2 error.
                    self.assertEqual(ctx.n_input_tokens, 120)
                    self.assertEqual(ctx.n_cache_tokens, 20)
                    self.assertEqual(ctx.n_output_tokens, 15)
                    self.assertAlmostEqual(ctx.cost_usd or 0.0, 0.00177, places=6)
                    self.assertEqual(ctx.metadata["status"], "error")
                    self.assertEqual(ctx.metadata["exit_code"], 1)
                    self.assertTrue((root / "logs" / "harness" / ".state" / "meta.json").is_file())
                    self.assertTrue((root / "logs" / "harness" / "log" / "harness.log").is_file())

                    # populate_context_post_run can backfill an empty AgentContext from downloaded logs.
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

                    # Wait until the runtime has received turn 1 and started executing.
                    for _ in range(100):
                        if srv.first_request_event.is_set() and (Path(agent.root) / ".state" / "run.pid").is_file():
                            break
                        await asyncio.sleep(0.05)
                    self.assertTrue(srv.first_request_event.is_set())
                    pid = int((Path(agent.root) / ".state" / "run.pid").read_text(encoding="utf-8").strip())

                    # Give the runtime a moment to record turn 1 usage and launch bash.
                    await asyncio.sleep(0.3)
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await asyncio.wait_for(task, timeout=10.0)

                    # Confirm the runtime PID is no longer alive.
                    with self.assertRaises(ProcessLookupError):
                        os.kill(pid, 0)

                    self.assertIsNotNone(ctx.metadata)
                    self.assertTrue(ctx.metadata.get("cancelled"))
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

            # Unpack the wheel into an isolated directory outside the repo and verify
            # `resolve_runtime_bundle()` finds the packaged bundle cleanly.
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
