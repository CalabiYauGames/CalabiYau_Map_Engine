"""Bake the viewer's static libraries from the cooked game paks.

    python -m tools.map_baker items       --paks <paks_dir> [--output <dir>]
    python -m tools.map_baker assets      --paks <paks_dir> [--output <dir>]
    python -m tools.map_baker meshes      --paks <paks_dir> [--output <dir>]
    python -m tools.map_baker textures    --paks <paks_dir> [--output <dir>] [--mip-cap N]
    python -m tools.map_baker icons       --paks <paks_dir> [--output <dir>] [--size-cap N]
    python -m tools.map_baker environment --paks <paks_dir> [--output <dir>] [--sky-mip-cap N]

``--output`` defaults to ``Map_Engine/generated``, the directory the frontend
serves at ``/artifacts``.  Run each command once when the game's assets change;
the outputs are content-addressed and shipped as static files.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Sequence

from .asset_map import AssetMapError, publish_asset_map
from .environment_baker import (
    DEFAULT_SKY_MIP_CAP,
    EnvironmentBakeError,
    bake_environment_library,
)
from .icon_baker import DEFAULT_ICON_CAP, IconBakeError, bake_icon_library
from .item_catalog import ItemCatalogError, publish_item_catalog
from .mesh_baker import MeshBakeError, bake_mesh_library
from .parser_adapter import ParserAdapterError, resolve_calabiyau_root
from .texture_baker import DEFAULT_MIP_CAP, TextureBakeError, bake_texture_library


def _default_output() -> Path:
    return resolve_calabiyau_root() / "Map_Engine" / "generated"


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="tools.map_baker")
    commands = parser.add_subparsers(dest="command", required=True)
    for name, help_text in (
        ("items", "publish the cooked UGC item table"),
        ("assets", "publish the ItemID to StaticMesh map"),
        ("meshes", "bake cooked StaticMeshes into one glTF library"),
        ("textures", "publish the diffuse textures materials sample"),
        ("icons", "publish the item and MOSA card icons the game draws"),
        ("environment", "publish the sky and ground presets 地图设置 chooses between"),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("--paks", required=True, type=Path)
        command.add_argument("--output", type=Path, default=None, help="defaults to Map_Engine/generated")
        if name == "textures":
            command.add_argument("--mip-cap", type=int, default=None, help="longest published mip side")
        if name == "icons":
            command.add_argument("--size-cap", type=int, default=None, help="longest published icon side")
        if name == "environment":
            command.add_argument("--sky-mip-cap", type=int, default=None, help="longest published side of a sky panorama")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    arguments = _parser().parse_args(argv)
    output = (arguments.output or _default_output()).resolve()
    try:
        if arguments.command == "items":
            result = publish_item_catalog(arguments.paks, output)
            print(json.dumps({"url": result.url, "itemCount": result.item_count, "sourceSha256": result.source_sha256}, ensure_ascii=False, indent=2))
        elif arguments.command == "assets":
            result = publish_asset_map(arguments.paks, output)
            print(json.dumps({"url": result.url, "itemCount": result.item_count, "meshCount": result.mesh_count}, ensure_ascii=False, indent=2))
        elif arguments.command == "meshes":
            result = bake_mesh_library(arguments.paks, output)
            print(json.dumps({"url": result.url, "assetCount": result.asset_count, "triangleCount": result.triangle_count, "byteLength": result.byte_length, "sha256": result.sha256, "unresolved": len(result.unresolved)}, ensure_ascii=False, indent=2))
        elif arguments.command == "textures":
            result = bake_texture_library(arguments.paks, output, mip_cap=arguments.mip_cap or DEFAULT_MIP_CAP)
            print(json.dumps({"url": result.url, "textureCount": result.texture_count, "byteLength": result.byte_length, "sha256": result.sha256, "unresolved": len(result.unresolved)}, ensure_ascii=False, indent=2))
        elif arguments.command == "icons":
            result = bake_icon_library(arguments.paks, output, size_cap=arguments.size_cap or DEFAULT_ICON_CAP)
            print(json.dumps({"url": result.url, "iconCount": result.icon_count, "byteLength": result.byte_length, "unresolved": len(result.unresolved)}, ensure_ascii=False, indent=2))
        elif arguments.command == "environment":
            result = bake_environment_library(arguments.paks, output, sky_mip_cap=arguments.sky_mip_cap or DEFAULT_SKY_MIP_CAP)
            print(json.dumps({"url": result.url, "skyCount": result.sky_count, "groundCount": result.ground_count, "textureCount": result.texture_count, "byteLength": result.byte_length, "sha256": result.sha256, "unresolved": len(result.unresolved)}, ensure_ascii=False, indent=2))
        else:  # pragma: no cover - argparse enforces the choices
            raise AssertionError(f"unknown command {arguments.command}")
        return 0
    except ParserAdapterError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 3
    except OSError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 4
    except (ItemCatalogError, AssetMapError, MeshBakeError, TextureBakeError, IconBakeError, EnvironmentBakeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 4


if __name__ == "__main__":
    raise SystemExit(main())
