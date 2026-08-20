from __future__ import annotations

from pathlib import Path

import pytest

from tools.ugc_asset_map import (
    DIRECT_VISUAL_MESHES,
    RED_CRYSTAL_BLUEPRINT,
    SHARED_CRYSTAL_MESH,
    MeshPlacement,
    build_asset_map,
    parts_by_asset_key,
)
from tools.ugc_item_table import UGCItem


BLUE_CRYSTAL_BLUEPRINT = "/Game/PaperMan/PMUGC/Mosa/Shuijing/SM_Shuijing_blue.SM_Shuijing_blue"


def _crystal(item_id: int, name: str, blueprint: str) -> UGCItem:
    return UGCItem(
        item_id=item_id,
        name=name,
        description="",
        blueprint=blueprint,
        category="FunctionPrefab",
        colorable=True,
        order=item_id,
        max_count=2,
        unlock_type="Official",
    )


def test_faction_crystals_share_the_blue_crystal_geometry(monkeypatch: pytest.MonkeyPatch) -> None:
    placements = tuple(
        MeshPlacement(
            component="PrefabSMComponent",
            mesh=SHARED_CRYSTAL_MESH,
            material="",
            location=(0.0, 0.0, 0.0),
            rotation=(0.0, 0.0, 0.0),
            scale=(1.0, 1.0, 1.0),
            section=section,
        )
        for section in range(2)
    )

    def resolve_blue(*_: object) -> tuple[tuple[MeshPlacement, ...], str]:
        return placements, ""

    def resolve_red(_: object, mesh: str, component: str) -> tuple[MeshPlacement, ...]:
        assert mesh == SHARED_CRYSTAL_MESH
        assert component == "PrefabSMComponent"
        return placements

    monkeypatch.setattr("tools.ugc_asset_map._direct_mesh_placements", resolve_red)
    monkeypatch.setattr("tools.ugc_asset_map.resolve_item_meshes", resolve_blue)
    crystals = build_asset_map(
        Path("."),
        (
            _crystal(156, "阵营水晶", BLUE_CRYSTAL_BLUEPRINT),
            _crystal(157, "红阵营水晶", RED_CRYSTAL_BLUEPRINT),
        ),
    )

    assert [crystal.item_id for crystal in crystals] == [156, 157]
    assert DIRECT_VISUAL_MESHES[RED_CRYSTAL_BLUEPRINT][0] == SHARED_CRYSTAL_MESH
    assert tuple(part.mesh for part in crystals[0].parts) == (SHARED_CRYSTAL_MESH,) * 2
    assert tuple(part.asset_key for part in crystals[0].parts) == tuple(
        part.asset_key for part in crystals[1].parts
    )
    assert len(parts_by_asset_key(crystals)) == 2
    assert all(crystal.inherited_from == "" and crystal.unresolved == "" for crystal in crystals)
