#!/usr/bin/env python3
"""Read a cooked UE 4.25 `Texture2D` or `TextureCube` down to its mip blocks.

Almost nothing is decompressed. Shipped textures are BC-compressed, and every
desktop browser can sample those formats directly, so the blocks are passed
through as they sit on disk rather than being decoded in Python.

The exceptions are the two callers that need texels rather than blocks.
`average_color` reads the bottom of a cooked mip chain, which is a 1x1 mip and
so *is* the texture's average colour, already computed by the cooker: that one
texel is what says a building block is `(111, 111, 107)` rather than white,
which is the difference between modelling paint as a tint over the block and
modelling it as a replacement of it. `decode_rgba` reads a whole mip, for the
item icons -- those go into an `<img>` in the palette rather than onto the GPU,
and a DOM element cannot be handed a compressed block.

That second caller is why the BC7 decoder here is the entire format, partition
tables and all, rather than the fraction of it texel zero would need.

`FTexturePlatformData` is located by its pixel-format string rather than by
walking a fixed preamble: the fields ahead of it vary with the texture's
compression settings, while `PF_*` is unambiguous. The parse is then checked
against arithmetic the file cannot fake -- each mip's declared byte count has
to equal the block count its own dimensions imply, and the mips stored out of
line have to account for the `.ubulk` file exactly.
"""

from __future__ import annotations

import argparse
import json
import re
import struct
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

try:  # imported as `tools.ue_texture`
    from .ue_package import Package, PackageResolver, Reader, UAssetError, read_properties
except ImportError:  # run directly, or with tools/ itself on sys.path
    from ue_package import Package, PackageResolver, Reader, UAssetError, read_properties  # type: ignore[no-redef]


# Bytes per 4x4 block, by cooked pixel format name.
BLOCK_BYTES = {
    "PF_DXT1": 8,
    "PF_DXT3": 16,
    "PF_DXT5": 16,
    "PF_BC4": 8,
    "PF_BC5": 16,
    "PF_BC6H": 16,
    "PF_BC7": 16,
}
# Uncompressed formats, in bytes per pixel.
PIXEL_BYTES = {
    "PF_B8G8R8A8": 4,
    "PF_R8G8B8A8": 4,
    "PF_G8": 1,
    "PF_A8": 1,
}
MAX_TEXTURE_SIZE = 16384
MAX_MIPS = 16
# The two cooked texture classes this reads. A cube is the same platform data
# with six faces per mip, which is how the game ships its sky-light probe.
TEXTURE_CLASSES = ("Texture2D", "TextureCube")
CUBE_FACES = 6
# `NumSlices` is written in a word it shares with cook-time flags: bit 31 is set
# on a cube, so the count has to be masked out rather than read whole.
PACKED_SLICE_MASK = 0x0FFFFFFF
BULKDATA_PAYLOAD_AT_END_OF_FILE = 0x0001
BULKDATA_SIZE_64_BIT = 0x0020
BULKDATA_PAYLOAD_IN_SEPERATE_FILE = 0x0100
_PIXEL_FORMAT = re.compile(rb"PF_[A-Za-z0-9_]{1,30}\x00")


class TextureError(UAssetError):
    """Raised when a cooked texture cannot be read as compressed mip data."""


@dataclass(frozen=True)
class TextureMip:
    width: int
    height: int
    data: bytes


@dataclass(frozen=True)
class Texture:
    name: str
    width: int
    height: int
    pixel_format: str
    mips: tuple[TextureMip, ...]
    #: Faces stored in each mip: one for a `Texture2D`, six for a `TextureCube`.
    #: A cube's mip holds its six faces end to end at `width x height` each, in
    #: Unreal's own order (+X, -X, +Y, -Y, +Z, -Z), which is also the order
    #: WebGL uploads them in, so a face is a slice of the mip rather than a
    #: re-packing job.
    slices: int = 1

    @property
    def largest(self) -> TextureMip:
        return self.mips[0]

    def mip_at_most(self, size: int) -> TextureMip:
        """Return the biggest mip whose longest side fits within `size`."""

        for mip in self.mips:
            if max(mip.width, mip.height) <= size:
                return mip
        return self.mips[-1]

    def as_json(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "width": self.width,
            "height": self.height,
            "pixelFormat": self.pixel_format,
            "slices": self.slices,
            "average": average_color(self),
            "mips": [{"width": mip.width, "height": mip.height, "byteLength": len(mip.data)} for mip in self.mips],
        }


def mip_byte_length(pixel_format: str, width: int, height: int) -> int:
    """Bytes one mip of this size must occupy in the given format."""

    block = BLOCK_BYTES.get(pixel_format)
    if block is not None:
        return max(1, (width + 3) // 4) * max(1, (height + 3) // 4) * block
    pixel = PIXEL_BYTES.get(pixel_format)
    if pixel is None:
        raise TextureError(f"unsupported pixel format {pixel_format}")
    return width * height * pixel


# --------------------------------------------------------------------------- #
# Decoding
# --------------------------------------------------------------------------- #

# BC7's eight modes, as
# (subsets, partition bits, rotation bits, index-selection bit,
#  colour bits, alpha bits, endpoint p-bits, shared p-bits, index bits, index2)
# straight out of the format's own table.
_BC7_MODES = {
    0: (3, 4, 0, 0, 4, 0, 1, 0, 3, 0),
    1: (2, 6, 0, 0, 6, 0, 0, 1, 3, 0),
    2: (3, 6, 0, 0, 5, 0, 0, 0, 2, 0),
    3: (2, 6, 0, 0, 7, 0, 1, 0, 2, 0),
    4: (1, 0, 2, 1, 5, 6, 0, 0, 2, 3),
    5: (1, 0, 2, 0, 7, 8, 0, 0, 2, 2),
    6: (1, 0, 0, 0, 7, 7, 1, 0, 4, 0),
    7: (2, 6, 0, 0, 5, 5, 1, 0, 2, 0),
}
# Interpolation weights over 64, by index width.
_BC_WEIGHTS = {
    2: (0, 21, 43, 64),
    3: (0, 9, 18, 27, 37, 46, 55, 64),
    4: (0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64),
}
_RGBA = tuple[int, int, int, int]

# BC7's partition shapes, one row per partition number, each sixteen texels in
# raster order naming the subset that texel belongs to. Straight out of the
# format's own tables; written as digit strings so a row can be compared with
# the published table by eye.
_BC7_SHAPES_2 = (
    "0011001100110011", "0001000100010001", "0111011101110111", "0001001100110111",
    "0000000100010011", "0011011101111111", "0001001101111111", "0000000100110111",
    "0000000000010011", "0011011111111111", "0000000101111111", "0000000000010111",
    "0001011111111111", "0000000011111111", "0000111111111111", "0000000000001111",
    "0000100011101111", "0111000100000000", "0000000010001110", "0111001100010000",
    "0011000100000000", "0000100011001110", "0000000010001100", "0111001100110001",
    "0011000100010000", "0000100010001100", "0110011001100110", "0011011001101100",
    "0001011111101000", "0000111111110000", "0111000110001110", "0011100110011100",
    "0101010101010101", "0000111100001111", "0101101001011010", "0011001111001100",
    "0011110000111100", "0101010110101010", "0110100101101001", "0101101010100101",
    "0111001111001110", "0001001111001000", "0011001001001100", "0011101111011100",
    "0110100110010110", "0011110011000011", "0110011010011001", "0000011001100000",
    "0100111001000000", "0010011100100000", "0000001001110010", "0000010011100100",
    "0110110010010011", "0011011011001001", "0110001110011100", "0011100111000110",
    "0110110011001001", "0110001100111001", "0111111010000001", "0001100011100111",
    "0000111100110011", "0011001111110000", "0010001011101110", "0100010001110111",
)
_BC7_SHAPES_3 = (
    "0011001102212222", "0001001122112221", "0000200122112211", "0222002200110111",
    "0000000011221122", "0011001100220022", "0022002211111111", "0011001122112211",
    "0000000011112222", "0000111111112222", "0000111122222222", "0012001200120012",
    "0112011201120112", "0122012201220122", "0011011211221222", "0011200122002220",
    "0001001101121122", "0111001120012200", "0000112211221122", "0022002200221111",
    "0111011102220222", "0001000122212221", "0000001101220122", "0000110022102210",
    "0122012200110000", "0012001211222222", "0110122112210110", "0000011012211221",
    "0022110211020022", "0110011020022222", "0011012201220011", "0000200022112221",
    "0000000211221222", "0222002200120011", "0011001200220222", "0120012001200120",
    "0000111122220000", "0120120120120120", "0120201212010120", "0011220011220011",
    "0011112222000011", "0101010122222222", "0000000021212121", "0022112200221122",
    "0022001100220011", "0220122102201221", "0101222222220101", "0000212121212121",
    "0101010101012222", "0222011102220111", "0002111200021112", "0000211221122112",
    "0222011101110222", "0002111211120002", "0110011001102222", "0000000021122112",
    "0110011022222222", "0022001100110022", "0022112211220022", "0000000000002112",
    "0002000100020001", "0222122202221222", "0101222222222222", "0111201122012220",
)
_BC7_PARTITIONS = {
    1: (tuple([0] * 16),),
    2: tuple(tuple(int(digit) for digit in shape) for shape in _BC7_SHAPES_2),
    3: tuple(tuple(int(digit) for digit in shape) for shape in _BC7_SHAPES_3),
}
# Where each subset after the first has its anchor: the texel whose index is
# stored one bit short because its top bit is known to be zero. Subset zero
# always anchors at texel zero, so only the others are tabulated.
_BC7_ANCHORS_2 = (
    15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15,
    15, 2, 8, 2, 2, 8, 8, 15, 2, 8, 2, 2, 8, 8, 2, 2,
    15, 15, 6, 8, 2, 8, 15, 15, 2, 8, 2, 2, 2, 15, 15, 6,
    6, 2, 6, 8, 15, 15, 2, 2, 15, 15, 15, 15, 15, 2, 2, 15,
)
_BC7_ANCHORS_3 = (
    (3, 15), (3, 8), (15, 8), (15, 3), (8, 15), (3, 15), (15, 3), (15, 8),
    (8, 15), (8, 15), (6, 15), (6, 15), (6, 15), (5, 15), (3, 15), (3, 8),
    (3, 15), (3, 8), (8, 15), (15, 3), (3, 15), (3, 8), (6, 15), (10, 8),
    (5, 3), (8, 15), (8, 6), (6, 10), (8, 15), (5, 15), (15, 10), (15, 8),
    (8, 15), (15, 3), (3, 15), (5, 10), (6, 10), (10, 8), (8, 9), (15, 10),
    (15, 6), (3, 15), (15, 8), (5, 15), (15, 3), (15, 6), (15, 6), (15, 8),
    (3, 15), (15, 3), (5, 15), (5, 15), (5, 15), (8, 15), (5, 15), (10, 15),
    (5, 15), (10, 15), (8, 15), (13, 15), (15, 3), (12, 15), (3, 15), (3, 8),
)
# An all-zero block names no mode; the format leaves it undefined, and nothing
# is a safer reading of nothing than a transparent hole.
_BC7_UNDEFINED = ((0, 0, 0, 0),) * 16


class _Bits:
    """A little-endian bit cursor over one 128-bit block."""

    def __init__(self, data: bytes) -> None:
        self.value = int.from_bytes(data, "little")
        self.at = 0

    def take(self, count: int) -> int:
        if count <= 0:
            return 0
        taken = (self.value >> self.at) & ((1 << count) - 1)
        self.at += count
        return taken


def _widen(value: int, bits: int) -> int:
    """Stretch an n-bit endpoint to eight bits the way the format says to."""

    if bits >= 8:
        return value & 0xFF
    # The high bits are replicated into the low ones, so 0b11111 becomes 255
    # rather than 248. Every BC7 endpoint is at least five bits wide once its
    # p-bit is folded in, so one replication always covers the shortfall.
    return ((value << (8 - bits)) | (value >> (2 * bits - 8))) & 0xFF


def _mix(first: int, second: int, weight: int) -> int:
    return ((64 - weight) * first + weight * second + 32) >> 6


def _bc7_anchors(subsets: int, partition: int) -> tuple[int, ...]:
    """The texels whose index is stored a bit short, one per subset."""

    if subsets == 1:
        return (0,)
    if subsets == 2:
        return (0, _BC7_ANCHORS_2[partition])
    return (0, *_BC7_ANCHORS_3[partition])


def _bc7_indices(bits: _Bits, width: int, anchors: tuple[int, ...]) -> list[int]:
    """Read one of a block's index streams, sixteen texels in raster order."""

    return [bits.take(width - 1 if texel in anchors else width) for texel in range(16)]


def decode_bc7_block(block: bytes) -> tuple[_RGBA, ...]:
    """Decode one BC7 block into its sixteen texels, in raster order.

    The whole format: three subset counts, both index streams, and the channel
    rotation modes 4 and 5 may apply. What a mode does *not* have costs nothing
    to carry -- a one-subset mode reads partition zero, whose every texel is in
    subset zero -- so there is one path rather than a special case per mode.
    """

    bits = _Bits(block)
    mode = 0
    while mode < 8 and bits.take(1) == 0:
        mode += 1
    if mode >= 8:
        return _BC7_UNDEFINED
    subsets, partition_bits, rotation_bits, selection_bit, colour, alpha, endpoint_p, shared_p, index, index2 = _BC7_MODES[mode]
    partition = bits.take(partition_bits)
    shape = _BC7_PARTITIONS[subsets][partition]
    rotation = bits.take(rotation_bits)
    selection = bits.take(selection_bit)

    raw = [[0, 0, 0, 0xFF] for _ in range(2 * subsets)]
    for channel in range(3):
        for endpoint in range(2 * subsets):
            raw[endpoint][channel] = bits.take(colour)
    if alpha:
        for endpoint in range(2 * subsets):
            raw[endpoint][3] = bits.take(alpha)
    parity = [0] * (2 * subsets)
    if endpoint_p:
        for endpoint in range(2 * subsets):
            parity[endpoint] = bits.take(1)
    elif shared_p:
        for subset in range(subsets):
            parity[2 * subset] = parity[2 * subset + 1] = bits.take(1)

    ends: list[list[int]] = []
    for endpoint in range(2 * subsets):
        widened = []
        for channel in range(4):
            if channel == 3 and not alpha:
                widened.append(0xFF)
                continue
            width = colour if channel < 3 else alpha
            value = raw[endpoint][channel]
            if endpoint_p or shared_p:
                value = (value << 1) | parity[endpoint]
                width += 1
            widened.append(_widen(value, width))
        ends.append(widened)

    # The two streams are stored in the order the mode declares them whatever
    # they drive; mode 4 is the one that lets a block say which is the colour set.
    anchors = _bc7_anchors(subsets, partition)
    first = _bc7_indices(bits, index, anchors)
    second = _bc7_indices(bits, index2, anchors) if index2 else None
    if second is not None and mode == 4 and selection:
        colour_width, colour_index, alpha_width, alpha_index = index2, second, index, first
    else:
        colour_width, colour_index, alpha_width, alpha_index = index, first, index2, second

    texels: list[_RGBA] = []
    for texel in range(16):
        low, high = ends[2 * shape[texel]], ends[2 * shape[texel] + 1]
        weight = _BC_WEIGHTS[colour_width][colour_index[texel]]
        value = [_mix(low[channel], high[channel], weight) for channel in range(3)]
        # With no second stream alpha rides the colour weight, which is right
        # for the modes that store one and harmless for those that do not: an
        # absent alpha endpoint is 255 at both ends.
        value.append(_mix(low[3], high[3], weight if alpha_index is None else _BC_WEIGHTS[alpha_width][alpha_index[texel]]))
        if rotation:  # modes 4 and 5 may have swapped a colour channel with alpha
            value[rotation - 1], value[3] = value[3], value[rotation - 1]
        texels.append((value[0], value[1], value[2], value[3]))
    return tuple(texels)


def _decode_bc7_texel(block: bytes) -> _RGBA | None:
    """Texel zero of one BC7 block, or None for the undefined all-zero block.

    An undefined block has no colour to report. Whole-image decoding fills it
    with a transparent hole, which is a reasonable pixel; an *average* taken
    from it would be a number the texture never said, so this says nothing.
    """

    texels = decode_bc7_block(block)
    return None if texels is _BC7_UNDEFINED else texels[0]


def _decode_565(value: int) -> tuple[int, int, int]:
    red, green, blue = (value >> 11) & 0x1F, (value >> 5) & 0x3F, value & 0x1F
    return (red << 3) | (red >> 2), (green << 2) | (green >> 4), (blue << 3) | (blue >> 2)


def _decode_bc1_texel(block: bytes, *, four_colour: bool = False) -> _RGBA:
    """Decode texel (0, 0) of one BC1 colour block.

    `four_colour` is what a BC2 or BC3 block's colour half is: those carry their
    alpha separately, so the punch-through encoding does not apply to them and
    the two endpoints are read in their stored order whatever it is.
    """

    first, second, indices = struct.unpack_from("<HHI", block, 0)
    low, high = _decode_565(first), _decode_565(second)
    index = indices & 3
    if index == 0:
        return (*low, 0xFF)
    if index == 1:
        return (*high, 0xFF)
    if four_colour or first > second:
        third = tuple((2 * low[channel] + high[channel]) // 3 for channel in range(3))
        fourth = tuple((low[channel] + 2 * high[channel]) // 3 for channel in range(3))
        return (*(third if index == 2 else fourth), 0xFF)
    if index == 2:
        return (*tuple((low[channel] + high[channel]) // 2 for channel in range(3)), 0xFF)
    return (0, 0, 0, 0)


def _decode_bc4_value(block: bytes) -> int:
    """The first value of one BC4 block, which is how BC3 stores its alpha."""

    low, high = block[0], block[1]
    index = int.from_bytes(block[2:8], "little") & 7
    if index == 0:
        return low
    if index == 1:
        return high
    if low > high:
        return ((8 - index) * low + (index - 1) * high) // 7
    if index == 6:
        return 0
    if index == 7:
        return 0xFF
    return ((6 - index) * low + (index - 1) * high) // 5


def decode_texel(pixel_format: str, data: bytes) -> _RGBA | None:
    """Decode the first texel of one block, or None for a format left encoded.

    The measurement formats are deliberately not decoded. A normal map's BC5
    pair and an ORM's channels are numbers rather than colours, and returning
    them as one would invite a caller to average them into something that means
    nothing. An unknown format is the same answer for the same reason.
    """

    decoders = {
        "PF_BC7": _decode_bc7_texel,
        "PF_DXT1": _decode_bc1_texel,
        # BC2 and BC3 both carry their alpha ahead of an ordinary colour block.
        "PF_DXT3": lambda block: (*_decode_bc1_texel(block[8:16], four_colour=True)[:3], (block[0] & 0xF) * 0x11),
        "PF_DXT5": lambda block: (*_decode_bc1_texel(block[8:16], four_colour=True)[:3], _decode_bc4_value(block)),
        "PF_B8G8R8A8": lambda block: (block[2], block[1], block[0], block[3]),
        "PF_R8G8B8A8": lambda block: (block[0], block[1], block[2], block[3]),
    }
    decoder = decoders.get(pixel_format)
    if decoder is None or len(data) < mip_byte_length(pixel_format, 1, 1):
        return None
    return decoder(data)


def decode_rgba(pixel_format: str, mip: TextureMip) -> bytearray:
    """Decode one mip into row-major 8-bit RGBA.

    For the callers that need pixels rather than blocks, which so far is the
    item-icon bake alone. Only the formats the UI art is cooked to are handled:
    a surface texture stays compressed all the way to the GPU, so decoding one
    here would be work nobody asked for, and BC5 and BC6H are not colour at all.

    A mip is decoded whole, including the texels a block covers past the edge of
    a size that is not a multiple of four -- those are dropped, not stored.
    """

    if pixel_format in ("PF_B8G8R8A8", "PF_R8G8B8A8"):
        pixels = bytearray(mip.data[:4 * mip.width * mip.height])
        if pixel_format == "PF_B8G8R8A8":
            pixels[0::4], pixels[2::4] = pixels[2::4], pixels[0::4]
        return pixels
    if pixel_format != "PF_BC7":
        raise TextureError(f"cannot decode {pixel_format} to pixels")
    if len(mip.data) < mip_byte_length(pixel_format, mip.width, mip.height):
        raise TextureError(f"{mip.width}x{mip.height} BC7 mip is short of its block count")

    pixels = bytearray(4 * mip.width * mip.height)
    columns = max(1, (mip.width + 3) // 4)
    for block_index in range(columns * max(1, (mip.height + 3) // 4)):
        texels = decode_bc7_block(mip.data[16 * block_index:16 * block_index + 16])
        left, top = 4 * (block_index % columns), 4 * (block_index // columns)
        for row in range(min(4, mip.height - top)):
            at = 4 * ((top + row) * mip.width + left)
            for column in range(min(4, mip.width - left)):
                pixels[at:at + 4] = bytes(texels[4 * row + column])
                at += 4
    return pixels


def average_color(texture: Texture) -> _RGBA | None:
    """The texture's own average colour, or None when it does not ship one.

    This is the bottom of the cooked mip chain rather than a mean computed here:
    the cooker already box-filtered the whole image down to one texel, and that
    texel is exactly the average -- in the same 0-255 display space the game's
    colour picker works in.

    None is the answer whenever the chain does not reach a single texel, which
    is what the handful of single-mip UI and noise textures look like. Those are
    the ones where texel zero would be a corner of the image rather than its
    average, so a number is worse than nothing.

    A cube has no single average either: its bottom mip is six texels, one per
    face, and the six are exactly the directions that differ. `slices` is what
    says so, rather than the length check below happening to fail.
    """

    if len(texture.mips) < 2 or texture.slices != 1:
        return None
    smallest = texture.mips[-1]
    if len(smallest.data) != mip_byte_length(texture.pixel_format, 1, 1):
        return None
    return decode_texel(texture.pixel_format, smallest.data)


def _find_platform_data(uexp: bytes, start: int) -> tuple[int, str]:
    """Return the offset of SizeX and the pixel format name."""

    match = _PIXEL_FORMAT.search(uexp, start)
    if match is None:
        raise TextureError("no PF_* pixel format string in the texture export")
    name = match.group()[:-1].decode("ascii")
    # The FString is preceded by its length, and that by SizeX, SizeY, NumSlices.
    length_at = match.start() - 4
    if struct.unpack_from("<i", uexp, length_at)[0] != len(name) + 1:
        raise TextureError("pixel format string is not preceded by its length")
    return length_at - 12, name


def read_texture(package: Package, bulk: bytes = b"") -> Texture:
    """Decode one cooked `Texture2D` or `TextureCube` into its compressed mips."""

    exports = [export for name in TEXTURE_CLASSES for export in package.exports_of_class(name)]
    if len(exports) != 1:
        raise TextureError(f"expected exactly one texture export, found {len(exports)}")
    export = exports[0]
    reader = package.export_body(export)
    read_properties(reader, package)

    start, pixel_format = _find_platform_data(package.uexp, reader.offset)
    reader.offset = start
    width = reader.i32("texture width")
    height = reader.i32("texture height")
    # `NumSlices` shares its word with cook-time flags -- a cube arrives as
    # 0x80000006 rather than 6 -- so only the count is read out of it. One slice
    # for a plain texture, six for a cube, and nothing else is expected here.
    slices = reader.i32("slice count") & PACKED_SLICE_MASK
    if slices not in (1, CUBE_FACES):
        raise TextureError(f"texture declares {slices} slices, which is neither a plane nor a cube")
    reader.string("pixel format")
    if not 0 < width <= MAX_TEXTURE_SIZE or not 0 < height <= MAX_TEXTURE_SIZE:
        raise TextureError(f"texture dimensions {width}x{height} are out of range")
    reader.i32("first mip to serialize")
    mip_count = reader.i32("mip count")
    if not 0 < mip_count <= MAX_MIPS:
        raise TextureError(f"mip count {mip_count} is out of range")

    # Offsets of separately stored payloads are written relative to the whole
    # serialized package, which is the header plus the .uexp minus the four-byte
    # package tag that closes it.
    bulk_base = package.summary.total_header_size + len(package.uexp) - 4

    mips: list[TextureMip] = []
    out_of_line = 0
    for index in range(mip_count):
        # One fixed word precedes the flags in this cook; its meaning was not
        # recovered, but everything after it is checked against the arithmetic
        # below, so a wrong stride cannot survive.
        reader.i32(f"mip[{index}] leading word")
        flags = reader.i32(f"mip[{index}] bulk flags")
        wide = bool(flags & BULKDATA_SIZE_64_BIT)
        element_count = reader.i64(f"mip[{index}] elements") if wide else reader.i32(f"mip[{index}] elements")
        size_on_disk = reader.i64(f"mip[{index}] size on disk") if wide else reader.i32(f"mip[{index}] size on disk")
        offset_in_file = reader.i64(f"mip[{index}] offset")
        separate = bool(flags & BULKDATA_PAYLOAD_IN_SEPERATE_FILE)
        if separate:
            start = offset_in_file + bulk_base
            if start < 0 or start + size_on_disk > len(bulk):
                raise TextureError(f"mip[{index}] lies outside the .ubulk payload")
            data = bulk[start : start + size_on_disk]
            out_of_line += size_on_disk
        else:
            data = reader.take(size_on_disk, f"mip[{index}] inline data")
        mip_width = reader.i32(f"mip[{index}] width")
        mip_height = reader.i32(f"mip[{index}] height")
        reader.i32(f"mip[{index}] depth")
        expected = mip_byte_length(pixel_format, mip_width, mip_height) * slices
        if size_on_disk != expected or element_count != expected:
            raise TextureError(
                f"mip[{index}] is {size_on_disk} bytes, {mip_width}x{mip_height} {pixel_format} "
                f"x{slices} needs {expected}"
            )
        mips.append(TextureMip(width=mip_width, height=mip_height, data=data))

    if mips[0].width != width or mips[0].height != height:
        raise TextureError("the largest mip disagrees with the texture's own dimensions")
    if bulk and out_of_line != len(bulk):
        raise TextureError(f"out-of-line mips total {out_of_line} bytes, .ubulk holds {len(bulk)}")
    return Texture(
        name=export.object_name,
        width=width,
        height=height,
        pixel_format=pixel_format,
        mips=tuple(mips),
        slices=slices,
    )


def load_texture(resolver: PackageResolver, object_path: str) -> Texture:
    """Read a texture together with the `.ubulk` its mips may live in."""

    base = resolver.resolve(object_path)
    bulk_path = base.with_suffix(".ubulk")
    bulk = bulk_path.read_bytes() if bulk_path.is_file() else b""
    return read_texture(resolver.load(object_path), bulk)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("paks", type=Path, help="extracted pak root")
    parser.add_argument("--texture", action="append", help="texture object paths to read")
    parser.add_argument("--from-assets", type=Path, help="read every diffuse in this assets-v1.json")
    return parser


def main(argv: list[str] | None = None) -> int:
    arguments = _build_parser().parse_args(argv)
    resolver = PackageResolver(arguments.paks)
    paths = list(arguments.texture or ())
    if arguments.from_assets:
        document = json.loads(arguments.from_assets.read_text(encoding="utf-8"))
        paths.extend(sorted({part["diffuse"] for item in document["items"] for part in item["parts"] if part["diffuse"]}))
    failures: list[tuple[str, str]] = []
    formats: dict[str, int] = {}
    total = 0
    for path in paths:
        try:
            texture = load_texture(resolver, path)
        except (UAssetError, OSError) as exc:
            failures.append((path, str(exc)))
            continue
        formats[texture.pixel_format] = formats.get(texture.pixel_format, 0) + 1
        total += sum(len(mip.data) for mip in texture.mips)
        if arguments.texture:
            print(json.dumps(texture.as_json(), ensure_ascii=False))
    print(f"read {len(paths) - len(failures)}/{len(paths)} textures, {total} bytes, formats {formats}")
    for path, message in failures[:20]:
        print(f"  failed {path}: {message}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
