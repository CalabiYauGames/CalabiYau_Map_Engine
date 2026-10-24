from __future__ import annotations

from types import SimpleNamespace

import pytest

from tools import bake_ugc_material_metadata as metadata
from tools import ue_material
from tools.ue_package import PropertyTag, UAssetError


CHILD = "/Game/Test/MI_Snow.MI_Snow"
PARENT = "/Game/Test/MI_Atom.MI_Atom"


def tag(value):
    return PropertyTag("", "", "", value)


def switches(value: bool, override: bool = True):
    return tag({
        "StaticSwitchParameters": tag([{
            "ParameterInfo": tag({"Name": tag("IsAlphaEmissive")}),
            "Value": tag(value),
            "bOverride": tag(override),
        }]),
    })


def resolver(monkeypatch, child_properties=None, parent_properties=None, parameters=None):
    state = {"StateId": tag(ue_material.UGC_BASE_STATE_ID)}
    properties = {
        CHILD: child_properties or {},
        PARENT: parent_properties or {},
        ue_material.UGC_BASE_MASTER: state,
    }
    packages = {
        path: SimpleNamespace(
            exports=[object()],
            export_class_name=lambda _: "Material",
            properties_of=lambda _, values=values: values,
        )
        for path, values in properties.items()
    }
    monkeypatch.setattr(ue_material, "material_ancestry", lambda *_: tuple(properties))
    monkeypatch.setattr(ue_material, "read_material_parameters", lambda *_: parameters or {
        "scalars": {}, "vectors": {}, "textures": {},
    })
    return SimpleNamespace(load=lambda path: packages[path]), state


def test_alpha_emissive_is_enabled_by_static_switch_not_e_parameter_presence(monkeypatch):
    values = {"scalars": {"E_Level": 0.3}, "vectors": {"E_Color": (1, 1, 1, 1)}, "textures": {}}
    source, _ = resolver(monkeypatch, parameters=values)
    result = ue_material.read_ugc_base_material(source, CHILD)
    assert result == {
        "dyeColor": [1, 1, 1], "dyeMask": "orm-alpha",
        "emissive": None, "selectionColor": [0, 0, 0, 0],
    }

    source, _ = resolver(monkeypatch, {"StaticParameters": switches(True)}, parameters=values)
    assert ue_material.read_ugc_base_material(source, CHILD)["emissive"] == {
        "color": [1, 1, 1, 1], "intensity": 0.3,
    }


def test_child_static_override_wins_and_inactive_override_does_not(monkeypatch):
    source, _ = resolver(
        monkeypatch,
        {"StaticParameters": switches(False)},
        {"StaticParameters": switches(True)},
    )
    assert ue_material.read_ugc_base_material(source, CHILD)["emissive"] is None
    source, _ = resolver(
        monkeypatch,
        {"StaticParameters": switches(False, False)},
        {"StaticParameters": switches(True)},
    )
    assert ue_material.read_ugc_base_material(source, CHILD)["emissive"] == {
        "color": [0, 0, 0, 0], "intensity": 1,
    }


def test_preserves_linear_parameters_outside_unit_range(monkeypatch):
    source, _ = resolver(monkeypatch, {"StaticParameters": switches(True)}, parameters={
        "scalars": {"E_Level": 100},
        "vectors": {"Diffuse_Color": (2, -1, 3, 0), "E_Color": (4, 5, 6, 0.5)},
        "textures": {},
    })
    result = ue_material.read_ugc_base_material(source, CHILD)
    assert result["dyeColor"] == [2, -1, 3]
    assert result["emissive"] == {"color": [4, 5, 6, 0.5], "intensity": 100}


def test_rejects_unverified_master_revision_and_excludes_translucency(monkeypatch):
    source, state = resolver(monkeypatch)
    state["StateId"] = tag(bytes(16))
    with pytest.raises(UAssetError, match="compiled shader"):
        ue_material.read_ugc_base_material(source, CHILD)
    assert ue_material.read_ugc_base_material(source, CHILD, "BLEND_Translucent") is None


def test_canonicalizes_real_pak_mounts_and_object_mounts():
    assert metadata.mounted_member("../../../PM/", "Plugins/UGC/Content/Material/M_UGCBase.uexp") == (
        "PM/Plugins/UGC/Content/Material/M_UGCBase.uexp"
    )
    assert metadata.mounted_member("../../../PM/Content/PaperMan/", "PMUGC/MaterialBase/M.uexp") == (
        "PM/Content/PaperMan/PMUGC/MaterialBase/M.uexp"
    )
    assert metadata.package_member(ue_material.UGC_BASE_MASTER) == "PM/Plugins/UGC/Content/Material/M_UGCBase"


def test_refresh_preserves_geometry_and_reads_each_material_once(monkeypatch):
    baked = {
        "dyeColor": [1, 1, 1], "dyeMask": "orm-alpha",
        "emissive": {"color": [1, 1, 1, 1], "intensity": 0.3},
        "selectionColor": [0, 0, 0, 0],
    }
    calls = []

    def read_material(source, path):
        calls.append(path)
        return SimpleNamespace(blend_mode="BLEND_Opaque")

    monkeypatch.setattr(metadata, "read_material", read_material)
    monkeypatch.setattr(metadata, "read_ugc_base_material", lambda *_: baked)
    document = {
        "schemaVersion": 9,
        "meshes": [{"path": "geometry.bin", "bytes": 100}],
        "items": [{
            "id": 121,
            "parts": [
                {"material": CHILD, "assetKey": "first", "location": [1, 2, 3]},
                {"material": CHILD, "assetKey": "second"},
                {"material": "", "assetKey": "placeholder"},
            ],
        }],
    }
    assert metadata.refresh_metadata(document, object()) == {
        "materials": 1, "ugcBaseParts": 2, "alphaEmissiveParts": 2,
    }
    assert calls == [CHILD]
    assert document["schemaVersion"] == 10
    assert document["meshes"] == [{"path": "geometry.bin", "bytes": 100}]
    assert document["items"][0]["parts"][0] == {
        "material": CHILD, "assetKey": "first", "location": [1, 2, 3], "ugcBase": baked,
    }
    assert document["items"][0]["parts"][2]["ugcBase"] is None
