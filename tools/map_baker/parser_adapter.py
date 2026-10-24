"""Locate and invoke the repository's authoritative UGC parser."""

from __future__ import annotations

import importlib
import os
import sys
from pathlib import Path
from types import ModuleType
from typing import Any


class ParserAdapterError(RuntimeError):
    """Raised when the canonical parser cannot be located or used."""


def _is_workspace_root(candidate: Path) -> bool:
    return (candidate / "tools" / "ugc_map.py").is_file() and (
        candidate / "Test_Maps"
    ).is_dir()


def resolve_calabiyau_root(
    *,
    environ: dict[str, str] | None = None,
    adapter_file: Path | None = None,
) -> Path:
    """Resolve CALABIYAU_ROOT or discover the unique parent workspace root."""

    effective_environ = os.environ if environ is None else environ
    configured_root = effective_environ.get("CALABIYAU_ROOT")
    if configured_root:
        root = Path(configured_root).expanduser().resolve()
        if not _is_workspace_root(root):
            raise ParserAdapterError(
                "CALABIYAU_ROOT must contain tools/ugc_map.py and Test_Maps"
            )
        return root

    origin = (adapter_file or Path(__file__)).resolve()
    candidates = [parent for parent in origin.parents if _is_workspace_root(parent)]
    if len(candidates) != 1:
        raise ParserAdapterError(
            "could not find exactly one CalabiYau workspace root containing "
            "tools/ugc_map.py and Test_Maps"
        )
    return candidates[0]


def canonical_module() -> ModuleType:
    """Import tools.ugc_map after placing its discovered root on sys.path once."""

    return _canonical_submodule("ugc_map")


def canonical_item_table_module() -> ModuleType:
    """Import the canonical cooked-asset reader for the UGC item table."""

    return _canonical_submodule("ugc_item_table")


def canonical_asset_map_module() -> ModuleType:
    """Import the canonical ItemID to StaticMesh resolver."""

    return _canonical_submodule("ugc_asset_map")


def canonical_static_mesh_module() -> ModuleType:
    """Import the canonical cooked StaticMesh geometry reader."""

    return _canonical_submodule("ue_static_mesh")


def canonical_skeletal_mesh_module() -> ModuleType:
    """Import the canonical cooked SkeletalMesh geometry reader."""

    return _canonical_submodule("ue_skeletal_mesh")


def canonical_package_module() -> ModuleType:
    """Import the canonical cooked package reader."""

    return _canonical_submodule("ue_package")


def canonical_texture_module() -> ModuleType:
    """Import the canonical cooked Texture2D reader."""

    return _canonical_submodule("ue_texture")


def canonical_material_module() -> ModuleType:
    """Import the canonical cooked material-instance reader."""

    return _canonical_submodule("ue_material")


def canonical_pak_module() -> ModuleType:
    """Import the verified Pak index and payload reader from the workspace."""

    return _canonical_submodule("pak_tool")


def _canonical_submodule(name: str) -> ModuleType:
    local_root = Path(__file__).resolve().parents[2]
    if (local_root / "tools" / f"{name}.py").is_file():
        root = local_root
    else:
        root = resolve_calabiyau_root()
    root_text = str(root)
    if root_text not in sys.path:
        sys.path.insert(0, root_text)
    try:
        return importlib.import_module(f"tools.{name}")
    except ImportError as exc:
        raise ParserAdapterError(f"failed to import authoritative tools.{name}") from exc


def load_ugc_map(path: Path | str, **limits: Any) -> Any:
    """Call the canonical lightweight semantic reader."""

    return canonical_module().load_ugc_map(path, **limits)


def load_ugc_document(path: Path | str) -> Any:
    """Call the canonical lossless document reader when it is available."""

    function = getattr(canonical_module(), "load_ugc_document", None)
    if function is None:
        raise ParserAdapterError(
            "tools.ugc_map does not yet expose load_ugc_document; "
            "the canonical writer foundation is incomplete"
        )
    return function(path)


def serialize_ugc_file(document: Any) -> bytes:
    """Call the canonical writer without duplicating its protocol in Map_Engine."""

    function = getattr(canonical_module(), "serialize_ugc_file", None)
    if function is None:
        raise ParserAdapterError(
            "tools.ugc_map does not yet expose serialize_ugc_file; "
            "the canonical writer foundation is incomplete"
        )
    result = function(document)
    if not isinstance(result, bytes):
        raise ParserAdapterError("serialize_ugc_file must return bytes")
    return result
