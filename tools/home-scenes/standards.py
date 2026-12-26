"""Shared Blender 3.6 conventions. All coordinates below are in metres."""
from math import atan, degrees, pi
from pathlib import Path

import bpy
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Vector

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SIZE = (2560, 1440)
ROOMS = ("gallery", "cinema", "journal", "lab", "studio")
PAPER = "纸 · 象牙白"
BRASS = "黄铜 · 拉丝"
OAK = "木 · 白橡"
BLACK = "墨黑 · 烤漆"


def activate(room):
    number = f"{ROOMS.index(room) + 1:02d} "
    scene = next(s for s in bpy.data.scenes if s.name.startswith(number))
    bpy.context.window.scene = scene
    graph().update()
    return scene


def graph():
    return bpy.context.evaluated_depsgraph_get()


def matrix(obj):
    return obj.evaluated_get(graph()).matrix_world.copy()


def configure(scene, room):
    camera = scene.camera
    data = camera.data
    camera.animation_data_clear()
    data.sensor_fit = 'HORIZONTAL'
    data.sensor_width = 36
    data.shift_x = data.shift_y = 0
    data.dof.use_dof = False
    if room == "journal":
        data.type = 'ORTHO'
        data.ortho_scale = 4.8
        camera.location = (0, 0, 4.39)
        camera.rotation_euler = (0, 0, 0)
    else:
        data.lens = 35
        camera.location = (0, {"gallery": -7.85, "cinema": -7.42, "studio": -6.95, "lab": -1.4*35/36}[room], 1.55)
        camera.rotation_euler = (pi / 2, 0, 0)
        # With horizontal sensor fit, Blender measures both shifts in image widths.
        data.shift_y = (.46 - .5) * SIZE[1] / SIZE[0]
        if room == "lab":
            data.shift_x = -.139
            data.clip_start = .005
            data.dof.use_dof = True
            data.dof.focus_distance = -camera.location.y
            data.dof.aperture_fstop = 4
            data.dof.aperture_blades = 10
        if room == "studio":
            data.shift_x = -.13
    view = scene.view_settings
    view.view_transform = 'Filmic'
    view.look = 'Medium High Contrast'
    view.exposure = 0
    view.gamma = 1
    scene.render.engine = 'CYCLES'
    scene.render.resolution_x, scene.render.resolution_y = SIZE
    scene.render.pixel_aspect_x = scene.render.pixel_aspect_y = 1
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.use_border = False
    scene.render.use_compositing = False
    scene.render.use_sequencer = False
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_depth = '16'
    scene.render.image_settings.color_mode = 'RGBA'
    scene.render.image_settings.compression = 15
    scene.cycles.seed = 17
    scene.cycles.use_animated_seed = False
    scene.cycles.max_bounces = 6
    scene.cycles.diffuse_bounces = 3
    scene.cycles.glossy_bounces = 3
    scene.cycles.volume_bounces = 1
    scene.cycles.caustics_reflective = False
    scene.cycles.caustics_refractive = False
    scene.cycles.sample_clamp_indirect = 3
    scene.cycles.blur_glossy = 1
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = .023
    scene.cycles.adaptive_min_samples = 16
    scene.cycles.samples = 256
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = 'OPENIMAGEDENOISE'
    scene.cycles.denoising_prefilter = 'ACCURATE'
    # Refresh the background dependency graph after clearing animation.
    camera.update_tag()
    graph().update()


def devices(scene):
    prefs = bpy.context.preferences.addons["cycles"].preferences
    if 'METAL' in [device[0] for device in prefs.get_device_types(bpy.context)]:
        prefs.compute_device_type = 'METAL'
        prefs.get_devices()
        for device in prefs.devices:
            device.use = True
        if any(d.type == 'METAL' for d in prefs.devices):
            scene.cycles.device = 'GPU'
            return
    scene.cycles.device = 'CPU'


def camera_info(scene):
    cam = scene.camera
    data = cam.data
    mat = matrix(cam)
    location = mat.translation
    direction = -mat.col[2].xyz.normalized()
    distance = data.dof.focus_distance if data.dof.use_dof else 1
    target = location + direction * distance

    def playcanvas(p):
        return [round(v, 6) for v in (p.x, p.z, -p.y)]

    info = dict(position=playcanvas(location), target=playcanvas(target),
                height=round(location.z, 4), shift=[round(data.shift_x, 6), round(data.shift_y, 6)])
    if data.type == 'ORTHO':
        return dict(info, type="orthographic", width=round(data.ortho_scale, 4))
    fov = 2 * atan(data.sensor_width * SIZE[1] / (2 * data.lens * SIZE[0]))
    info.update(type="perspective", lens=data.lens, sensor=data.sensor_width, fov=round(degrees(fov), 6))
    if data.dof.use_dof:
        info.update(fStop=round(data.dof.aperture_fstop, 2), focus=round(distance, 6))
    if data.type == 'PERSP':
        horizon = project(scene, location + Vector((0, 10, 0)))[1]
        assert abs(horizon - .46) < .0001
        info.update(horizon=round(horizon, 6))
    return info


def project(scene, point):
    p = world_to_camera_view(scene, scene.camera.evaluated_get(graph()), Vector(point))
    assert p.z > 0, (scene.name, point, matrix(scene.camera), p)
    return p.x, 1 - p.y


def depths(scene, room):
    """Axial distances in metres, not slant distances to off-axis props."""
    camera = matrix(scene.camera).inverted()
    key = {"gallery": "frame0", "cinema": "screen", "journal": "paper", "lab": "screen", "studio": "iris"}[room]
    plane = next(o for o in scene.objects if o.get("anchor") == key and not o.get("retired"))
    point = matrix(plane).translation if plane.type == 'EMPTY' else matrix(plane) @ plane.data.vertices[0].co
    stage = round(-(camera @ point).z, 3)
    # The journal has one flat plate. The lab chassis must move with its glass.
    prop = {"gallery": "悬挑坐板", "cinema": "放映机总成", "studio": "椅垫"}.get(room)
    foreground = round(-(camera @ matrix(scene.objects[prop]).translation).z, 3) if prop else stage
    return dict(stage=stage, foreground=foreground)


def add(name, data, location):
    obj = bpy.data.objects.new(name, data)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = location
    return obj


def mesh(name, vertices, faces, mat, location=(0, 0, 0)):
    data = bpy.data.meshes.new(name)
    data.from_pydata(vertices, [], faces)
    data.update()
    if mat:
        data.materials.append(material(mat))
    return add(name, data, location)


def material(mat):
    return bpy.data.materials[mat] if isinstance(mat, str) else mat


def shader(mat):
    return next(n for n in material(mat).node_tree.nodes if n.type == 'BSDF_PRINCIPLED')


def finish(name, rgb, rough=.5, metal=0, emission=None):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    inputs = shader(mat).inputs
    inputs['Base Color'].default_value = (*rgb, 1)
    inputs['Roughness'].default_value = rough
    inputs['Metallic'].default_value = metal
    if emission:
        inputs['Emission'].default_value = (*emission, 1)
    return mat


def bevel(obj, width):
    modifier = obj.modifiers.new("柔边", 'BEVEL')
    modifier.width = width
    modifier.segments = 3
    modifier.harden_normals = True
    obj.data.use_auto_smooth = True
    return obj


def box(name, center, size, mat, edge=0):
    x, y, z = (v / 2 for v in size)
    verts = [(a, b, c) for c in (-z, z) for a, b in ((-x, -y), (x, -y), (x, y), (-x, y))]
    faces = [(3, 2, 1, 0), (4, 5, 6, 7)] + [(i, (i+1)%4, (i+1)%4+4, i+4) for i in range(4)]
    obj = mesh(name, verts, faces, mat, center)
    return bevel(obj, edge) if edge else obj


def cylinder(name, start, end, radius, mat, edge=0, top=None):
    start, end = Vector(start), Vector(end)
    bpy.ops.mesh.primitive_cone_add(vertices=64, radius1=radius, radius2=radius if top is None else top,
                                  depth=(end-start).length, location=(start+end)/2)
    obj = bpy.context.object
    obj.name = name
    obj.rotation_euler = (end-start).to_track_quat('Z', 'Y').to_euler()
    obj.data.materials.append(material(mat))
    for face in obj.data.polygons:
        face.use_smooth = len(face.vertices) == 4
    return bevel(obj, edge) if edge else obj


def light(name, kind, start, target, rgb):
    data = bpy.data.lights.new(name, kind)
    obj = add(name, data, start)
    obj.rotation_euler = (Vector(target)-Vector(start)).to_track_quat('-Z', 'Y').to_euler()
    data.color = rgb
    return obj


def volume(name, density, color):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    tree = mat.node_tree
    tree.nodes.remove(shader(mat))
    scatter = tree.nodes.new('ShaderNodeVolumeScatter')
    scatter.inputs['Density'].default_value = density
    scatter.inputs['Color'].default_value = (*color, 1)
    tree.links.new(scatter.outputs[0], next(n for n in tree.nodes if n.type == 'OUTPUT_MATERIAL').inputs['Volume'])
    return mat


def anchor(key, points, kind="rect"):
    # A point empty or a non-rendering mesh of actual survey points, never
    # an axis-aligned 3D bounding box around a tilted reel.
    name = "锚点 · " + key
    obj = add(name, None, points[0]) if kind == "point" else mesh(name, points, [], None)
    obj.hide_render = True
    obj.display_type = 'WIRE'
    obj.empty_display_size = .04
    obj["anchor"] = key
    obj["shape"] = kind
    return obj


def face_anchor(key, obj):
    return anchor(key, [matrix(obj) @ v.co for v in obj.data.vertices])


def projected_anchors(scene):
    result = {}
    for obj in scene.objects:
        if "anchor" not in obj or obj.get("retired"):
            continue
        mat = matrix(obj)
        if obj["shape"] == "point":
            values = project(scene, mat.translation)
        else:
            points = [project(scene, mat @ v.co) for v in obj.data.vertices]
            x, y = zip(*points)
            w, h = max(x) - min(x), max(y) - min(y)
            if obj["shape"] == "ellipse":
                values = (min(x) + w/2, min(y) + h/2, w/2, h/2)
            elif obj["shape"] == "pool":
                values = (*points[0], w)
            else:
                values = (min(x), min(y), w, h)
        result[obj["anchor"]] = [round(v, 7) for v in values]
    if "supply" in result:
        result["reels"] = [result.pop("supply"), result.pop("takeup")]
    return result


def power(obj, group, *values):
    """Object-specific wattages (or emission strengths) in scene state order."""
    groups = bpy.context.scene.view_layers[0].lightgroups
    if group not in groups:
        groups.add(name=group)
    obj.lightgroup = group
    obj["power"] = [float(value) for value in values]


def illuminate(scene, index):
    # Also used before the independent white-emitter pass (index=None).
    scene.world.color = scene["sky"][index] if index is not None else (0, 0, 0)
    for obj in scene.objects:
        if "power" in obj and not obj.get("retired"):
            value = obj["power"][index] if index is not None else 0
            if obj.type == 'LIGHT':
                obj.data.energy = value
            else:
                shader(obj.active_material).inputs["Emission Strength"].default_value = value


def print_material(index, negative=False):
    """The source's four packed landscape studies are also used as small prints."""
    name = ("负片" if negative else "相纸") + f" · {index}"
    # The prepared master keeps all four prints but drops unused source mats.
    if name in bpy.data.materials:
        return bpy.data.materials[name]
    mat = material(f"山海习作 · {index}").copy()
    mat.name = name
    inputs = shader(mat).inputs
    inputs["Emission Strength"].default_value = 0
    if negative:
        tree = mat.node_tree
        invert = tree.nodes.new('ShaderNodeInvert')
        tint = tree.nodes.new('ShaderNodeMixRGB')
        tint.blend_type = 'MULTIPLY'
        tint.inputs[0].default_value = 1
        tint.inputs[2].default_value = (.73, .25, .09, 1)
        tree.links.new(inputs['Base Color'].links[0].from_socket, invert.inputs[1])
        tree.links.new(invert.outputs[0], tint.inputs[1])
        tree.links.new(tint.outputs[0], inputs['Base Color'])
    return mat


def print_plane(name, location, width, height, mat, upright=False):
    x, y = width/2, height/2
    obj = mesh(name, [(-x,-y,0), (x,-y,0), (x,y,0), (-x,y,0)], [(0,1,2,3)], mat, location)
    layer = obj.data.uv_layers.new()
    for item, uv in zip(layer.data, ((0, 0), (1, 0), (1, 1), (0, 1))):
        item.uv = uv
    if upright:
        obj.rotation_euler.x = pi/2
    return obj
