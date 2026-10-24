#!/usr/bin/env python3
"""Refresh verified UGC material metadata without rebaking geometry or textures.

Run from Map_Engine with ``python -m tools.bake_ugc_material_metadata``.
The Pak reader is resolved from CALABIYAU_ROOT or the enclosing workspace,
using the same adapter as the full asset baker.
"""

from __future__ import annotations

import argparse
import io
import json
from pathlib import Path, PurePosixPath
from typing import Any

try:
    from .map_baker.parser_adapter import canonical_pak_module
    from .ue_material import read_material, read_ugc_base_material
    from .ue_package import (
        Package,
        UAssetError,
        read_exports,
        read_imports,
        read_name_table,
        read_summary,
    )
except ImportError:
    from map_baker.parser_adapter import canonical_pak_module
    from ue_material import read_material, read_ugc_base_material
    from ue_package import (
        Package,
        UAssetError,
        read_exports,
        read_imports,
        read_name_table,
        read_summary,
    )


def mounted_member(mount: str, member: str) -> str:
    parts = PurePosixPath(mount.replace("\\", "/"), member.replace("\\", "/")).parts
    return "/".join(part for part in parts if part not in (".", "..", "/"))


def package_member(object_path: str) -> str:
    package = object_path.partition(".")[0]
    mount, _, relative = package.lstrip("/").partition("/")
    if mount == "Game":
        return f"PM/Content/{relative}"
    if mount == "Engine":
        return f"Engine/Content/{relative}"
    return f"PM/Plugins/{mount}/Content/{relative}"


class PakMaterialResolver:
    """Read material packages directly from verified Pak indexes and payloads."""

    def __init__(self, directory: Path) -> None:
        pak_module = canonical_pak_module()
        self.members: dict[str, tuple[Any, Any]] = {}
        self.packages: dict[str, Package] = {}
        paths = list(directory.glob("*.pak"))
        if not paths:
            raise UAssetError(f"No Pak files found under {directory}")
        # Unreal mounts numbered _P patch archives after their base archives.
        paths.sort(key=lambda path: (path.stem.endswith("_P"), path.name))
        for path in paths:
            archive = pak_module.PakArchive(path)
            for entry in archive.entries:
                name = mounted_member(archive.mount_point, entry.filename)
                basename = PurePosixPath(name).name
                material_path = "material" in name.lower() or basename.startswith(
                    ("M_", "MI_", "mat_", "Mat_")
                )
                if not name.endswith((".uasset", ".uexp")) or not material_path:
                    continue
                old = self.members.get(name)
                if old is not None and not path.stem.endswith("_P") and old[1].sha1 != entry.sha1:
                    raise UAssetError(f"Ambiguous base Pak material: {name}")
                self.members[name] = (archive, entry)
            # Retain only material entries to bound index memory.
            archive.entries = ()

    def read_member(self, member: str) -> bytes:
        found = self.members.get(member)
        if found is None or found[1].deleted:
            raise UAssetError(f"Cooked material member is missing: {member}")
        archive, entry = found
        output = io.BytesIO()
        with archive.path.open("rb") as source:
            archive.extract_entry(source, entry, output)
        return output.getvalue()

    def load(self, object_path: str) -> Package:
        member = package_member(object_path)
        existing = self.packages.get(member)
        if existing is not None:
            return existing
        uasset = self.read_member(f"{member}.uasset")
        uexp = self.read_member(f"{member}.uexp")
        summary = read_summary(uasset)
        names = read_name_table(uasset, summary)
        package = Package(
            path=Path(member),
            summary=summary,
            names=names,
            imports=read_imports(uasset, summary, names),
            exports=read_exports(uasset, summary, names),
            uexp=uexp,
        )
        self.packages[member] = package
        return package


def refresh_metadata(document: dict[str, Any], resolver: Any) -> dict[str, int]:
    updated = 0
    emissive = 0
    seen: dict[str, dict[str, Any] | None] = {}
    for item in document["items"]:
        for part in item["parts"]:
            material = part["material"]
            if material and material not in seen:
                summary = read_material(resolver, material)
                seen[material] = read_ugc_base_material(resolver, material, summary.blend_mode)
            metadata = seen.get(material)
            part["ugcBase"] = metadata
            if metadata is not None:
                updated += 1
                emissive += int(metadata["emissive"] is not None)
    document["schemaVersion"] = 10
    return {"materials": len(seen), "ugcBaseParts": updated, "alphaEmissiveParts": emissive}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--paks", type=Path, required=True)
    parser.add_argument("--asset-map", type=Path, required=True)
    arguments = parser.parse_args()
    document = json.loads(arguments.asset_map.read_text(encoding="utf-8"))
    result = refresh_metadata(document, PakMaterialResolver(arguments.paks))
    arguments.asset_map.write_text(
        json.dumps(document, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(json.dumps(result))


if __name__ == "__main__":
    main()
