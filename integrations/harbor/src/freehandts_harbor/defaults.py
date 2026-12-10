"""Configuration defaults, validation, and runtime bundle resolution for FreeHandTS Harbor."""

from __future__ import annotations

import copy
import importlib.metadata
import json
import logging
import os
import re
from pathlib import Path
from typing import Any

PACKAGE_DIR = Path(__file__).resolve().parent
PROMPT_FILE = PACKAGE_DIR / "prompt.md"
DEFAULT_CONFIG_FILE = PACKAGE_DIR / "default_config.json"
VERBATIM_PROMPT: str = PROMPT_FILE.read_text(encoding="utf-8")
DEFAULT_CONFIG: dict[str, Any] = json.loads(DEFAULT_CONFIG_FILE.read_text(encoding="utf-8"))

ENV_VAR_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
SENSITIVE_ENV_KEY_RE = re.compile(
    r"(KEY|SECRET|TOKEN(?!S)|PASSWORD|CREDENTIAL|AUTH)", re.IGNORECASE
)
HARNESS_INTERNAL_ENV_KEYS = frozenset({"FREEHANDTS_SESSION", "FREEHANDTS_HOME"})


def is_sensitive_env_key(key: str) -> bool:
    """Return True for env var names that typically carry credentials or tokens."""
    return bool(SENSITIVE_ENV_KEY_RE.search(key))

VALID_PROVIDERS = frozenset({"openai-responses", "anthropic", "gemini", "openai-chat"})
VALID_AUTH_MODES = frozenset({"auto", "chatgpt", "google", "api_key", "none"})
VALID_REASONING_EFFORTS = frozenset({"none", "off", "low", "medium", "high", "xhigh", "max"})
VALID_REASONING_SUMMARIES = frozenset({"auto", "concise", "detailed"})
VALID_CACHE_CONTROL_MODES = frozenset({"auto", "blocks"})

PROVIDER_DEFAULTS: dict[str, tuple[str, str]] = {
    "openai-responses": ("https://api.openai.com/v1", "OPENAI_API_KEY"),
    "openai-chat": ("https://api.openai.com/v1", "OPENAI_API_KEY"),
    "anthropic": ("https://api.anthropic.com/v1", "ANTHROPIC_API_KEY"),
    "gemini": ("https://generativelanguage.googleapis.com/v1beta", "GEMINI_API_KEY"),
}

HARBOR_API_FORMAT_TO_PROVIDER: dict[str, str] = {
    "openai_responses": "openai-responses",
    "openai_chat_completions": "openai-chat",
    "anthropic_messages": "anthropic",
    "google_generate_content": "gemini",
}

MODEL_PREFIX_TO_PROVIDER: dict[str, str] = {
    "openai": "openai-responses",
    "anthropic": "anthropic",
    "gemini": "gemini",
    "google": "gemini",
}

_BOOL_TRUE = frozenset({"1", "true", "yes", "on"})
_BOOL_FALSE = frozenset({"0", "false", "no", "off"})
_NULL_WORDS = frozenset({"null", "none"})

# Field kinds for strict coercion and validation of AgentConfig overrides.
_FIELD_SCHEMAS: dict[str, str] = {
    "model": "nonempty_str",
    "api_base": "str",
    "provider": "provider",
    "api_key_env": "nullable_env_name",
    "auth": "auth",
    "stream": "bool",
    "prompt_cache_key": "bool",
    "cache_control_mode": "cache_control_mode",
    "reasoning_effort": "reasoning_effort",
    "reasoning_summary": "nullable_reasoning_summary",
    "service_tier": "nullable_service_tier",
    "progress_updates": "bool",
    "mid_turn_steering": "auto_or_bool",
    "max_output_tokens": "nullable_pos_int",
    "parallel_tool_calls": "bool",
    "keep_reasoning_items": "bool",
    "compaction": "json_object",
    "workdir": "path_str",
    "bash_timeout_s": "pos_int",
    "tool_output_max_chars": "pos_int",
    "image_max_bytes": "pos_int",
    "status_line": "bool",
    "max_turns": "nullable_pos_int",
    "max_session_turns": "nullable_pos_int",
    "max_cost_usd": "nullable_nonneg_float",
    "max_session_cost_usd": "nullable_nonneg_float",
    "pricing_per_token": "nullable_json_object",
    "context_window": "nullable_pos_int",
    "shell_environment_policy": "nullable_json_object",
    "send_reasoning": "auto_or_bool",
    "request_extra": "nullable_json_object",
    "accounts": "nullable_json_object",
    "retry_budget_s": "nullable_nonneg_float",
    "request_max_retries": "nonneg_int",
    "stream_max_retries": "nonneg_int",
    "unbounded_connection_retries": "bool",
    "stream_idle_timeout_ms": "pos_int",
    "include_tool_description": "bool",
}


def get_version() -> str:
    """Return the FreeHandTS Harbor package version."""
    runtime_meta = PACKAGE_DIR / "_runtime" / "metadata.json"
    if runtime_meta.is_file():
        try:
            data = json.loads(runtime_meta.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("version"), str) and data["version"]:
                return data["version"]
        except (OSError, ValueError):
            pass

    try:
        return importlib.metadata.version("freehandts-harbor")
    except importlib.metadata.PackageNotFoundError:
        pass

    if len(PACKAGE_DIR.parents) >= 4:
        repo_pkg = PACKAGE_DIR.parents[3] / "package.json"
        if repo_pkg.is_file():
            try:
                data = json.loads(repo_pkg.read_text(encoding="utf-8"))
                if isinstance(data, dict) and isinstance(data.get("version"), str) and data["version"]:
                    return data["version"]
            except (OSError, ValueError):
                pass

    return "0.1.7"


def resolve_runtime_bundle(explicit: str | Path | None = None) -> Path:
    """Locate the built single-file ``freehandts-runtime.mjs`` bundle.

    Search order:
    1. Explicit ``runtime_bundle`` argument.
    2. ``FREEHANDTS_HARBOR_RUNTIME`` environment variable.
    3. Packaged ``freehandts_harbor/_runtime/freehandts-runtime.mjs`` (wheel/sdist).
    4. Source checkout ``<repo>/dist/freehandts-runtime.mjs``.
    """
    if explicit is not None:
        candidate = Path(explicit).expanduser().resolve()
        if candidate.is_file():
            return candidate
        raise FileNotFoundError(f"Configured runtime_bundle does not exist: {candidate}")

    env_override = os.environ.get("FREEHANDTS_HARBOR_RUNTIME", "").strip()
    if env_override:
        candidate = Path(env_override).expanduser().resolve()
        if candidate.is_file():
            return candidate
        raise FileNotFoundError(
            f"FREEHANDTS_HARBOR_RUNTIME points to a missing file: {candidate}"
        )

    packaged = PACKAGE_DIR / "_runtime" / "freehandts-runtime.mjs"
    if packaged.is_file():
        return packaged

    if len(PACKAGE_DIR.parents) >= 4:
        repo_bundle = PACKAGE_DIR.parents[3] / "dist" / "freehandts-runtime.mjs"
        if repo_bundle.is_file():
            return repo_bundle

    raise FileNotFoundError(
        "Could not find built FreeHandTS runtime bundle `dist/freehandts-runtime.mjs`. "
        "Run `npm run build` from the FreeHandTS repository root, reinstall the packaged "
        "`freehandts-harbor` wheel, or set `runtime_bundle` / `FREEHANDTS_HARBOR_RUNTIME`."
    )


def validate_safe_path_str(value: str, field_name: str) -> str:
    """Reject empty paths and control characters that are unsafe in POSIX paths."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field_name} must be a non-empty path string")
    if "\x00" in value or "\n" in value or "\r" in value:
        raise ValueError(f"{field_name} must not contain NUL or newline characters")
    return value


def _parse_bool(raw: Any, key: str) -> bool:
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, str):
        low = raw.strip().lower()
        if low in _BOOL_TRUE:
            return True
        if low in _BOOL_FALSE:
            return False
    raise ValueError(f"{key} must be a boolean (true/false), got {raw!r}")


def _parse_int(raw: Any, key: str, *, minimum: int, nullable: bool = False) -> int | None:
    if raw is None:
        if nullable:
            return None
        raise ValueError(f"{key} must be an integer >= {minimum}")
    if isinstance(raw, bool):
        raise ValueError(f"{key} must be an integer >= {minimum}, not boolean")
    if isinstance(raw, int):
        val = raw
    elif isinstance(raw, str):
        s = raw.strip()
        if nullable and s.lower() in _NULL_WORDS:
            return None
        try:
            val = int(s)
        except ValueError as exc:
            raise ValueError(f"{key} must be an integer >= {minimum}, got {raw!r}") from exc
    else:
        raise ValueError(f"{key} must be an integer >= {minimum}, got {raw!r}")
    if val < minimum:
        raise ValueError(f"{key} must be >= {minimum}, got {val}")
    return val


def _parse_float(raw: Any, key: str, *, minimum: float, nullable: bool = False) -> float | None:
    if raw is None:
        if nullable:
            return None
        raise ValueError(f"{key} must be a number >= {minimum}")
    if isinstance(raw, bool):
        raise ValueError(f"{key} must be a number >= {minimum}, not boolean")
    if isinstance(raw, (int, float)):
        val = float(raw)
    elif isinstance(raw, str):
        s = raw.strip()
        if nullable and s.lower() in _NULL_WORDS:
            return None
        try:
            val = float(s)
        except ValueError as exc:
            raise ValueError(f"{key} must be a number >= {minimum}, got {raw!r}") from exc
    else:
        raise ValueError(f"{key} must be a number >= {minimum}, got {raw!r}")
    if val != val or val < minimum:  # NaN or below minimum
        raise ValueError(f"{key} must be a finite number >= {minimum}, got {raw!r}")
    return val


def _parse_json_object(raw: Any, key: str, *, nullable: bool = False) -> dict[str, Any] | None:
    if raw is None:
        if nullable:
            return None
        raise ValueError(f"{key} must be a JSON object")
    if isinstance(raw, dict):
        return copy.deepcopy(raw)
    if isinstance(raw, str):
        s = raw.strip()
        if nullable and s.lower() in _NULL_WORDS:
            return None
        try:
            parsed = json.loads(s)
        except ValueError as exc:
            raise ValueError(f"{key} must be valid JSON object text: {exc}") from exc
        if isinstance(parsed, dict):
            return parsed
    raise ValueError(f"{key} must be a JSON object, got {raw!r}")


def coerce_config_value(key: str, raw: Any) -> Any:
    """Coerce and validate a single AgentConfig override value."""
    kind = _FIELD_SCHEMAS[key]
    if kind == "bool":
        return _parse_bool(raw, key)
    if kind == "auto_or_bool":
        if isinstance(raw, str) and raw.strip().lower() == "auto":
            return "auto"
        return _parse_bool(raw, key)
    if kind == "pos_int":
        return _parse_int(raw, key, minimum=1, nullable=False)
    if kind == "nonneg_int":
        return _parse_int(raw, key, minimum=0, nullable=False)
    if kind == "nullable_pos_int":
        return _parse_int(raw, key, minimum=1, nullable=True)
    if kind == "nullable_nonneg_float":
        return _parse_float(raw, key, minimum=0.0, nullable=True)
    if kind == "json_object":
        return _parse_json_object(raw, key, nullable=False)
    if kind == "nullable_json_object":
        return _parse_json_object(raw, key, nullable=True)
    if kind == "nonempty_str":
        if not isinstance(raw, str) or not raw.strip():
            raise ValueError(f"{key} must be a non-empty string")
        return raw.strip()
    if kind == "str":
        if not isinstance(raw, str):
            raise ValueError(f"{key} must be a string")
        return raw
    if kind == "path_str":
        if not isinstance(raw, str):
            raise ValueError(f"{key} must be a path string")
        return validate_safe_path_str(raw, key)
    if kind == "provider":
        val = str(raw).strip()
        if val not in VALID_PROVIDERS:
            raise ValueError(f"Unsupported provider {raw!r}; expected one of {sorted(VALID_PROVIDERS)}")
        return val
    if kind == "auth":
        val = str(raw).strip()
        if val not in VALID_AUTH_MODES:
            raise ValueError(f"Unsupported auth mode {raw!r}; expected one of {sorted(VALID_AUTH_MODES)}")
        return val
    if kind == "cache_control_mode":
        val = str(raw).strip()
        if val not in VALID_CACHE_CONTROL_MODES:
            raise ValueError(
                f"Unsupported cache_control_mode {raw!r}; expected one of {sorted(VALID_CACHE_CONTROL_MODES)}"
            )
        return val
    if kind == "reasoning_effort":
        val = str(raw).strip()
        if val not in VALID_REASONING_EFFORTS:
            raise ValueError(
                f"Unsupported reasoning_effort {raw!r}; expected one of {sorted(VALID_REASONING_EFFORTS)}"
            )
        return val
    if kind == "nullable_reasoning_summary":
        if raw is None:
            return None
        val = str(raw).strip()
        if val.lower() in _NULL_WORDS:
            return None
        if val not in VALID_REASONING_SUMMARIES:
            raise ValueError(
                f"Unsupported reasoning_summary {raw!r}; expected null or one of {sorted(VALID_REASONING_SUMMARIES)}"
            )
        return val
    if kind == "nullable_service_tier":
        if raw is None:
            return None
        val = str(raw).strip()
        if val.lower() in _NULL_WORDS:
            return None
        if not val or len(val) > 100 or any(ch.isspace() for ch in val):
            raise ValueError("service_tier must be null or a non-empty name without whitespace")
        return val
    if kind == "nullable_env_name":
        if raw is None:
            return None
        val = str(raw).strip()
        if not val or val.lower() in _NULL_WORDS:
            return None
        if not ENV_VAR_RE.match(val):
            raise ValueError(f"api_key_env must be a valid environment variable name, got {raw!r}")
        return val
    raise ValueError(f"Unknown schema kind {kind!r} for {key}")


def build_benchmark_config(
    *,
    model_name: str | None = None,
    overrides: dict[str, Any] | None = None,
    base_url: str | None = None,
    model_api_key_name: str | None = None,
    model_api_format: Any = None,
    skip_model_parsing: bool = False,
    extra_env: dict[str, str] | None = None,
    logger: logging.Logger | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """Construct validated FreeHandTS ``config.json`` data for a Harbor trial.

    Returns ``(config_dict, shielded_env_names)`` where ``shielded_env_names``
    lists credential environment variables that should not leak to the agent's
    bash subprocesses.
    """
    raw_overrides = dict(overrides or {})
    if "api_key" in raw_overrides:
        raise ValueError(
            "Do not pass raw secrets via `api_key` kwargs; pass the variable name via "
            "`api_key_env` or `--api-key-name` and supply the secret through the environment or `--ae`."
        )

    cfg = copy.deepcopy(DEFAULT_CONFIG)
    # Benchmark runs default to deterministic non-streaming HTTP, no cross-trial
    # prompt cache key, explicit API-key auth (never falling back to personal OAuth),
    # and built-in model pricing unless overridden.
    cfg["stream"] = False
    cfg["prompt_cache_key"] = False
    cfg["auth"] = "api_key"
    cfg["pricing_per_token"] = None

    inferred_provider: str | None = None
    if model_name:
        if not skip_model_parsing and "/" in model_name:
            prefix, slug = model_name.split("/", 1)
            inferred_provider = MODEL_PREFIX_TO_PROVIDER.get(prefix.lower())
            cfg["model"] = slug
        else:
            cfg["model"] = model_name

    if model_api_format is not None:
        fmt_key = getattr(model_api_format, "value", str(model_api_format)).strip().lower()
        mapped = HARBOR_API_FORMAT_TO_PROVIDER.get(fmt_key)
        if mapped is None:
            raise ValueError(
                f"Unsupported model_api_format {model_api_format!r}; expected one of "
                f"{sorted(HARBOR_API_FORMAT_TO_PROVIDER)}"
            )
        inferred_provider = mapped

    if "provider" in raw_overrides:
        explicit_provider = coerce_config_value("provider", raw_overrides["provider"])
        inferred_provider = explicit_provider

    if inferred_provider is not None:
        cfg["provider"] = inferred_provider
        default_base, default_key_env = PROVIDER_DEFAULTS[inferred_provider]
        cfg["api_base"] = default_base
        cfg["api_key_env"] = default_key_env

    if base_url is not None:
        cfg["api_base"] = coerce_config_value("api_base", base_url)

    if model_api_key_name is not None:
        cfg["api_key_env"] = coerce_config_value("api_key_env", model_api_key_name)

    for key, raw_val in raw_overrides.items():
        if key == "_doc":
            continue
        if key == "base_url":
            if "api_base" not in raw_overrides:
                cfg["api_base"] = coerce_config_value("api_base", raw_val)
            continue
        if key in _FIELD_SCHEMAS:
            cfg[key] = coerce_config_value(key, raw_val)
        else:
            if logger is not None:
                logger.warning("freehandts: ignoring unknown agent kwarg %s", key)

    if isinstance(cfg.get("compaction"), dict):
        # Merge partial compaction overrides onto defaults so callers can pass
        # `--ak compaction='{"enabled": true, "threshold_tokens": 50000}'`.
        merged_compaction = copy.deepcopy(DEFAULT_CONFIG["compaction"])
        merged_compaction.update(cfg["compaction"])
        cfg["compaction"] = merged_compaction

    shielded: list[str] = []
    if cfg.get("auth") != "none":
        for name in (cfg.get("api_key_env"), model_api_key_name):
            if isinstance(name, str) and name and name not in shielded:
                shielded.append(name)
    if extra_env:
        for name in sorted(extra_env):
            if isinstance(name, str) and name and is_sensitive_env_key(name) and name not in shielded:
                shielded.append(name)

    if "shell_environment_policy" not in raw_overrides and shielded:
        cfg["shell_environment_policy"] = {
            "inherit": "all",
            "ignore_default_excludes": True,
            "exclude": list(shielded),
        }

    return cfg, shielded
