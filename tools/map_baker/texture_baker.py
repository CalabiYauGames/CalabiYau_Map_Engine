"""Publish the textures the map's materials sample.

Nothing is decompressed: the cooked BC blocks are passed through exactly as
they sit in the game's `.ubulk`, because every desktop browser can sample those
formats directly and re-encoding would cost quality for no benefit.

Four roles are published. The diffuse is what a surface looks like; the mask is
what shape it is cut to, and is what gives an effects card a soft edge rather
than the hard rectangle of its quad; the normal map is what it is shaped like,
and is a two-channel BC5 whose third component the viewer rebuilds; the ORM
packs occlusion, roughness and metalness into one map's channels.  The last two
are data rather than colour, so they carry their role into the index -- a normal
map read as sRGB is a normal map pointing the wrong way.  A mask is colour: the
game leaves `SRGB` at its default on every one of them, so Unreal linearises it
on the way in and so does this.

Only a capped mip chain is published, and the cap is per role.  A viewer never
needs the 2K top mip of a one-metre wall, and shading data tolerates half the
resolution of the colour it shades: at 256 for diffuse and 128 for the rest the
whole library is a dozen megabytes while still shipping a complete chain down to
4x4 so minification stays clean.  A mask keeps the colour cap, because it is the
silhouette rather than a low-frequency signal over one.

Each entry also carries the one number the viewer cannot get off the GPU: the
texture's `average` colour, decoded from the 1x1 mip the cooker already
box-filtered for it.  That is a block's own untinted colour, which is what the
paint model multiplies -- dyeing a block tints what is there rather than
replacing it, so a base colour assumed to be white makes every prediction wrong
by the block's own albedo.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .atomic_output import atomic_write_bytes, atomic_write_json
from .parser_adapter import (
    ParserAdapterError,
    canonical_asset_map_module,
    canonical_item_table_module,
    canonical_package_module,
    canonical_texture_module,
)


TEXTURE_DIRECTORY = "texture-v1"
TEXTURE_LIBRARY_FILENAME = "textures.bin"
TEXTURE_INDEX_FILENAME = "index.json"
TEXTURE_LIBRARY_SCHEMA_VERSION = 4
DEFAULT_MIP_CAP = 256
# Shading data is published at half the colour's cap: a normal or a roughness
# map is a low-frequency signal over the same surface, and halving it is two
# thirds of the bytes for a difference that does not survive the tone mapper.
DEFAULT_DATA_MIP_CAP = 128
# Ordered: a path bound as more than one role is published once, as the role
# earliest in this list, because that is the one whose colour space is least
# forgiving to get wrong.
TEXTURE_ROLES = ("diffuse", "mask", "normal", "orm")
# The roles whose texels are colour, and so keep the colour cap and the sRGB
# decode. Everything else is a measurement.
COLOUR_ROLES = frozenset({"diffuse", "mask"})



class TextureBakeError(RuntimeError):
    """Raised when the texture library cannot be assembled or written."""


@dataclass(frozen=True)
class TextureLibraryResult:
    path: Path
    index_path: Path
    url: str
    texture_count: int
    byte_length: int
    sha256: str
    unresolved: tuple[str, ...]


def _texture_roles(asset_map: dict[str, Any]) -> tuple[tuple[str, str], ...]:
    """Return every texture the map samples, as `(path, role)` pairs."""

    roles: dict[str, str] = {}
    for role in TEXTURE_ROLES:
        for item in asset_map["items"]:
            for part in item.get("parts", ()):
                path = part.get(role)
                if path:
                    roles.setdefault(path, role)
    return tuple(sorted(roles.items()))


def append_texture(
    payload: bytearray,
    texture: Any,
    *,
    path: str,
    role: str,
    mip_cap: int,
) -> dict[str, Any]:
    """Append one capped mip chain to `payload` and describe it as an entry.

    The single place a cooked texture becomes an index entry, shared with the
    environment baker so that the two libraries are byte-compatible: both are
    read by the same loader in the browser, and an entry whose fields differed
    by a letter would be a texture that silently fails to upload.
    """

    capped = texture.mip_at_most(mip_cap)
    start = texture.mips.index(capped)
    mips: list[dict[str, Any]] = []
    for mip in texture.mips[start:]:
        mips.append({
            "width": mip.width,
            "height": mip.height,
            "byteOffset": len(payload),
            "byteLength": len(mip.data),
        })
        payload.extend(mip.data)
    return {
        "path": path,
        "role": role,
        "name": texture.name,
        "pixelFormat": texture.pixel_format,
        "width": capped.width,
        "height": capped.height,
        # Six for a cube, one for everything else. Each mip's bytes are that
        # many faces end to end, so the loader slices rather than re-packs.
        "slices": texture.slices,
        # The whole texture averaged to one texel, in display bytes; null
        # when the cooked chain never reaches one. Taken from the texture
        # rather than from `mips`, because the cap above may have thrown
        # away the top of the chain but never the bottom of it.
        "average": canonical_texture_module().average_color(texture),
        "mips": mips,
    }


def bake_texture_library(
    paks_root: Path | str,
    output_directory: Path | str,
    *,
    mip_cap: int = DEFAULT_MIP_CAP,
    data_mip_cap: int = DEFAULT_DATA_MIP_CAP,
) -> TextureLibraryResult:
    """Read every texture the asset map names and publish them as one blob."""

    items_module = canonical_item_table_module()
    assets_module = canonical_asset_map_module()
    package_module = canonical_package_module()
    texture_module = canonical_texture_module()
    root = Path(paks_root)
    try:
        items = items_module.load_item_catalog(root)
        asset_map = assets_module.asset_map_as_json(assets_module.build_asset_map(root, items))
    except ParserAdapterError:
        raise
    except Exception as exc:
        raise TextureBakeError(f"cannot resolve the UGC asset map: {exc}") from exc

    resolver = package_module.PackageResolver(root)
    payload = bytearray()
    entries: list[dict[str, Any]] = []
    unresolved: list[str] = []
    for path, role in _texture_roles(asset_map):
        try:
            texture = texture_module.load_texture(resolver, path)
        except Exception as exc:  # one unreadable texture must not fail the bake
            unresolved.append(f"{path}: {exc}")
            continue
        entries.append(append_texture(
            payload,
            texture,
            path=path,
            role=role,
            mip_cap=mip_cap if role in COLOUR_ROLES else data_mip_cap,
        ))

    directory = Path(output_directory) / TEXTURE_DIRECTORY
    library_path = directory / TEXTURE_LIBRARY_FILENAME
    atomic_write_bytes(library_path, bytes(payload))
    index = {
        "schemaVersion": TEXTURE_LIBRARY_SCHEMA_VERSION,
        "url": f"{TEXTURE_DIRECTORY}/{TEXTURE_LIBRARY_FILENAME}",
        "byteLength": len(payload),
        "sha256": hashlib.sha256(bytes(payload)).hexdigest(),
        "mipCap": mip_cap,
        "dataMipCap": data_mip_cap,
        "textureCount": len(entries),
        "textures": entries,
        "unresolved": unresolved,
    }
    index_path = directory / TEXTURE_INDEX_FILENAME
    atomic_write_json(index_path, index)
    return TextureLibraryResult(
        path=library_path,
        index_path=index_path,
        url=index["url"],
        texture_count=len(entries),
        byte_length=len(payload),
        sha256=index["sha256"],
        unresolved=tuple(unresolved),
    )


def load_published_texture_index(output_directory: Path | str) -> dict[str, Any] | None:
    """Return an already-published texture index, or None when it is absent."""

    path = Path(output_directory) / TEXTURE_DIRECTORY / TEXTURE_INDEX_FILENAME
    if not path.is_file():
        return None
    try:
        index = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise TextureBakeError(f"published texture index is unreadable: {exc}") from exc
    if not isinstance(index, dict) or index.get("schemaVersion") != TEXTURE_LIBRARY_SCHEMA_VERSION:
        raise TextureBakeError("published texture index has an unsupported schemaVersion")
    return index
