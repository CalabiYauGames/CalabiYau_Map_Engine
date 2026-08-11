"""Offline bakers that publish the viewer's static game-data libraries.

These read the cooked game paks (via the canonical ``tools`` readers) and emit
the item table, ItemID-to-StaticMesh map, glTF mesh library, and diffuse texture
library the pure-frontend Map_Engine serves from ``Map_Engine/generated``.

They run offline only: the browser cannot read paks, so these are not part of the
runtime.  The ``.data`` map parsing that *is* runtime now lives in the browser
(``Map_Engine/frontend/src/data/ugc``), no longer in Python.
"""

from __future__ import annotations

from .asset_map import AssetMapError, publish_asset_map
from .item_catalog import ItemCatalogError, publish_item_catalog
from .mesh_baker import MeshBakeError, bake_mesh_library
from .texture_baker import DEFAULT_MIP_CAP, TextureBakeError, bake_texture_library

__all__ = [
    "AssetMapError",
    "publish_asset_map",
    "ItemCatalogError",
    "publish_item_catalog",
    "MeshBakeError",
    "bake_mesh_library",
    "TextureBakeError",
    "bake_texture_library",
    "DEFAULT_MIP_CAP",
]
