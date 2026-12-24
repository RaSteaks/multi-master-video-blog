import json
import re
from math import pi, radians
from random import Random

import bpy
from mathutils import Vector

from standards import (BLACK, BRASS, OAK, PAPER, ROOT, add, anchor, box, finish, graph, material,
                       matrix, mesh, power, print_material, print_plane, shader, volume)

LIB = ROOT / "apps/web/src/lib"


def title(text, center, size, mat):
    curve = bpy.data.curves.new(text, 'FONT')
    curve.body = text
    curve.align_x = 'CENTER'
    curve.align_y = 'CENTER'
    curve.size = size
    curve.materials.append(material(mat))
    obj = add("海报 · 图签", curve, center)
    obj.rotation_euler.x = pi/2


def cie(center):
    # Use the same CIE observer as the site's chromaticity diagram. The
    # triangulated fan is printed on the paper, not an external image.
    source = (LIB / "color-science-data.ts").read_text()
    tables = [json.loads(re.search(r"CIE_1931_" + c + r" = (\[.*?\])", source).group(1)) for c in "XYZ"]
    x, y, z = center
    def point(a, b):
        return (x + (a-.38)*.785, y-.004, z + (b-.46)*.785)

    white = (.3127, .329)
    locus = [(a/(a+b+c), b/(a+b+c)) for a,b,c in zip(*tables) if a+b+c > 1e-6]
    vertices = [point(*white)]
    colors = [(.98, .98, .98, 1)]
    faces = []
    for k in range(1, 13):
        for u, v in locus:
            a = white[0] + k/12*(u-white[0])
            b = white[1] + k/12*(v-white[1])
            c = 1-a-b
            rgb = (3.2406*a - 1.5372*b - .4986*c, -.9689*a + 1.8758*b + .0415*c,
                   .0557*a - .204*b + 1.057*c)
            colors.append(tuple(max(.005, ch/max(rgb)) for ch in rgb) + (1,))
            vertices.append(point(a, b))
        n = len(locus)
        for i in range(n):
            a, b = 1+(k-1)*n+i, 1+(k-1)*n+(i+1)%n
            faces.append((0, b, a) if k == 1 else (a-n, b-n, b, a))
    mat = finish("CIE · 光谱", (1, 1, 1))
    node = mat.node_tree.nodes.new("ShaderNodeVertexColor")
    node.layer_name = "xy"
    mat.node_tree.links.new(node.outputs[0], shader(mat).inputs["Base Color"])
    chart = mesh("CIE 1931 · xy", vertices, faces, mat)
    layer = chart.data.color_attributes.new("xy", 'FLOAT_COLOR', 'POINT')
    for item, color in zip(layer.data, colors):
        item.color = color
    for i in range(9):
        px, _, pz = point(i*.1, i*.1)
        box("CIE · 网格", (px, y-.006, z-.046), (.0012, .0006, .68), "油墨 · 石墨")
        box("CIE · 网格", (x, y-.006, pz), (.64, .0006, .0012), "油墨 · 石墨")
    title("CIE 1931", (x, y-.006, z+.382), .083, BLACK)
    title("x y    /    2 DEG     380 - 780 nm", (x, y-.006, z-.424), .03, BLACK)


def posters(scene):
    frames = sorted([o for o in scene.objects if o.name.startswith("可替换画面")], key=lambda o: o.location.x)
    chart, checker, sheet = frames
    chart.active_material = material(PAPER)
    cie(chart.location)
    checker.active_material = sheet.active_material = material(BLACK)
    x, y, z = checker.location
    patches = re.findall(r'hex: "#([0-9A-Fa-f]{6})"', (LIB / "theme-color.ts").read_text())
    assert len(patches) == 24
    for index, value in enumerate(patches):
        rgb = [int(value[k:k+2], 16) / 255 for k in (0,2,4)]
        ink = finish("色卡 · " + str(index+1), [((v+.055)/1.055)**2.4 for v in rgb])
        box("ColorChecker", (x+(index%6-2.5)*.13, y-.003, z+(1.5-index//6)*.13), (.112, .003, .112), ink)

    prints = [print_material(i) for i in range(1, 5)]
    x, y, z = sheet.location
    for j in range(3):
        h = z + (1-j)*.168
        for i in range(4):
            cx = x + (i-1.5)*.19
            print_plane("联系表 · 35 mm", (cx, y-.004, h), .179, .113, prints[(i+3*j)%4], upright=True)
            title(f"{j*4+i+1:02d}", (cx-.079, y-.004, h-.067), .018, BRASS)
            for k in range(8):
                box("联系表 · 齿孔", (cx+(k-3.5)*.0235, y-.003, h+.068), (.01, .002, .006), PAPER)


def window_material():
    # Keep the predawn component constant. Only the extra daylight varies
    # across a vane, and only for the camera: the bounced fill on the desk
    # and the wall must stay at the original 1.65 in the morning.
    tint = (.75, .86, 1)
    sky = finish("清晨 · 磨砂玻璃", (.48, .54, .64), .82, emission=tint)
    tree = sky.node_tree
    base = tree.nodes.new('ShaderNodeEmission')
    base.inputs['Color'].default_value = (*tint, 1)
    base.inputs['Strength'].default_value = .019
    total = tree.nodes.new('ShaderNodeAddShader')
    tree.links.new(base.outputs[0], total.inputs[0])
    tree.links.new(shader(sky).outputs[0], total.inputs[1])
    tree.links.new(total.outputs[0], next(n for n in tree.nodes if n.type == 'OUTPUT_MATERIAL').inputs[0])

    # Local Y runs down each tilted blade. World Z carries the much
    # slower change from the bright upper sky to the shaded sill.
    local = tree.nodes.new('ShaderNodeSeparateXYZ')
    world = tree.nodes.new('ShaderNodeSeparateXYZ')
    tree.links.new(tree.nodes.new('ShaderNodeTexCoord').outputs['Generated'], local.inputs[0])
    tree.links.new(tree.nodes.new('ShaderNodeNewGeometry').outputs['Position'], world.inputs[0])
    vane = tree.nodes.new('ShaderNodeMapRange')
    vane.interpolation_type = 'SMOOTHSTEP'
    vane.inputs['To Min'].default_value = .02
    vane.inputs['To Max'].default_value = .80
    tree.links.new(local.outputs['Y'], vane.inputs[0])
    height = tree.nodes.new('ShaderNodeMapRange')
    height.inputs['From Max'].default_value = 3.82
    height.inputs['To Min'].default_value = .22
    height.inputs['To Max'].default_value = .88
    tree.links.new(world.outputs['Z'], height.inputs[0])
    exposure = tree.nodes.new('ShaderNodeMath')
    exposure.operation = 'MULTIPLY'
    tree.links.new(vane.outputs[0], exposure.inputs[0])
    tree.links.new(height.outputs[0], exposure.inputs[1])
    view = tree.nodes.new('ShaderNodeMixRGB')
    view.blend_type = 'MULTIPLY'
    view.inputs[1].default_value = (*tint, 1)
    tree.links.new(tree.nodes.new('ShaderNodeLightPath').outputs['Is Camera Ray'], view.inputs[0])
    tree.links.new(exposure.outputs[0], view.inputs[2])
    tree.links.new(view.outputs[0], shader(sky).inputs['Emission'])
    return sky


def build(scene):
    scene.name = "05 简介 · 晨光工作室"
    scene["states"] = ["predawn", "morning"]
    scene["sky"] = [[.004, .009, .021], [.17, .205, .266]]
    objects = scene.objects
    for col in scene.collection.children_recursive:
        if "3DGS" in col.name:
            col.hide_render = True
    for obj in list(objects):
        if obj.name.startswith(("椅背", "椅腿", "椅垫")):
            obj["foreground"] = "chair"
        if obj.name.startswith(("百叶", "窗框", "窗棂", "窗外")):
            obj.hide_render = True
        if obj.name.startswith(("花盆", "茎", "叶")):
            # Keep foliage below the chromaticity diagram's title and plot.
            pivot = Vector((-2.005, .29, .97))
            obj.location = pivot + (obj.location-pivot)*.77
            obj.scale *= .77
    posters(scene)
    # A wide translucent reveal behind the text. The window that actually
    # casts the raking light is on the left return, outside the frame.
    sky = window_material()
    box("天光 · 白橡外框", (-3.83, 1.16, 1.955), (3.18, .15, 3.91), OAK, .016)
    glass = box("天光 · 窗", (-3.83, 1.067, 1.96), (3.026, .016, 3.73), sky)
    power(glass, "天光", 0, 1.65 - .019)
    for i in range(27):
        blade = box("天光 · 闭合百叶", (-3.83, 1.03, .168 + i*.14), (3.026, .16, .009), sky, .002)
        blade.rotation_euler.x = radians(-57)
        power(blade, "天光", 0, 1.65 - .019)
    # The two exposures share all geometry, including the blinds. Only
    # direct sun switches on. Its shadow bands fall on the desk and wall.
    for i in range(25):
        box("侧窗 · 投影百叶", (-5.57, -3.65, 1.355+i*.19), (.157, 4.65, .056), OAK, .005)
    for z in (.2, 7.085):
        box("侧窗 · 遮光", (-5.57, -3.65, z), (.14, 4.65, 2.08), BLACK)

    sun = objects["午后斜阳"]
    sun.name = "晨曦 · 侧窗"
    sun.rotation_euler = Vector((1, .49, -.247)).to_track_quat('-Z', 'Y').to_euler()
    sun.data.angle = radians(.45)
    sun.data.color = (1, .687, .384)
    power(sun, "晨光", 0, 7.4)
    window = objects["窗光.001"]
    window.data.color = (.49, .695, 1)
    power(window, "天光", 5.5, 114)
    fill = objects["漫反射"]
    fill.data.color = (1, .86, .72)
    power(fill, "反射", 0, 86)
    power(objects["阅读灯"], "阅读灯", 0, 0)
    objects["灯盘"].active_material = material(PAPER).copy()
    monitor = objects["预览监视器"]
    monitor.active_material = monitor.active_material.copy()
    power(monitor, "监视器", .016, .18)

    haze = box("晨光 · 体积光尘", (0, -.8, 1.97), (9.2, 3.92, 3.92),
               volume("晨光 · 低密度", .003, (1, .94, .84)))
    haze["atmosphere"] = True
    rng = Random(17)
    verts, faces = [], []
    for i in range(118):
        p = Vector((rng.uniform(-2.3, 3), rng.uniform(-1.45, -.9), rng.uniform(1.22, 3.06)))
        r = rng.uniform(.001, .0031)
        verts.extend([p + Vector(offset) for offset in ((-r, 0, -r), (r, 0, -r), (0, 0, r))])
        faces.append((3*i, 3*i+1, 3*i+2))
    mesh("晨光 · 微尘", verts, faces, PAPER)

    # Project a real point on the back wall, aligned with the optical
    # portal's centre in the reference 16:9 composition.
    graph().update()
    camera = scene.camera
    frame = camera.data.view_frame(scene=scene)
    centre = sum(frame, Vector()) / 4
    direction = matrix(camera).to_quaternion() @ centre
    anchor("iris", [camera.location + direction * ((1.15-camera.location.y)/direction.y)], "point")
