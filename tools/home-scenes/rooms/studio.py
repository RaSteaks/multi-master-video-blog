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
    obj.visible_shadow = False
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


def library(scene, desk):
    from rooms.machining import disc, retire, turn
    from standards import bevel

    books = sorted([o for o in scene.objects if o.name.startswith("画册")], key=lambda o: o.location.z)
    pages = finish("纸 · 米灰书口", (.46, .346, .216), .86)
    thread = finish("纸 · 书帖", (.181, .115, .065), .91)
    for i, obj in enumerate(books):
        x, y, _ = obj.location
        z = desk+i*.069
        w = obj.dimensions.x/2
        # One folded cover, with the fore-edge and signatures inset. The
        # bottom and top boards retain the full footprint of the old volume.
        profile = [(-w, 0), (w, 0), (w, .007), (-w+.011, .007), (-w+.011, .062),
                   (w, .062), (w, .069), (-w, .069)]
        vertices = [(u, v, h) for v in (-.22, .22) for u, h in profile]
        faces = [tuple(range(8)), tuple(reversed(range(8, 16)))]
        faces.extend((j, j+8, (j+1)%8+8, (j+1)%8) for j in range(8))
        retire(obj)
        bevel(mesh("画册", vertices, faces, obj.active_material, (x, y, z)), .0023)
        box("画册 · 纸芯", (x-.001, y, z+.0345), (2*w-.036, .419, .055), pages, .001)
        for j in range(1, 6):
            box("画册 · 书帖", (x-.001, y, z+.007+j*.009), (2*w-.0355, .4195, .0008), thread)
    for obj in list(scene.objects):
        if obj.name.startswith(("旁轴相机", "顶盖", "快门")):
            obj.location.z -= .023
        if obj.name.startswith(("镜筒", "镜片")):
            retire(obj)

    dark = finish("镜筒 · 黑铬", (.021, .023, .024), .3, .74)
    trim = finish("镜筒 · 镍", (.23, .204, .169), .28, .84)
    rubber = finish("镜筒 · 消光", (.006, .006, .008), .79)
    axis = (0, -1, 0)
    centre = Vector((-1.52, -.5225, 1.308))
    def ring(name, position, outer, inner, length, mat):
        disc(name, centre+Vector(axis)*position, outer, length, mat, axis, inner, .0014, 96)
    ring("镜头 · 卡口", 0, .119, .076, .031, trim)
    ring("镜头 · 调焦环", .031, .117, .077, .093, dark)
    for i in range(7):
        ring("镜头 · 滚花", .037+i*.012, .119, .116, .006, rubber)
    ring("镜头 · 遮光筒", .124, .115, .091, .048, dark)
    ring("镜头 · 压圈", .145, .092, .081, .012, rubber)
    ring("镜头 · 螺纹", .168, .116, .09, .005, trim)
    ring("镜头 · 后组", .064, .078, 0, .009, rubber)
    glass = finish("镜头 · 萤石镀膜", (.146, .22, .213), .095, .23)
    shader(glass).inputs["Transmission"].default_value = .58
    shader(glass).inputs["IOR"].default_value = 1.53
    turn("镜头 · 前组", centre, [(.083, .128), (.083, .146), (.068, .151), (.048, .155),
         (.025, .158), (0, .159), (0, .139), (.035, .138), (.064, .134)], glass, axis, 96)


def foliage(scene, desk):
    from math import sin, cos
    from rooms.lab import cable, grain
    from rooms.machining import disc, retire

    origin = Vector((-2.005, .29, desk+.3255))
    soil = grain("花土", (.042, .021, .012), .96, 0, .85, 570)
    disc("盆土", origin-Vector((0, 0, .01)), .174, .01, soil, edge=.003)
    leaves = sorted([o for o in scene.objects if o.name.startswith("叶")], key=lambda o: o.name)
    stems = sorted([o for o in scene.objects if o.name.startswith("茎")], key=lambda o: o.name)
    for i, (leaf, stem) in enumerate(zip(leaves, stems)):
        # Keep the original blade centres and rolls. A petiole emerging
        # from the soil curves up, then down to the base of its own blade.
        rot = matrix(leaf).to_quaternion()
        if leaf.location.x > -1.96 and leaf.location.z > 1.85:
            leaf.location.z -= .065
        length = leaf.scale.x*(.95+.085*sin(i*7))
        width = leaf.scale.y*(.91+.112*cos(i*2))
        verts, faces = [], []
        for j in range(25):
            t = j/24
            span = (.05+.95*sin(pi*t)**.74)*(1.1-.28*t)
            for k in range(11):
                v = k/5-1
                fold = .018*span*v*v+.01*sin(pi*t)-.024*t**3
                point = Vector(((2*t-1)*length, v*span*width, fold))
                verts.append(leaf.location+rot @ point)
                if j and k:
                    n = len(verts)-1
                    faces.append((n-12, n-11, n, n-1))
        start = origin+(leaf.location-origin).xy.to_3d()*.042
        tip = verts[5]
        knee = start.lerp(tip, .53)
        knee.z += .057+.021*sin(i)
        retire(stem)
        retire(leaf)
        cable("茎", [start, knee, tip, verts[16]], .005, stem.active_material)
        blade = mesh("叶", verts, faces, leaf.active_material)
        blade.modifiers.new("叶肉", 'SOLIDIFY').thickness = .003
        for face in blade.data.polygons:
            face.use_smooth = True


def fixtures(scene, desk):
    from rooms.lab import cable
    from rooms.machining import disc, rod

    objects = scene.objects
    disc("咖啡杯 · 底", (1.56, -.55, desk), .1201, .012, PAPER, edge=.001)
    for x in (-1.94, 1.94):
        box("柜体 · 踢脚", (x, -.04, .0075), (.764, 1.39, .015), BLACK, .003)
    for x in (-1.24, 1.24):
        for dx in (-.144, .144):
            for y in (.174, .414):
                disc("音箱 · 隔振垫", (x+dx, y, desk), .029, .008, BLACK, edge=.0015)

    base, post = (next(o for o in objects if o.name.startswith(n)) for n in ("底座", "立柱"))
    base.dimensions.y = .50
    base.location = (0, .41, desk+.025)
    post.location = (0, .548, desk+.05+.21)
    post.dimensions.z = .42
    box("显示器 · 背板", (0, .46525, 1.33), (.29, .0255, .212), BLACK, .009)

    for x, y, z in ((1.99, .25, 1.036), (2.25, .33, 1.915), (1.78, .25, 2.175)):
        disc("灯臂 · 轴", (x, y+.037, z), .042, .074, BLACK, (0,-1,0), edge=.004)
        disc("灯臂 · 旋钮", (x, y-.037, z), .033, .017, BRASS, (0,-1,0), edge=.003)
        disc("灯臂 · 轴心", (x, y-.054, z), .013, .006, BLACK, (0,-1,0), steps=8)
    disc("灯罩 · 压环", (1.71, .25, 1.806), .265, .015, BRASS, inner=.249, edge=.003)
    rod("灯座 · 护线套", (2.20, .25, .997), (2.252, .25, .997), .018, BLACK)
    cord = cable("灯臂 · 电源线", [(2.248, .25, .997), (2.319, .248, desk+.009),
                 (2.448, .18, desk+.009), (2.519, .158, .964), (2.539, .156, .87),
                 (2.533, .204, .26), (2.61, .35, .021), (3.12, .51, .009)], .009, material(BLACK))
    # AUTO handles on the long tail can dip through the floor. Flatten
    # both landings, leaving the free span and the table edge rounded.
    for p in cord.data.splines[0].bezier_points:
        if abs(p.co.z-desk-.009) < .00001 or p.co.z <= .022:
            p.handle_left_type = p.handle_right_type = 'FREE'
            p.handle_left.z = p.handle_right.z = p.co.z

    # All fasteners belong to the same alpha plate as the chair.
    old = set(scene.collection.objects)
    dark = finish("座框 · 烤漆", (.032, .025, .021), .45, .58)
    box("椅垫 · 坐框", (.57, -1.49, .3105), (1.048, .75, .03), dark, .009)
    for x in (.066, 1.073):
        box("椅背 · 后撑", (x, -2.014, .56), (.062, .032, .612), dark, .012)
        box("椅背 · 角码", (x, -1.92, .27), (.062, .21, .032), dark, .009)
        for z in (.48, .817):
            disc("椅背 · 扣钉", (x, -2.03, z), .014, .005, BRASS, (0,-1,0), edge=.002)
    for obj in set(scene.collection.objects)-old:
        obj["foreground"] = "chair"


def refit(scene):
    from math import cos, sin, tau
    from rooms.machining import frame, grains, retire

    objects = scene.objects
    desk = .9705
    wheel = sorted([o for o in objects if o.name.startswith("色环")], key=lambda o: o.name)
    for obj in list(objects):
        if obj.hide_render or obj.get("retired"):
            continue
        name = obj.name.split(".")[0]
        if name in ("拉丝边框", "卡纸", "晨光 · 微尘", "色环"):
            retire(obj)
        elif name.startswith("可替换画面"):
            frame(obj, 1.30)
        elif name in ("CIE 1931 · xy", "CIE · 网格", "海报 · 图签", "ColorChecker", "联系表 · 35 mm", "联系表 · 齿孔"):
            obj.visible_shadow = False
            obj.location.y = 1.16890
            if name == "CIE 1931 · xy":
                # The chart vertices are already in world space.
                obj.location.y -= 1.165
            elif name == "CIE · 网格":
                obj.location.y -= .000115
            # Only the box-shaped ink has local Y thickness. The upright
            # text and photographs use local Y for their printed height.
            if name in ("CIE · 网格", "ColorChecker", "联系表 · 齿孔"):
                obj.dimensions.y = .000046
        elif name in ("预览监视器", "波形", "音视频轨"):
            obj.visible_shadow = False
            obj.location.y = .34737
            if name != "预览监视器":
                obj.dimensions.y = .000052
        elif name in ("有源监听", "同轴单元"):
            obj.location.z -= .021
        elif name in ("键盘", "键帽"):
            obj.location.z -= .006
        elif name in ("调色台", "调色球", "编码器"):
            obj.location.z -= .0025
        elif name in ("花盆", "花盆口"):
            obj.location.z -= .00412
        elif name == "柜体":
            for v in obj.data.vertices:
                if v.co.z > 0:
                    v.co.z = .8295-obj.location.z
        elif name == "咖啡":
            obj.dimensions = (.2398, .2398, .2595)
            obj.location.z = desk+.012+.2595/2
        elif name in ("咖啡杯", "杯耳"):
            obj.location.z -= .004
        elif name in ("灯座", "灯臂", "关节", "弧面灯罩", "灯盘", "阅读灯"):
            obj.location.z -= .005
    # A continuous annulus avoids coplanar overlaps between the original
    # 34 coloured spheres after projection onto the display.
    points, faces = [], []
    for i in range(len(wheel)):
        a = tau*(i-.5)/len(wheel)
        points.extend((.682+r*cos(a), .34737, 1.934+r*sin(a)) for r in (.072, .13))
        k = 2*i
        n = 2*((i+1)%len(wheel))
        faces.append((k, k+1, n+1, n))
    chart = mesh("色环", points, faces, None)
    chart.visible_shadow = False
    for i, obj in enumerate(wheel):
        chart.data.materials.append(obj.active_material)
        chart.data.polygons[i].material_index = i
    for z in (.111, 3.808):
        box("天光 · 压条", (-3.83, 1.076, z), (3.03, .048, .025), OAK)
    fixtures(scene, desk)
    library(scene, desk)
    graph().update()
    foliage(scene, desk)

    # Test actual geometry, including the flags outside the crop. The haze
    # box describes a medium, not an opaque surface along the solar ray.
    graph().update()
    deps = graph()
    direction = matrix(objects["晨曦 · 侧窗"]).col[2].xyz.normalized()
    rng = Random(17)
    centres = []
    for i in range(118):
        p = Vector((rng.uniform(-2.3, 3), rng.uniform(-1.45, -.9), rng.uniform(1.22, 3.06)))
        radius = rng.uniform(.001, .0031)/3
        start = p
        while True:
            hit, location, _, _, blocker, _ = scene.ray_cast(deps, start, direction)
            if not hit:
                centres.append((p, radius))
                break
            if blocker.visible_shadow and not blocker.get("atmosphere") and not blocker.hide_render:
                break
            start = location+.0001*direction
    grains("晨光 · 微尘", centres, PAPER)


def dress(scene):
    from math import cos, sin
    from rooms.lab import grain
    from rooms.machining import disc, rod

    # The predawn desk light and emitting diffuser are a single practical.
    # The brass shade confines its footprint. The morning sun takes over.
    lamp = scene.objects["阅读灯"]
    lamp.data = lamp.data.copy()
    lamp.data.type = 'AREA'
    lamp.data.shape = 'DISK'
    lamp.data.size = .445
    lamp.data.spread = radians(100)
    lamp.rotation_euler = (0, 0, 0)
    power(lamp, "阅读灯", 6.2, 0)
    diffuser = scene.objects["灯盘"]
    shader(diffuser.active_material).inputs["Emission"].default_value = (1, .49, .13, 1)
    diffuser.active_material.cycles.emission_sampling = 'NONE'
    power(diffuser, "阅读灯", 1.1, 0)

    # Both ladders touch every vane at its leading edge. The weighted
    # bottom rail and head box extend into the two timber jambs.
    braid = finish("天光 · 棉织梯带", (.54, .45, .32), .85)
    box("天光 · 下轨", (-3.83, 1.015, .081), (3.064, .15, .039), OAK, .005)
    box("天光 · 上轨", (-3.83, 1.015, 3.89), (3.064, .15, .048), OAK, .005)
    for x in (-4.93, -2.73):
        box("天光 · 梯带", (x, .9815, 1.985), (.025, .005, 3.78), braid, .0015)
    rod("天光 · 拉绳", (-2.408, .966, 3.87), (-2.408, .966, 1.893), .004, braid)
    disc("天光 · 坠子", (-2.408, .966, 1.817), .018, .076, BRASS, inner=.003, edge=.005)

    # Running bond. The old uninterrupted top becomes the dark backing.
    # Vary the cut per board, keeping oak grain parallel to the long edge.
    slab = scene.objects["橡木地板"]
    slab.location.z -= .014
    slab.active_material = finish("地板 · 榫口", (.128, .067, .03), .61)
    rng = Random(73)
    for row in range(26):
        for col in range(-3, 3):
            centre = (col+(row % 3)/3)*2.44
            left, right = max(-6, centre-1.2185), min(6, centre+1.2185)
            if right <= left:
                continue
            plank = box("地板 · 白橡", ((left+right)/2, 1.19-row*.244, -.007),
                        (right-left, .242, .014), OAK, .0013)
            if rng.random() < .5:
                plank.rotation_euler.z = pi

    # Keep the narrow leather welt and cotton stitching on the same
    # foreground plate as the upholstery. All dimensions follow this chair.
    leather = grain("椅背 · 粒面革", (.066, .038, .025), .55, 0, .7, 298)
    shader(leather).inputs["Sheen"].default_value = .12
    scene.objects["椅背"].active_material = leather
    welt = finish("椅背 · 包边", (.125, .064, .028), .56)
    thread = finish("椅背 · 棉线", (.33, .215, .13), .75)
    seam = bpy.data.curves.new("椅背 · 嵌条", 'CURVE')
    seam.dimensions = '3D'
    seam.bevel_depth, seam.bevel_resolution = .005, 3
    seam.materials.append(welt)
    path = seam.splines.new('POLY')
    path.use_cyclic_u = True
    path.points.add(35)
    for corner, (x, z) in enumerate(((1.063, 1.102), (.077, 1.102), (.077, .492), (1.063, .492))):
        for i in range(9):
            a = (corner+i/8)*pi/2
            path.points[corner*9+i].co = (x+.042*cos(a), -2.0005, z+.042*sin(a), 1)
    add("椅背 · 嵌条", seam, (0, 0, 0))["foreground"] = "chair"
    for z in (.464, 1.13):
        for i in range(41):
            x = .085+.024*i
            stitch = rod("椅背 · 缝线", (x, -2.0006, z), (x+.014, -2.0006, z), .00125, thread)
            stitch["foreground"] = "chair"
