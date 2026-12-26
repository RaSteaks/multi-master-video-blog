"""Run with Blender -b docs/blog.blend --python-exit-code 1 --python ... -- --room gallery."""
import argparse
import importlib
import json
import shutil
import sys
import time
from pathlib import Path

import bpy

sys.path.insert(0, str(Path(__file__).resolve().parent))
from standards import HERE, ROOT, ROOMS, activate, camera_info, configure, depths, devices, graph, illuminate, projected_anchors

RETAKE_SOURCE = ROOT / "docs/blog.pre-cinema-rebuild.blend"
PHYSICS_SOURCE = ROOT / "docs/blog.pre-physics.blend"
INTERIORS_SOURCE = ROOT / "docs/blog.pre-interiors.blend"


def prepare(scene, room):
    if Path(bpy.data.filepath) == INTERIORS_SOURCE:
        # Reuse the surveyed rooms, including the packed artwork and the
        # registered monitor. A draft must never mutate either source file.
        importlib.import_module("rooms." + room).dress(scene)
        scene["interiors"] = True
        graph().update()
        illuminate(scene, -1)
        return
    if room == "lab":
        from rooms.lab import ROOM, build
        if ROOM not in scene.collection.children:
            build(scene)
        return
    if Path(bpy.data.filepath) == PHYSICS_SOURCE:
        # Migrate only identified props. Rebuilding from the earliest
        # source would discard the later optics archive and packed artwork.
        importlib.import_module("rooms." + room).refit(scene)
        graph().update()
        illuminate(scene, -1)
        return
    retake = room in ("cinema", "journal") and Path(bpy.data.filepath) == RETAKE_SOURCE
    if "states" not in scene or retake:
        configure(scene, room)
        module = importlib.import_module("rooms." + room)
        module.build(scene)
        graph().update()
        # Hide retired props in the viewport too.
        for obj in scene.objects:
            if obj.hide_render and obj.type == 'MESH' and "anchor" not in obj:
                obj.hide_set(True)
        illuminate(scene, -1)


def save_refit(source):
    if Path(bpy.data.filepath) != source:
        raise ValueError(f"Use {source.name} as the input for this refit")
    # Review the new set before promoting it. Saving under docs preserves
    # the original relative asset paths, including any unpacked textures.
    master = ROOT / ("docs/blog.interiors.blend" if source == INTERIORS_SOURCE else "docs/blog.blend")
    import physics
    manifest = json.loads((ROOT / "apps/web/public/home/scenes.json").read_text())
    for room in ROOMS:
        scene = activate(room)
        prepare(scene, room)
        record = manifest[room]
        assert camera_info(scene) == record["camera"] and list(scene["states"]) == record["states"]
        assert projected_anchors(scene) == record["anchors"] and depths(scene, room) == record["depth"]
        physics.survey(room)
    if physics.failures:
        raise RuntimeError("Failed: " + ", ".join(physics.failures))
    activate("gallery")
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(master), compress=True, check_existing=False)


def save_retake():
    if Path(bpy.data.filepath) != RETAKE_SOURCE:
        raise ValueError("Use docs/blog.pre-cinema-rebuild.blend as the input for --retake")
    for room in ("cinema", "journal"):
        prepare(activate(room), room)
    activate("gallery")
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(ROOT / "docs/blog.blend"), compress=True, check_existing=False)


def save_lab():
    from rooms.lab import build
    # The shot is derived from the author's multi-room file. Keep their master
    # and any open Blender session independent of these generated dailies.
    path = HERE / "build" / "lab-monitor.blend"
    if Path(bpy.data.filepath) != ROOT / "docs/blog.blend":
        raise ValueError("Build 04 from docs/blog.blend")
    path.parent.mkdir(parents=True, exist_ok=True)
    build(activate("lab"))
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(path), compress=True, check_existing=False)


def save_all():
    path = ROOT / "docs/blog.blend"
    backup = path.with_name("blog.pre-relight.blend")
    source = Path(bpy.data.filepath)
    if source not in (path, backup) or any("states" in s for s in bpy.data.scenes):
        raise ValueError("Use the unmodified source file for --prepare")
    if not backup.exists():
        shutil.copy2(path, backup)
    elif source != backup:
        raise ValueError("Backup exists. Open blog.pre-relight.blend to rebuild explicitly.")
    for room in ROOMS:
        prepare(activate(room), room)
    activate("gallery")
    # This checkout already has an author's blog.blend1. Never rotate it.
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(path), compress=True, check_existing=False)


def bounce(scene):
    illuminate(scene, None)
    # Preserve the emitter's silhouette in black. Hiding it from the camera
    # would let the illuminated wall behind the print leak into the mask.
    obj = next(o for o in scene.objects if o.get("bounce"))
    mat = bpy.data.materials.new("测光 · 单独白场")
    mat.use_nodes = True
    tree = mat.node_tree
    emission = tree.nodes.new('ShaderNodeEmission')
    path = tree.nodes.new('ShaderNodeLightPath')
    switch = tree.nodes.new('ShaderNodeMixRGB')
    switch.inputs[1].default_value = (1, 1, 1, 1)
    switch.inputs[2].default_value = (0, 0, 0, 1)
    tree.links.new(path.outputs['Is Camera Ray'], switch.inputs[0])
    tree.links.new(switch.outputs[0], emission.inputs[0])
    tree.links.new(emission.outputs[0], next(n for n in tree.nodes if n.type == 'OUTPUT_MATERIAL').inputs[0])
    obj.active_material = mat
    scene.view_settings.look = 'None'
    scene.view_settings.view_transform = 'Raw'
    scene.render.image_settings.color_mode = 'BW'
    scene.render.dither_intensity = 0


def render(args):
    room = args.room
    scene = activate(room)
    prepare(scene, room)
    devices(scene)
    if args.quality == "draft":
        scene.render.resolution_percentage = 30
        scene.cycles.samples = 8
        scene.cycles.adaptive_min_samples = 4
        scene.render.image_settings.color_depth = '8'
    out = HERE / "build" / args.quality / room
    out.mkdir(parents=True, exist_ok=True)
    states = list(scene["states"])
    foreground = [o for o in scene.objects if "foreground" in o]
    layer = foreground[0]["foreground"] if foreground else None
    beam = [o for o in scene.objects if "beam" in o]
    solids = [o for o in scene.objects if o.type in ('MESH', 'CURVE', 'FONT') and not o.hide_render]
    layers = {"back": {state: state for state in states}}
    if layer:
        layers[layer] = {state: f"{state}-{layer}" for state in states}
    if beam:
        layers["beam"] = "shaft"
    masks = {"bounce": "bounce"} if any("bounce" in obj for obj in scene.objects) else {}
    meta = dict(size=[int(n * scene.render.resolution_percentage / 100)
                      for n in (scene.render.resolution_x, scene.render.resolution_y)],
                states=states, camera=camera_info(scene), anchors=projected_anchors(scene),
                depth=depths(scene, room), layers=layers, masks=masks)
    if room == "lab":
        from rooms.lab import export_monitor
        export_monitor(scene, out)
    times = {}
    if args.only and args.quality == "final":
        # Check registration before overwriting any of the retained set.
        if json.loads((out / "scene.json").read_text()) != meta:
            raise ValueError(f"{room} registration changed, render the entire room")
        times = json.loads((out / "seconds.json").read_text())
        unknown = set(args.only) - times.keys()
        if unknown:
            raise ValueError(f"Unknown {room} layers: {unknown}")

    def shoot(stem):
        if args.only and stem not in args.only:
            return
        start = time.monotonic()
        scene.render.filepath = str(out / (stem + ".png"))
        print("SHOOT", stem, scene.cycles.device, flush=True)
        bpy.ops.render.render(write_still=True, scene=scene.name)
        times[stem] = round(time.monotonic() - start, 2)
        print("FINISH", stem, times[stem], flush=True)

    for obj in beam:
        obj.hide_render = True
    for i, state in enumerate(states):
        illuminate(scene, i)
        scene.render.film_transparent = False
        for obj in foreground:
            obj.visible_camera = False
        shoot(state)
        if layer:
            stem = layers[layer][state]
            if not args.only or stem in args.only:
                scene.render.film_transparent = True
                for obj in foreground:
                    obj.visible_camera = True
                for obj in solids:
                    # Haze already belongs to the back plate. A volume
                    # holdout alone would also scatter across empty alpha.
                    if "atmosphere" in obj:
                        obj.visible_camera = False
                    else:
                        obj.is_holdout = "foreground" not in obj
                shoot(stem)
                for obj in solids:
                    obj.is_holdout = False
                    if "atmosphere" in obj:
                        obj.visible_camera = True
                scene.render.film_transparent = False
    if beam and (not args.only or "shaft" in args.only):
        illuminate(scene, 1)
        scene.world.color = (0, 0, 0)
        for obj in solids:
            obj.visible_camera = False
        for obj in beam:
            obj.hide_render = False
            obj.visible_camera = True
        shoot("shaft")
        for obj in solids:
            obj.visible_camera = True
        for obj in beam:
            obj.hide_render = True
    if masks and (not args.only or "bounce" in args.only):
        for obj in foreground:
            obj.visible_camera = False
        if room == "gallery" and scene.get("interiors"):
            from rooms.gallery import bounce_receivers
            bounce_receivers(scene)
        if room == "cinema":
            from rooms.cinema import bounce_receivers
            bounce_receivers(scene)
        bounce(scene)
        shoot("bounce")
    if not args.only:
        (out / "scene.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n")
    if not args.only or args.quality == "final":
        (out / "seconds.json").write_text(json.dumps(times, indent=2) + "\n")
    print(json.dumps(meta, ensure_ascii=False))


parser = argparse.ArgumentParser()
parser.add_argument("--prepare", action="store_true")
parser.add_argument("--physics", action="store_true", help="Refit the saved rooms from the pre-physics master")
parser.add_argument("--interiors", action="store_true", help="Dress the surveyed rooms from the pre-interiors master")
parser.add_argument("--retake", action="store_true", help="Rebuild 02 and 03 from the pre-cinema backup and save the master")
parser.add_argument("--room", choices=ROOMS)
parser.add_argument("--quality", choices=("draft", "final"), default="draft")
parser.add_argument("--only", nargs="+", help="Render selected stems, retaining the existing room manifest")
args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
if (args.physics or args.interiors) and (args.only or args.prepare or args.retake or args.room or (args.physics and args.interiors)):
    parser.error("Choose a single refit to save all rooms. Use --room separately to render.")
if args.retake and (args.only or args.prepare or args.room):
    parser.error("--retake saves both rooms. Use --room separately to render.")
if args.only and args.prepare:
    parser.error("--only requires --room")
if args.physics or args.interiors:
    save_refit(INTERIORS_SOURCE if args.interiors else PHYSICS_SOURCE)
elif args.retake:
    save_retake()
elif args.prepare and args.room == "lab":
    save_lab()
elif args.prepare and not args.room:
    save_all()
elif args.prepare or not args.room:
    parser.error("Use --room, --prepare or --prepare --room lab")
else:
    render(args)
