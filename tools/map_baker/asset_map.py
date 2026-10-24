"""Publish the ItemID to asset map as a viewer artifact.

`items-v1.json` says what an ItemID *is*; this says what it is *made of*: the
cooked StaticMesh packages the item's Blueprint places -- directly, or through
a particle system -- and the relative transform and surface of each one.  The
viewer uses it to group instances by asset before any geometry exists, so that
dropping in baked meshes is the only remaining step.  A mesh extractor uses the
same file as its work list.

Like the item catalog, the artifact is optional: without it every actor falls
back to the shared placeholder box.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .atomic_output import atomic_write_json
from .parser_adapter import (
    ParserAdapterError,
    canonical_asset_map_module,
    canonical_item_table_module,
)


ASSET_MAP_FILENAME = "assets-v1.json"
ASSET_MAP_SCHEMA_VERSION = 10


class AssetMapError(RuntimeError):
    """Raised when the asset map cannot be resolved or published."""


@dataclass(frozen=True)
class AssetMapResult:
    path: Path
    url: str
    item_count: int
    mesh_count: int


def read_asset_map(paks_root: Path | str) -> dict[str, Any]:
    """Resolve every catalog item to its meshes, in the published JSON shape."""

    items_module = canonical_item_table_module()
    assets_module = canonical_asset_map_module()
    root = Path(paks_root)
    try:
        items = items_module.load_item_catalog(root)
        assets = assets_module.build_asset_map(root, items)
        document = assets_module.asset_map_as_json(assets)
    except ParserAdapterError:
        raise
    except Exception as exc:  # the canonical reader raises its own error type
        raise AssetMapError(f"cannot resolve the UGC asset map: {exc}") from exc
    if document.get("schemaVersion") != ASSET_MAP_SCHEMA_VERSION:
        raise AssetMapError("the canonical asset map reader changed its schema")
    return document


def publish_asset_map(paks_root: Path | str, output_directory: Path | str) -> AssetMapResult:
    """Write `assets-v1.json` beside the scene catalog, replacing it atomically."""

    document = read_asset_map(paks_root)
    destination = Path(output_directory) / ASSET_MAP_FILENAME
    atomic_write_json(destination, document)
    return AssetMapResult(
        path=destination,
        url=ASSET_MAP_FILENAME,
        item_count=int(document["itemCount"]),
        mesh_count=int(document["meshCount"]),
    )


def load_published_asset_map(output_directory: Path | str) -> dict[str, Any] | None:
    """Return an already-published asset map, or None when it is absent."""

    path = Path(output_directory) / ASSET_MAP_FILENAME
    if not path.is_file():
        return None
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise AssetMapError(f"published asset map is unreadable: {exc}") from exc
    if not isinstance(document, dict) or document.get("schemaVersion") != ASSET_MAP_SCHEMA_VERSION:
        raise AssetMapError("published asset map has an unsupported schemaVersion")
    return document
