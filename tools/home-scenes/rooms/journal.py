from math import cos, pi, radians, sin

import bpy
from mathutils import Vector

from standards import (BLACK, BRASS, HERE, OAK, PAPER, anchor, bevel, box, cylinder, finish, graph,
                       light, matrix, mesh, power, print_material, print_plane, shader)


def walnut(desk):
    # The three cuts use different parts of one scan, with the middle
    # board reversed. The original slab shows through the two fine joints.
    desk.name = "胡桃木 · 衬板"
    desk.location.z -= .04
    desk.active_material = finish("胡桃木 · 拼缝", (.037, .016, .009))
    wood = finish("胡桃木 · 缎面清漆", (.16, .08, .04), .4)
    tree = wood.node_tree
    maps = {}
    for channel in ("diff", "disp"):
        tile = tree.nodes.new("ShaderNodeTexImage")
        tile.image = bpy.data.images.load(str(HERE / "assets" / f"walnut_veneer_02_{channel}_4k.jpg"))
        if channel == "disp":
            tile.image.colorspace_settings.name = 'Non-Color'
        tile.image.pack()
        tile.image.filepath = bpy.path.relpath(tile.image.filepath)
        maps[channel] = tile.outputs['Color']
    stain = tree.nodes.new("ShaderNodeMixRGB")
    stain.blend_type = 'MULTIPLY'
    stain.inputs[0].default_value = 1
    stain.inputs[2].default_value = (.45, .39, .315, 1)
    tree.links.new(maps["diff"], stain.inputs[1])
    tree.links.new(stain.outputs[0], shader(wood).inputs['Base Color'])
    # The scan's height is low frequency. A second, shallower relief picks
    # up the vessels resolved in the albedo under the clear finish.
    bump = tree.nodes.new("ShaderNodeBump")
    bump.inputs['Strength'].default_value = .32
    bump.inputs['Distance'].default_value = .014
    tree.links.new(maps["disp"], bump.inputs['Height'])
    pores = tree.nodes.new("ShaderNodeBump")
    pores.inputs['Strength'].default_value = .21
    pores.inputs['Distance'].default_value = .003
    tree.links.new(maps["diff"], pores.inputs['Height'])
    tree.links.new(bump.outputs[0], pores.inputs['Normal'])
    tree.links.new(pores.outputs[0], shader(wood).inputs['Normal'])
    shader(wood).inputs['Clearcoat'].default_value = .24
    shader(wood).inputs['Clearcoat Roughness'].default_value = .38

    for low, high, v, direction in ((-2.5, -.36, .365, 1), (-.36, .59, .485, -1), (.59, 2.5, .664, 1)):
        board = box("胡桃木 · 印样台", (0, (low+high)/2, .74), (6.5, high-low-.003, .04), wood, .003)
        uv = board.data.uv_layers.new()
        for loop in board.data.loops:
            point = board.data.vertices[loop.vertex_index].co
            uv.data[loop.index].uv = (.5 + direction*point.x/5.35, v + (point.y+board.location.y)/4.7)


def moonlight(moon):
    # Oblique side window beyond the camera crop. A finite source projects
    # the mullions onto the wood and props with a widening penumbra.
    angle = radians(25)
    along = Vector((cos(angle), sin(angle), 0))
    across = Vector((-sin(angle), cos(angle), 0))
    moon.location = along*7 + Vector((0, 0, 6.7))
    moon.rotation_euler = (Vector((1, .22, .76)) - moon.location).to_track_quat('-Z', 'Y').to_euler()
    moon.data.shape = 'DISK'
    moon.data.size = .24
    moon.data.color = (.093, .36, 1)
    power(moon, "月光 · 7800 K 冷滤", 610, 610)
    for start, end, bottom, top in ((-5, -.655, 0, 7), (.34, 5, 0, 7), (-.655, .34, 3.55, 7),
                                    (-.205, -.13, 0, 3.55), (-.655, .34, 2.53, 2.62)):
        centre = along*3 + across*((start+end)/2) + Vector((0, 0, (bottom+top)/2))
        frame = box("侧窗 · 月光窗棂", centre, (.028, end-start, top-bottom), BLACK)
        frame.rotation_euler.z = angle
        frame.visible_camera = False


def loupe():
    # Offset the glass from the 8:5 print centre to magnify the sun and
    # ridge together, keeping both within the clear aperture.
    cx, cy = -2.02, -.84
    sheet = box("放大镜 · 试版纸", (cx+.044, cy-.016, .764), (.575, .576, .008), PAPER, .002)
    photo = print_plane("放大镜 · 试版图", (cx+.054, cy-.041, .7685), .50, .3125, print_material(2))
    sheet.rotation_euler.z = photo.rotation_euler.z = -.18

    # Hollow mounts leave an actual optical path. The open-sided stand
    # admits grazing light to the proof without floating above its surface.
    def ring(name, inner, outer, z, height, mat):
        vertices, faces = [], []
        for i in range(128):
            angle = i*pi/64
            for r, h in ((outer, 0), (outer, height), (inner, height), (inner, 0)):
                vertices.append((r*cos(angle), r*sin(angle), h))
            for k in range(4):
                a, b = 4*i, 4*((i+1)%128)
                faces.append((a+k, b+k, b+(k+1)%4, a+(k+1)%4))
        obj = mesh("放大镜 · " + name, vertices, faces, mat, (cx, cy, z))
        for face in obj.data.polygons:
            face.use_smooth = face.index%2 == 0
        bevel(obj, .002)

    ring("座圈", .205, .238, .7685, .022, BRASS)
    for i in range(3):
        a = .25 + i*2*pi/3
        x, y = cx+.222*cos(a), cy+.222*sin(a)
        cylinder("放大镜 · 脚", (x, y, .79), (x, y, .936), .012, BRASS)
    ring("压环", .19, .244, .929, .038, BRASS)
    ring("调焦圈", .203, .228, .965, .008, BLACK)
    ring("内唇", .19, .203, .966, .009, BRASS)
    bpy.ops.mesh.primitive_torus_add(major_segments=128, minor_segments=16, major_radius=.236,
                                    minor_radius=.009, location=(cx, cy, .967))
    edge = bpy.context.object
    edge.name = "放大镜 · 卷边"
    edge.data.materials.append(bpy.data.materials[BRASS])
    for face in edge.data.polygons:
        face.use_smooth = True
    for i in range(60):
        a = i*pi/30
        mark = box("放大镜 · 刻度", (cx+.215*cos(a), cy+.215*sin(a), .9735),
                   (.019 if i%5 == 0 else .009, .0026, .001), PAPER)
        mark.rotation_euler.z = a

    # Two curved glass surfaces refract the print. With Cycles refractive
    # caustics disabled, transmit shadow rays so the glass does not act as
    # an opaque cap. The rim and feet still cast real contact shadows.
    glass = finish("放大镜 · 光学玻璃", (.95, .99, 1), .016)
    bsdf = shader(glass)
    bsdf.inputs['Transmission'].default_value = 1
    bsdf.inputs['IOR'].default_value = 1.52
    tree = glass.node_tree
    shadow = tree.nodes.new("ShaderNodeMixShader")
    tree.links.new(tree.nodes.new("ShaderNodeLightPath").outputs['Is Shadow Ray'], shadow.inputs[0])
    tree.links.new(bsdf.outputs[0], shadow.inputs[1])
    tree.links.new(tree.nodes.new("ShaderNodeBsdfTransparent").outputs[0], shadow.inputs[2])
    tree.links.new(shadow.outputs[0], next(n for n in tree.nodes if n.type == 'OUTPUT_MATERIAL').inputs[0])
    bpy.ops.mesh.primitive_uv_sphere_add(segments=128, ring_count=64, location=(cx, cy, .963))
    lens = bpy.context.object
    lens.name = "放大镜 · 双凸透镜"
    lens.data.materials.append(glass)
    for vertex in lens.data.vertices:
        x, y, z = vertex.co
        vertex.co = (.204*x, .204*y, .049*z*abs(z))
    for face in lens.data.polygons:
        face.use_smooth = True


def build(scene):
    if "states" in scene:
        # The prepared file already has the packed wood and the moonlight
        # window. Keep those exact boards and retire only the previous props.
        old = bpy.data.collections.new("03 · 旧道具（存档）")
        scene.collection.children.link(old)
        old.hide_render = old.hide_viewport = True
        for obj in list(scene.collection.objects):
            if obj.name.startswith(("胡桃木 · ", "侧窗 · ")):
                continue
            old.objects.link(obj)
            scene.collection.objects.unlink(obj)
            obj.hide_render = obj["retired"] = True
        window = scene.objects["侧窗 · 玻璃反光"]
    else:
        desk = scene.objects["亚麻台面"]
        for obj in list(scene.objects):
            if obj.type == 'MESH' and obj != desk:
                obj.hide_render = True
        walnut(desk)
        moonlight(scene.objects["窗光"])
        window = light("侧窗 · 玻璃反光", 'AREA', (-3.02, .21, 2.38), (-2.02, -.84, .96), (.31, .59, 1))
        window.data.shape = 'RECTANGLE'
        window.data.size, window.data.size_y = .42, .95
        power(window, "月光 · 7800 K 冷滤", 8, 8)
    # The grazing reflection follows the loupe to the opposite corner.
    window.location = (-3.02, .21, 2.38)
    window.rotation_euler = (Vector((-2.02, -.84, .96)) - window.location).to_track_quat('-Z', 'Y').to_euler()
    scene["states"] = ["moon", "lamp"]
    # The relocated glass changes the 29-row reflection at the foot of
    # the frame. Balance its moon-only exposure against the lab's navy.
    scene["sky"] = [[.0062, .0255, .114], [.0062, .024, .108]]

    fill = scene.objects["反光板"]
    fill.data.color = (1, .66, .42)
    power(fill, "灯罩反光", 0, 9)
    rim = light("灯罩 · 窄条反光", 'AREA', (-3.1, .76, 2.17), (-2.12, .07, 2), (1, .81, .59))
    rim.data.shape = 'RECTANGLE'
    rim.data.size, rim.data.size_y = 1.5, .25
    power(rim, "灯罩反光", 0, 24)

    # Keep even the rolled lip to the left of the central 70% newspaper fan.
    foot = (-2.355, .50)
    cylinder("黄铜 · 灯座", (*foot, .761), (*foot, .83), .275, BRASS, .017)
    cylinder("灯座 · 白橡", (*foot, .828), (*foot, .872), .21, OAK, .009)
    knee = (-2.34, .16, 1.58)
    head = Vector((-2.155, .07, 2.28))
    aim = Vector((0, 0, .76))
    axis = (aim-head).normalized()
    cylinder("台灯 · 立柱", (*foot, .85), knee, .037, BRASS, .004)
    cylinder("台灯 · 转轴", (-2.34, .16, 1.53), (-2.34, .16, 1.63), .078, BLACK, .008)
    cylinder("台灯 · 悬臂", knee, head-axis*.17, .037, BRASS)
    cylinder("台灯 · 灯头", head-axis*.25, head, .088, BLACK, .006)
    cylinder("台灯 · 旋压铜罩", head-axis*.11, head+axis*.27, .103, BRASS, .007, .31)
    cylinder("台灯 · 卷边", head+axis*.257, head+axis*.28, .318, BRASS, .006)
    glass = finish("台灯 · 乳白玻璃", (.8, .71, .5), emission=(1, .43, .15))
    bulb = cylinder("台灯 · 灯盘", head+axis*.28, head+axis*.284, .294, glass)
    power(bulb, "灯罩反光", 0, 2)
    lamp = light("印样灯 · 2700 K", 'SPOT', head+axis*.32, aim, (1, .49, .21))
    lamp.data.spot_size = radians(55)
    lamp.data.spot_blend = .9
    lamp.data.shadow_soft_size = .185
    power(lamp, "台灯", 0, 336)
    reflection = light("灯盘 · 柔光反射", 'AREA', (.09, .02, 2.24), aim, (1, .61, .32))
    reflection.data.shape = 'DISK'
    reflection.data.size = 1.32
    reflection.visible_diffuse = False
    power(reflection, "灯罩反光", 0, 22)
    anchor("lampPool", [aim, aim + Vector((1.56, 0, 0))], "pool")
    anchor("paper", [(-1.68, -1.215, .76), (1.68, 1.215, .76)])

    # Three loose proofs. Each photograph is on its own sheet, above the
    # previous one's face, so no part of a print floats over the stack.
    for i, (x, y, angle) in enumerate(((2.12, -.76, 21), (2.04, -.94, -6), (2.00, -.77, 11))):
        z = .765 + i*.011
        sheet = box("试印 · 纸", (x, y, z), (.736, .525, .009), PAPER, .002)
        photo = print_plane("试印 · 图", (x, y, z+.005), .661, .414, print_material(4-i))
        sheet.rotation_euler.z = photo.rotation_euler.z = radians(angle)

    # Short 35 mm strip, eight perforations to each frame on either edge.
    emulsion = finish("负片 · 橙色片基", (.124, .046, .018), .27)
    angle = -.28
    def strip(x, y, z):
        return (1.94 + x*cos(angle) - y*sin(angle), .25 + x*sin(angle) + y*cos(angle), z)
    box("底片 · 片基", strip(0, 0, .768), (.31, 1.35, .012), emulsion, .003).rotation_euler.z = angle
    for i in range(4):
        frame = print_plane("底片 · 格", strip(0, (i-1.5)*.334, .775), .318, .208,
                            print_material(i+1, negative=True))
        frame.rotation_euler.z = angle + pi/2
    for i in range(32):
        for x in (-.133, .133):
            hole = box("底片 · 齿孔", strip(x, (i-15.5)*.334/8, .775), (.017, .024, .002), "木 · 胡桃")
            hole.rotation_euler.z = angle
    # Loupe and fountain pen.
    loupe()
    base = Vector((2.08, -.39, .804))
    pen = Vector((.26, .91, 0))
    for name, a, b, r, mat in (("尾", 0, .05, .032, BRASS), ("杆", .05, .65, .038, BLACK),
                                ("环", .63, .66, .043, BRASS), ("帽", .66, 1, .044, BLACK),
                                ("顶", .97, 1, .045, BRASS)):
        cylinder("钢笔 · " + name, base+pen*a, base+pen*b, r, mat, .004)
    clip = base + Vector((0, 0, .045))
    cylinder("钢笔 · 夹", clip+pen*.73, clip+pen*.98, .009, BRASS, .003)

    # Only thin proof sheets and film may tuck under an outside newspaper.
    graph().update()
    for obj in scene.objects:
        if obj.type == 'MESH' and obj.visible_camera and not obj.hide_render:
            points = [matrix(obj) @ v.co for v in obj.data.vertices]
            if max(p.z for p in points) > .8:
                assert all(p.x < -1.68 for p in points) or all(p.x > 1.68 for p in points), obj.name
