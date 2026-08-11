"""Publish the game's own item icons, as PNGs the item palette can show.

Every other texture bake passes the cooked BC blocks through untouched, because
they are bound to a sampler and every desktop browser has one that reads them.
These do not go to the GPU: an item icon belongs beside the item's name in the
palette, which is DOM, and an `<img>` cannot be handed a compressed block. So
this is the one library that is decoded and re-encoded, into the one image
format a browser is guaranteed to read losslessly with an alpha channel.

One file per item rather than one blob. `<img src>` is the browser's own answer
to "show me this picture", it lazy-loads without being asked, and a sprite sheet
scaled down to a palette row bleeds neighbouring cells into each other -- a
downscale of four is exactly the regime where the sampler reaches past a cell
edge, and there is no gutter width that reliably prevents it.

The icons cook at 200 square with no mip chain, UI textures being cooked without
one, so the halving here is the chain the cooker did not ship; the cap is read
the same way `Texture.mip_at_most` reads one, as the largest step that fits.
100 square is still three times the row that shows it.
"""

from __future__ import annotations

import json
import struct
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .atomic_output import atomic_write_bytes, atomic_write_json
from .parser_adapter import (
    ParserAdapterError,
    canonical_item_table_module,
    canonical_package_module,
    canonical_texture_module,
)


ICON_DIRECTORY = "icon-v1"
ICON_INDEX_FILENAME = "index.json"
ICON_LIBRARY_SCHEMA_VERSION = 1
DEFAULT_ICON_CAP = 128


class IconBakeError(RuntimeError):
    """Raised when the icon library cannot be assembled or written."""


@dataclass(frozen=True)
class IconLibraryResult:
    directory: Path
    index_path: Path
    url: str
    icon_count: int
    byte_length: int
    unresolved: tuple[str, ...]


def write_png(width: int, height: int, pixels: bytes) -> bytes:
    """Encode row-major 8-bit RGBA as a PNG.

    Every row is stored unfiltered. An icon is flat colour over a wide
    transparent margin, which deflate already compresses well; the adaptive
    filters buy about four percent for a per-byte pass over the whole library.
    """

    stride = 4 * width
    if len(pixels) != stride * height:
        raise IconBakeError(f"{width}x{height} image has {len(pixels)} bytes, expected {stride * height}")
    raw = bytearray()
    for row in range(height):
        raw.append(0)  # filter type 0: none
        raw += pixels[row * stride:(row + 1) * stride]

    def chunk(tag: bytes, body: bytes) -> bytes:
        return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body))

    return b"".join((
        b"\x89PNG\r\n\x1a\n",
        # 8 bits per channel, colour type 6 (truecolour with alpha).
        chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)),
        chunk(b"IDAT", zlib.compress(bytes(raw), 9)),
        chunk(b"IEND", b""),
    ))


def halve(pixels: bytes, width: int, height: int) -> tuple[bytearray, int, int]:
    """Box-filter an RGBA image down to half its size, in premultiplied alpha.

    Averaging straight RGBA drags whatever sits under a fully transparent texel
    into its neighbours, and a BC7 encoder puts nothing in particular there --
    it is free to spend those texels on the ones that are visible. Weighting
    each texel by its own alpha is what keeps a cut-out edge from picking up a
    fringe of colour the icon never had.
    """

    if width % 2 or height % 2:
        raise IconBakeError(f"cannot halve a {width}x{height} image")
    out_width, out_height = width // 2, height // 2
    out = bytearray(4 * out_width * out_height)
    for y in range(out_height):
        for x in range(out_width):
            red = green = blue = alpha = 0
            for dy in range(2):
                at = 4 * ((2 * y + dy) * width + 2 * x)
                for _ in range(2):
                    weight = pixels[at + 3]
                    red += pixels[at] * weight
                    green += pixels[at + 1] * weight
                    blue += pixels[at + 2] * weight
                    alpha += weight
                    at += 4
            to = 4 * (y * out_width + x)
            if alpha:
                out[to:to + 3] = bytes((red // alpha, green // alpha, blue // alpha))
            out[to + 3] = (alpha + 2) // 4
    return out, out_width, out_height


def render_icon(pixels: bytes, width: int, height: int, size_cap: int) -> tuple[bytes, int, int]:
    """Shrink one decoded icon to the cap and encode it, with its final size."""

    while max(width, height) > size_cap and width % 2 == 0 and height % 2 == 0:
        pixels, width, height = halve(pixels, width, height)
    return write_png(width, height, pixels), width, height


def _prune_stale(directory: Path, keep: set[str]) -> None:
    """Delete icons a previous bake left behind.

    The other libraries are one file that each bake overwrites whole; this one
    is a file per item, so an item that leaves the table leaves its picture
    behind -- invisible to the index, and copied into every later build.
    """

    if not directory.is_dir():
        return
    for path in directory.glob("*.png"):
        if path.name not in keep:
            path.unlink()


def bake_icon_library(
    paks_root: Path | str,
    output_directory: Path | str,
    *,
    size_cap: int = DEFAULT_ICON_CAP,
) -> IconLibraryResult:
    """Write one PNG per item icon, and an index naming which items have one."""

    items_module = canonical_item_table_module()
    package_module = canonical_package_module()
    texture_module = canonical_texture_module()
    root = Path(paks_root)
    try:
        items = items_module.load_item_catalog(root)
    except ParserAdapterError:
        raise
    except Exception as exc:  # the canonical reader raises its own error type
        raise IconBakeError(f"cannot read the UGC item table: {exc}") from exc

    resolver = package_module.PackageResolver(root)
    directory = Path(output_directory) / ICON_DIRECTORY
    entries: list[dict[str, Any]] = []
    unresolved: list[str] = []
    total = 0
    for item in items:
        if not item.icon:
            unresolved.append(f"item {item.item_id}: the table names no icon")
            continue
        try:
            texture = texture_module.load_texture(resolver, item.icon)
            if texture.slices != 1:
                raise IconBakeError(f"{texture.name} is a cube, not an icon")
            mip = texture.largest
            payload, width, height = render_icon(
                texture_module.decode_rgba(texture.pixel_format, mip), mip.width, mip.height, size_cap,
            )
        except Exception as exc:  # one unreadable icon must not fail the bake
            unresolved.append(f"{item.icon}: {exc}")
            continue
        name = f"{item.item_id}.png"
        atomic_write_bytes(directory / name, payload)
        total += len(payload)
        entries.append({
            "id": item.item_id,
            "url": f"{ICON_DIRECTORY}/{name}",
            "width": width,
            "height": height,
            "byteLength": len(payload),
        })

    _prune_stale(directory, {f"{entry['id']}.png" for entry in entries})
    index = {
        "schemaVersion": ICON_LIBRARY_SCHEMA_VERSION,
        "sizeCap": size_cap,
        "iconCount": len(entries),
        "byteLength": total,
        "icons": entries,
        "unresolved": unresolved,
    }
    index_path = directory / ICON_INDEX_FILENAME
    atomic_write_json(index_path, index)
    return IconLibraryResult(
        directory=directory,
        index_path=index_path,
        url=f"{ICON_DIRECTORY}/{ICON_INDEX_FILENAME}",
        icon_count=len(entries),
        byte_length=total,
        unresolved=tuple(unresolved),
    )


def load_published_icon_index(output_directory: Path | str) -> dict[str, Any] | None:
    """Return an already-published icon index, or None when it is absent."""

    path = Path(output_directory) / ICON_DIRECTORY / ICON_INDEX_FILENAME
    if not path.is_file():
        return None
    try:
        index = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise IconBakeError(f"published icon index is unreadable: {exc}") from exc
    if not isinstance(index, dict) or index.get("schemaVersion") != ICON_LIBRARY_SCHEMA_VERSION:
        raise IconBakeError("published icon index has an unsupported schemaVersion")
    return index
