"""Check the saved scenes and project the decoded monitor back onto its aperture."""
import json
import sys
from pathlib import Path

import bpy

sys.path.insert(0, str(Path(__file__).resolve().parent))
from rooms.lab import ARCHIVE, ROOM, HEIGHT, build
from standards import HERE, ROOT, ROOMS, activate, camera_info, graph, illuminate, matrix, project, projected_anchors


def check_saved():
    manifest = json.loads((ROOT / "apps/web/public/home/scenes.json").read_text())
    for room in ROOMS:
        scene = activate(room)
        if room == "lab" and ROOM not in scene.collection.children:
            build(scene)
        record = manifest[room]
        assert list(scene["states"]) == record["states"]
        assert scene.view_settings.view_transform == "Filmic"
        assert scene.view_settings.look == "Medium High Contrast"
        assert [scene.render.resolution_x, scene.render.resolution_y] == record["size"]
        assert scene.cycles.samples == 256 and scene.cycles.use_denoising
        assert scene.cycles.denoiser == 'OPENIMAGEDENOISE'
        assert camera_info(scene) == record["camera"], (room, camera_info(scene))
        assert len(scene.view_layers[0].lightgroups) > 1
        if room == "studio":
            assert all(c.hide_render for c in scene.collection.children_recursive if "3DGS" in c.name)
        if room == "lab":
            assert scene.collection.children[ARCHIVE].hide_render
            assert not scene.collection.children[ROOM].hide_render
        graph().update()
        assert projected_anchors(scene) == record["anchors"], (room, projected_anchors(scene))
        before = {o.name: matrix(o) for o in scene.objects if not o.hide_render}
        for i in range(len(scene["states"])):
            illuminate(scene, i)
            graph().update()
            for name, transform in before.items():
                assert matrix(scene.objects[name]) == transform, (room, name)
        print("REGISTERED", room, len(before), "fixed transforms", flush=True)


def monitor_review():
    scene = activate("lab")
    screen = projected_anchors(scene)["screen"]
    saved = set(scene.objects)
    bpy.ops.import_scene.gltf(filepath=str(HERE / "build/monitor-decoded.glb"))
    imported = set(scene.objects) - saved
    assert {o.name for o in imported} == {"Case", "Controls", "Handles"}
    case = next(o for o in imported if o.name == "Case")
    case.location.z += HEIGHT
    graph().update()
    points = [matrix(case) @ v.co for v in case.data.vertices]
    # The front glass is the nearest surface of the chassis, with a tiny bevel.
    pixels = [project(scene, p) for p in points if p.y < -.006]
    for axis in (0, 1):
        span = [p[axis] for p in pixels]
        assert abs(min(span) - screen[axis]) * scene.render.resolution_x < 1
        assert abs(max(span) - screen[axis] - screen[axis+2]) * scene.render.resolution_x < 1
    print("REGISTERED", "monitor.glb", screen, flush=True)


check_saved()
monitor_review()
