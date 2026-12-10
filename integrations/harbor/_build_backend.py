"""Zero-dependency PEP 517 / PEP 660 build backend for freehandts-harbor.

Packages the Python adapter together with the built single-file TypeScript
container runtime (``dist/freehandts-runtime.mjs``) into self-contained wheels
and sdists without requiring external build tools or network access.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import tarfile
import tomllib
import zipfile
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
SRC_PKG = HERE / "src" / "freehandts_harbor"
REPO_ROOT = HERE.parent.parent
REPO_BUNDLE = REPO_ROOT / "dist" / "freehandts-runtime.mjs"
SDIST_BUNDLE = SRC_PKG / "_runtime" / "freehandts-runtime.mjs"
PACKAGE_NAME = "freehandts-harbor"
DIST_NAME = "freehandts_harbor"


def _project_meta() -> dict[str, Any]:
    with (HERE / "pyproject.toml").open("rb") as fh:
        data = tomllib.load(fh)
    return data["project"]


def _version() -> str:
    return str(_project_meta()["version"])


def _locate_runtime_bundle() -> Path:
    for candidate in (SDIST_BUNDLE, REPO_BUNDLE):
        if candidate.is_file():
            return candidate
    raise RuntimeError(
        "Missing built FreeHandTS container runtime bundle "
        f"({REPO_BUNDLE}). Run `npm run build` from the repository root "
        "before building or installing `freehandts-harbor`."
    )


def _locate_license() -> Path | None:
    for candidate in (HERE / "LICENSE", REPO_ROOT / "LICENSE"):
        if candidate.is_file():
            return candidate
    return None


def _metadata_text() -> str:
    meta = _project_meta()
    lines = [
        "Metadata-Version: 2.1",
        f"Name: {meta['name']}",
        f"Version: {meta['version']}",
        f"Summary: {meta['description']}",
        "License: MIT",
        f"Requires-Python: {meta['requires-python']}",
    ]
    for label, url in meta.get("urls", {}).items():
        lines.append(f"Project-URL: {label}, {url}")
    for extra, reqs in meta.get("optional-dependencies", {}).items():
        lines.append(f"Provides-Extra: {extra}")
        for req in reqs:
            lines.append(f'Requires-Dist: {req}; extra == "{extra}"')
    readme_path = HERE / meta.get("readme", "README.md")
    if readme_path.is_file():
        lines.append("Description-Content-Type: text/markdown")
        body = readme_path.read_text(encoding="utf-8")
        return "\n".join(lines) + "\n\n" + body
    return "\n".join(lines) + "\n"


def _wheel_text() -> str:
    return (
        "Wheel-Version: 1.0\n"
        "Generator: freehandts-harbor-backend\n"
        "Root-Is-Purelib: true\n"
        "Tag: py3-none-any\n"
    )


def _record_line(arcname: str, data: bytes) -> str:
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
    return f"{arcname},sha256={digest},{len(data)}\n"


def _write_zip_bytes(zf: zipfile.ZipFile, arcname: str, data: bytes, mode: int = 0o644) -> str:
    info = zipfile.ZipInfo(arcname)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = (mode & 0xFFFF) << 16
    zf.writestr(info, data)
    return _record_line(arcname, data)


def _package_source_files() -> list[tuple[str, Path]]:
    files: list[tuple[str, Path]] = []
    for path in sorted(SRC_PKG.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(SRC_PKG)
        if "__pycache__" in rel.parts or path.suffix == ".pyc":
            continue
        if rel.parts and rel.parts[0] == "_runtime":
            continue
        files.append((f"{DIST_NAME}/{rel.as_posix()}", path))
    return files


def get_requires_for_build_wheel(config_settings: dict[str, Any] | None = None) -> list[str]:
    return []


def get_requires_for_build_sdist(config_settings: dict[str, Any] | None = None) -> list[str]:
    return []


def get_requires_for_build_editable(config_settings: dict[str, Any] | None = None) -> list[str]:
    return []


def prepare_metadata_for_build_wheel(
    metadata_directory: str,
    config_settings: dict[str, Any] | None = None,
) -> str:
    version = _version()
    dist_info = f"{DIST_NAME}-{version}.dist-info"
    target = Path(metadata_directory) / dist_info
    target.mkdir(parents=True, exist_ok=True)
    (target / "METADATA").write_text(_metadata_text(), encoding="utf-8")
    (target / "WHEEL").write_text(_wheel_text(), encoding="utf-8")
    license_path = _locate_license()
    if license_path is not None:
        (target / "LICENSE").write_bytes(license_path.read_bytes())
    return dist_info


def prepare_metadata_for_build_editable(
    metadata_directory: str,
    config_settings: dict[str, Any] | None = None,
) -> str:
    return prepare_metadata_for_build_wheel(metadata_directory, config_settings)


def build_wheel(
    wheel_directory: str,
    config_settings: dict[str, Any] | None = None,
    metadata_directory: str | None = None,
) -> str:
    version = _version()
    bundle_path = _locate_runtime_bundle()
    bundle_bytes = bundle_path.read_bytes()
    bundle_sha256 = hashlib.sha256(bundle_bytes).hexdigest()
    runtime_meta = (
        json.dumps({"version": version, "bundle_sha256": bundle_sha256}, indent=2) + "\n"
    ).encode("utf-8")

    wheel_name = f"{DIST_NAME}-{version}-py3-none-any.whl"
    dist_info = f"{DIST_NAME}-{version}.dist-info"
    wheel_path = Path(wheel_directory) / wheel_name

    records: list[str] = []
    with zipfile.ZipFile(wheel_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname, src in _package_source_files():
            records.append(_write_zip_bytes(zf, arcname, src.read_bytes()))
        records.append(
            _write_zip_bytes(zf, f"{DIST_NAME}/_runtime/freehandts-runtime.mjs", bundle_bytes, mode=0o755)
        )
        records.append(
            _write_zip_bytes(zf, f"{DIST_NAME}/_runtime/metadata.json", runtime_meta)
        )
        records.append(_write_zip_bytes(zf, f"{dist_info}/METADATA", _metadata_text().encode("utf-8")))
        records.append(_write_zip_bytes(zf, f"{dist_info}/WHEEL", _wheel_text().encode("utf-8")))
        license_path = _locate_license()
        if license_path is not None:
            records.append(_write_zip_bytes(zf, f"{dist_info}/LICENSE", license_path.read_bytes()))
        records.append(f"{dist_info}/RECORD,,\n")
        _write_zip_bytes(zf, f"{dist_info}/RECORD", "".join(records).encode("utf-8"))

    return wheel_name


def build_editable(
    wheel_directory: str,
    config_settings: dict[str, Any] | None = None,
    metadata_directory: str | None = None,
) -> str:
    version = _version()
    wheel_name = f"{DIST_NAME}-{version}-py3-none-any.whl"
    dist_info = f"{DIST_NAME}-{version}.dist-info"
    wheel_path = Path(wheel_directory) / wheel_name

    records: list[str] = []
    with zipfile.ZipFile(wheel_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        pth_bytes = f"{(HERE / 'src').resolve()}\n".encode("utf-8")
        records.append(_write_zip_bytes(zf, f"{DIST_NAME}.pth", pth_bytes))
        records.append(_write_zip_bytes(zf, f"{dist_info}/METADATA", _metadata_text().encode("utf-8")))
        records.append(_write_zip_bytes(zf, f"{dist_info}/WHEEL", _wheel_text().encode("utf-8")))
        license_path = _locate_license()
        if license_path is not None:
            records.append(_write_zip_bytes(zf, f"{dist_info}/LICENSE", license_path.read_bytes()))
        records.append(f"{dist_info}/RECORD,,\n")
        _write_zip_bytes(zf, f"{dist_info}/RECORD", "".join(records).encode("utf-8"))

    return wheel_name


def build_sdist(
    sdist_directory: str,
    config_settings: dict[str, Any] | None = None,
) -> str:
    version = _version()
    bundle_path = _locate_runtime_bundle()
    bundle_bytes = bundle_path.read_bytes()
    bundle_sha256 = hashlib.sha256(bundle_bytes).hexdigest()
    runtime_meta = (
        json.dumps({"version": version, "bundle_sha256": bundle_sha256}, indent=2) + "\n"
    ).encode("utf-8")

    prefix = f"{DIST_NAME}-{version}"
    sdist_name = f"{prefix}.tar.gz"
    sdist_path = Path(sdist_directory) / sdist_name

    def add_bytes(tf: tarfile.TarFile, relpath: str, data: bytes, mode: int = 0o644) -> None:
        info = tarfile.TarInfo(name=f"{prefix}/{relpath}")
        info.size = len(data)
        info.mode = mode
        tf.addfile(info, io.BytesIO(data))

    with tarfile.open(sdist_path, "w:gz") as tf:
        for name in ("pyproject.toml", "_build_backend.py", "README.md"):
            p = HERE / name
            if p.is_file():
                add_bytes(tf, name, p.read_bytes())
        license_path = _locate_license()
        if license_path is not None:
            add_bytes(tf, "LICENSE", license_path.read_bytes())
        add_bytes(tf, "PKG-INFO", _metadata_text().encode("utf-8"))
        for arcname, src in _package_source_files():
            add_bytes(tf, f"src/{arcname}", src.read_bytes())
        add_bytes(
            tf,
            f"src/{DIST_NAME}/_runtime/freehandts-runtime.mjs",
            bundle_bytes,
            mode=0o755,
        )
        add_bytes(tf, f"src/{DIST_NAME}/_runtime/metadata.json", runtime_meta)

    return sdist_name
