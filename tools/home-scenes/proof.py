"""Check the saved scenes and project the decoded monitor back onto its aperture."""
import json
import os
import sys
from math import atan2, degrees, hypot
from pathlib import Path

import bpy
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from rooms.lab import ARCHIVE, ROOM, HEIGHT, build
from standards import HERE, ROOT, ROOMS, activate, camera_info, depths, graph, illuminate, matrix, project, projected_anchors


def cinema_review(scene, anchors):
    objects = scene.objects

    def points(obj):
        transform = matrix(obj)
        return [transform @ v.co for v in obj.data.vertices]

    def centre_point(obj):
        # The T-bar's origin is at the end of its shaft.
        return sum(points(obj), Vector()) / len(obj.data.vertices)

    screen = points(next(o for o in objects if o.get("bounce")))
    centre = sum(screen, Vector()) / 4
    height = max(v.z for v in screen) - min(v.z for v in screen)
    width = max(v.x for v in screen) - min(v.x for v in screen)
    assert abs(width / height - 16/9) < .00001
    lens = matrix(objects["物镜 · 前镜"])
    start = lens.translation
    axis = lens.col[2].xyz.normalized()
    yaw = degrees(atan2(axis.x, axis.y))
    pitch = degrees(atan2(axis.z, hypot(axis.x, axis.y)))
    assert abs(yaw) <= 25 and abs(pitch) <= 5
    assert abs(start.z - centre.z) <= height/6
    assert abs(project(scene, start)[1] - project(scene, centre)[1]) <= .03
    assert (axis - (centre-start).normalized()).length < .00001
    assert (axis - matrix(objects["放映 · 俯仰座"]).col[1].xyz.normalized()).length < .00001

    # Survey the saved, closed volume and the real emitter, independently of
    # the anchor helper. A cone or a rectangle at the wrong depth must fail.
    shaft = objects["放映 · 四棱锥"]
    apex, *base = points(shaft)
    lamp = next(o for o in objects if o.get("beam") and o.type == 'LIGHT')
    assert (start-apex).length < .00001 and (matrix(lamp).translation-apex).length < .00001
    assert len(base) == len(screen) == 4 and sorted(len(p.vertices) for p in shaft.data.polygons) == [3,3,3,3,4]
    x, y, w, h = anchors["screen"]
    errors = []
    for corner, (u, v) in zip(screen, ((x, y+h), (x+w, y+h), (x+w, y), (x, y))):
        target = min(base, key=lambda p: (p-corner).length)
        assert (target-corner).length < .00001
        px, py = project(scene, target)
        errors.append(hypot(px-u, py-v))
    assert max(errors) <= .01
    slab = points(objects["放映台 · 地台"])
    assert abs(min(p.z for p in slab)) < .0001 and max(p.z for p in slab) > .20
    assert abs(max(p.z for p in slab) - min(p.z for p in points(objects["放映台 · 水泥台基"]))) < .0001
    assert any(o.name.startswith("放映台 · 踏步灯") and not o.hide_render for o in objects)
    for key, (cx, cy, rx, ry) in zip(("supply", "takeup"), anchors["reels"]):
        u, v = zip(*(project(scene, p) for p in points(objects["冲片 · " + key])))
        bounds = (min(u), max(u), min(v), max(v))
        assert all(abs(a-b) < .00001 for a, b in zip(bounds, (cx-rx, cx+rx, cy-ry, cy+ry)))

    top = max(p.z for p in points(objects["操作台 · 台面"]))
    assert .74 <= top <= .82
    decks = [o for o in objects if o.name.startswith("调色 · 操作面")]
    assert len(decks) == 3 and all(matrix(o).col[2].y < -.3 for o in decks)
    controls = [o for o in objects if o.name.startswith(("调色 · 轨迹球 ", "调色 · 编码器", "调色 · 快捷键"))]
    balls = [objects["调色 · 轨迹球 " + mode] for mode in ("LIFT", "GAMMA", "GAIN", "OFFSET")]
    assert set(balls) == {o for o in controls if o.name.startswith("调色 · 轨迹球 ")}
    # In the camera view the T-bar and jog wheel flank all four balls.
    handle, wheel = objects["调色 · T 杆"], objects["调色 · 搜索轮"]
    positions = [project(scene, centre_point(o))[0] for o in (handle, *balls, wheel)]
    assert all(a < b for a, b in zip(positions, positions[1:]))
    lcds = [o for o in objects if o.name.startswith("调色显示 · ")]
    assert len(lcds) == 7
    for obj in lcds:
        assert min(project(scene, p)[1] for p in points(obj)) > y+h
        tex = next(n for n in obj.active_material.node_tree.nodes if n.type == 'TEX_IMAGE')
        assert tex.image.packed_file and tex.image.size[0] >= 512
    # A clear bounding band alone would still pass with a reference monitor
    # in front of the balls. Test the first surface on each centre ray.
    camera = matrix(scene.camera).translation
    for obj in [handle, *balls, objects["调色 · 搜索轮盖"], *lcds]:
        direction = centre_point(obj) - camera
        hit, _, _, _, visible, _ = scene.ray_cast(graph(), camera, direction.normalized())
        assert hit and visible == obj, (obj.name, visible)
    band = [project(scene, p)[1] for obj in [*decks, *controls, handle, wheel, *lcds] for p in points(obj)]
    assert .54 <= min(band) <= .57 and .65 <= max(band) <= .68
    print("CINEMA", "lens", start, "screen", centre, "size", width, height, "pitch", pitch,
          "yaw", yaw, "lens uv", project(scene, start), "corner error", max(errors),
          "desk", top, "controls", min(band), max(band), flush=True)


def check_saved():
    home = HERE / "build/staging/home" if os.getenv("HOME_SCENES_STAGE") == "1" else ROOT / "apps/web/public/home"
    manifest = json.loads((home / "scenes.json").read_text())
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
        assert depths(scene, room) == record["depth"], (room, depths(scene, room))
        if room == "cinema":
            cinema_review(scene, record["anchors"])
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
