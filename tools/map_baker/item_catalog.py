"""Publish the cooked UGC item table as a viewer artifact.

The `.data` map format stores only an ItemID per actor.  Everything a viewer
needs to label that ID -- display name, category, the Blueprint the game spawns,
and whether the item is paintable -- lives in the cooked `UGCItem` DataTable
inside the game's paks.  That table is game data rather than map data, so it is
published once as a scene-independent artifact instead of being embedded in
every scene manifest.

The artifact is optional by design: a viewer that cannot find it still renders
every actor, it just shows raw ItemIDs.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .atomic_output import atomic_write_json
from .parser_adapter import ParserAdapterError, canonical_item_table_module


ITEM_CATALOG_FILENAME = "items-v1.json"
ITEM_CATALOG_SCHEMA_VERSION = 6


class ItemCatalogError(RuntimeError):
    """Raised when the cooked item table cannot be read or published."""


@dataclass(frozen=True)
class ItemCatalogResult:
    path: Path
    url: str
    item_count: int
    source_sha256: str


def read_item_catalog(paks_root: Path | str) -> dict[str, Any]:
    """Read the cooked item table into the published JSON shape."""

    module = canonical_item_table_module()
    root = Path(paks_root)
    try:
        items = module.load_item_catalog(root)
        attributes = module.load_attribute_table(root)
        source_sha256 = module.catalog_source_sha256(root, items)
    except ParserAdapterError:
        raise
    except Exception as exc:  # the canonical reader raises its own error type
        raise ItemCatalogError(f"cannot read the UGC item table: {exc}") from exc
    catalog = module.catalog_as_json(items, attributes, source_sha256=source_sha256)
    if catalog.get("schemaVersion") != ITEM_CATALOG_SCHEMA_VERSION:
        raise ItemCatalogError("the canonical item table reader changed its schema")
    return catalog


def publish_item_catalog(paks_root: Path | str, output_directory: Path | str) -> ItemCatalogResult:
    """Write `items-v1.json` beside the scene catalog, replacing it atomically."""

    catalog = read_item_catalog(paks_root)
    destination = Path(output_directory) / ITEM_CATALOG_FILENAME
    atomic_write_json(destination, catalog)
    return ItemCatalogResult(
        path=destination,
        url=ITEM_CATALOG_FILENAME,
        item_count=int(catalog["itemCount"]),
        source_sha256=str(catalog["sourceSha256"]),
    )


def load_published_catalog(output_directory: Path | str) -> dict[str, Any] | None:
    """Return an already-published catalog, or None when it is absent."""

    path = Path(output_directory) / ITEM_CATALOG_FILENAME
    if not path.is_file():
        return None
    try:
        catalog = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ItemCatalogError(f"published item catalog is unreadable: {exc}") from exc
    if not isinstance(catalog, dict) or catalog.get("schemaVersion") != ITEM_CATALOG_SCHEMA_VERSION:
        raise ItemCatalogError("published item catalog has an unsupported schemaVersion")
    return catalog
