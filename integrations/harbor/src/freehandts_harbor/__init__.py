"""Optional host-only Harbor benchmark adapter for FreeHandTS."""

from __future__ import annotations

from typing import Any

from .defaults import (
    DEFAULT_CONFIG,
    VERBATIM_PROMPT,
    build_benchmark_config,
    get_version,
    resolve_runtime_bundle,
)

__version__ = get_version()

__all__ = [
    "DEFAULT_CONFIG",
    "FreehandTSAgent",
    "VERBATIM_PROMPT",
    "__version__",
    "build_benchmark_config",
    "resolve_runtime_bundle",
]


def __getattr__(name: str) -> Any:
    if name == "FreehandTSAgent":
        from .agent import FreehandTSAgent

        return FreehandTSAgent
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
