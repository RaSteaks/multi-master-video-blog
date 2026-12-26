from math import pi, radians, sin

import bpy
from mathutils import Vector

from standards import BRASS, PAPER, box, cylinder, face_anchor, finish, light, mesh, power, shader


def build(scene):
    scene["sky"] = [[.002, .0024, .003], [.004, .004, .004], [.13, .14, .16]]
    objects = scene.objects
    for obj in list(objects):
        if obj.name.startswith("洗墙灯"):
            power(obj, "洗墙", 0, 0, 86)
        elif obj.name.startswith(("轨道射灯", "柔光片", "顶部轨道.001")):
            obj.hide_render = True
        elif obj.name.startswith("可替换画面"):
            obj.active_material = bpy.data.materials[PAPER]
            key = {-1: "frame-1", 0: "frame0", 1: "frame1"}[round(obj.location.x / 3.15)]
            face_anchor(key, obj)
            if key == "frame0":
                obj["bounce"] = True
        elif "休憩长椅" in obj.users_collection[0].name:
            obj["foreground"] = "bench"
            obj.location.y -= .47
    power(objects["天井"], "洗墙", 0, 0, 430)
    objects["墙脚光槽"].active_material = finish("踢脚 · 暖光", (.6, .32, .12), emission=(1, .52, .2))
    power(objects["墙脚光槽"], "踢脚", .67, .67, 1.65)
    objects["悬浮踢脚线"].location.z = .085
    shader("磨石地面").inputs["Roughness"].default_value = .35
    plaster = objects["展墙"].active_material
    tree = plaster.node_tree
    noise = tree.nodes.new('ShaderNodeTexNoise')
    noise.inputs['Scale'].default_value = 310
    bump = tree.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value = .02
    bump.inputs['Distance'].default_value = .024
    tree.links.new(noise.outputs['Fac'], bump.inputs['Height'])
    tree.links.new(bump.outputs[0], shader(plaster).inputs['Normal'])

    # The centre of a cone's footprint falls below its optical axis on an
    # oblique wall. Aim high enough to keep the lower ray above the mat.
    objects["顶部轨道"].location = (0, -.12, 3.53)
    for x in (-3.15, 0, 3.15):
        mount = Vector((x, -.12, 3.45))
        target = Vector((x, 1.951, 1.99))
        axis = (target - mount).normalized()
        cylinder("轨道吊杆", (x, -.12, 3.53), mount, .029, BRASS)
        cylinder("轨道射灯 · 筒", mount - axis*.05, mount + axis*.215, .093, "油墨 · 石墨", .006)
        cylinder("轨道射灯 · 箍", mount + axis*.188, mount + axis*.214, .095, BRASS, .002)
        glass = finish("蜂巢柔光片", (.65, .6, .51), emission=(1, .49, .18))
        diffuser = cylinder("出光面", mount + axis*.215, mount + axis*.217, .079, glass)
        spot = light("展品 · 3000 K", 'SPOT', mount + axis*.231, target, (1, .49, .18))
        spot.data.spot_size = radians(30)
        spot.data.spot_blend = .91
        spot.data.shadow_soft_size = .039
        group = "两翼" if x else "中央"
        power(spot, group, 0, 0 if x else 335, 118 if x else 335)
        power(diffuser, group, 0, 0 if x else 2, 2)
        if not x:
            # Diffuse spill from the same honeycomb remains visible when a
            # DOM photograph covers the entire inner cone.
            spill = light("中央 · 漫射尾光", 'AREA', mount + axis*.25, target, (1, .56, .29))
            spill.data.size = .16
            spill.data.spread = radians(108)
            power(spill, group, 0, 10, 10)

    # Recess and the uneven folds of a half-open velvet curtain.
    box("侧门 · 暗口", (4.61, 1.78, 1.53), (.94, .045, 3.06), "炭灰 · 吸光绒")
    box("侧门 · 门楣", (4.61, 1.67, 3.085), (1, .19, .06), BRASS, .005)
    verts, faces = [], []
    for i in range(97):
        t = i / 96
        fold = sin(10*pi*t + .42*sin(pi*3*t))
        verts.extend([(4.42 + .69*t, 1.605 + .065*fold, .019 + .012*fold),
                      (4.34 + .77*t, 1.63 + .048*fold, 3.06)])
        j = 2*i
        if i:
            faces.append((j-2, j, j+1, j-1))
    curtain = mesh("侧门 · 丝绒帘", verts, faces, "炭灰 · 吸光绒")
    for face in curtain.data.polygons:
        face.use_smooth = True
    scene["states"] = ["closed", "center", "lit"]


def refit(scene):
    from rooms.lab import cable
    from rooms.machining import disc, frame, retire, rod, velvet
    from standards import BLACK, material

    graphite = material("油墨 · 石墨")
    for obj in list(scene.objects):
        if obj.hide_render:
            continue
        if obj.name.startswith(("拉丝边框", "卡纸", "侧门 · 丝绒帘", "轨道吊杆", "轨道射灯 · 筒")):
            retire(obj)
        elif obj.name.startswith("可替换画面"):
            frame(obj, 2.055)
        elif obj.name.startswith("铭牌字行"):
            obj.dimensions.y = .00010
            obj.location.y = 2.05094
            obj.visible_shadow = False
        elif obj.name.startswith("铭牌"):
            obj.dimensions.y = .004
            obj.location.y = 2.053
    velvet("侧门 · 丝绒帘", "炭灰 · 吸光绒", 4.364, .746, 1.632, 3.06, 5, .077)
    box("吊顶龙骨", (0, -.12, 4.06), (10.52, .065, .052), BLACK, .003)
    for x in (-4.55, -1.54, 1.54, 4.55):
        rod("吊顶 · 钢索", (x, -.12, 3.55), (x, -.12, 4.04), .004, graphite)
        disc("吊顶 · 压套", (x, -.12, 3.548), .014, .036, BRASS, edge=.002)
    for x in (-3.15, 0, 3.15):
        mount = Vector((x, -.12, 3.45))
        axis = (Vector((x, 1.951, 1.99))-mount).normalized()
        # Shorten the rear casting, otherwise the old housing cuts the rail.
        disc("轨道射灯 · 筒", mount+axis*.061, .093, .154, graphite, axis, edge=.005)
        for i in range(5):
            disc("射灯 · 散热片", mount+axis*(.023+.009*i), .073+i*.004, .005, graphite, axis, edge=.001)
        disc("射灯 · 后盖", mount+axis*.018, .06, .044, graphite, axis, edge=.003)
        pivot = mount+axis*.113
        box("灯轭 · 接头", (x, -.12, 3.503), (.128, .046, .04), BLACK, .004)
        box("灯轭 · 横梁", (x, -.12, 3.48), (.223, .028, .016), graphite, .005)
        for side in (-1, 1):
            end = pivot+Vector((side*.105, 0, 0))
            rod("灯轭 · 侧臂", (end.x, -.12, 3.48), end, .009, graphite)
            disc("灯轭 · 旋钮", pivot+Vector((side*.091, 0, 0)), .021, .028, BRASS, (side, 0, 0), edge=.003)
        cable("灯轭 · 引线", [(x+.039, -.14, 3.50), (x+.046, -.207, 3.466),
                          (x+.012, -.194, 3.416), mount+axis*.026], .004, graphite)


def dress(scene):
    from rooms.machining import disc
    from standards import BLACK

    # A laid stone floor with ground aggregate. Cut through the topping
    # only, so that the original datum still carries both steel pedestals.
    slab = scene.objects["石灰岩地坪"]
    slab.location.z -= .018
    slab.active_material = finish("石材 · 嵌缝料", (.13, .12, .105), .62)
    stone = finish("石材 · 细磨石灰岩", (.49, .46, .41), .31)
    tree = stone.node_tree
    noise = tree.nodes.new('ShaderNodeTexNoise')
    noise.inputs['Scale'].default_value = 86
    noise.inputs['Detail'].default_value = 2.4
    tree.links.new(tree.nodes.new('ShaderNodeNewGeometry').outputs['Position'], noise.inputs[0])
    for channel, low, high in (("Base Color", (.381, .354, .319), (.557, .526, .476)),
                               ("Roughness", (.275,)*3, (.405,)*3)):
        ramp = tree.nodes.new('ShaderNodeValToRGB')
        for stop, t, color in zip(ramp.color_ramp.elements, (.30, .61), (low, high)):
            stop.position, stop.color = t, (*color, 1)
        tree.links.new(noise.outputs["Fac"], ramp.inputs[0])
        tree.links.new(ramp.outputs[0], shader(stone).inputs[channel])
    for i in range(-5, 6):
        for j in range(8):
            box("地坪 · 整板", (1.16*i, 1.465-1.16*j, -.009), (1.157, 1.157, .018), stone, .0012)

    # The reveal has an opaque lip and a separate downward-facing diffuser.
    # Both stop at the doorway. Light is measured just outside the diffuser.
    strip = scene.objects["墙脚光槽"]
    strip.dimensions.x = 8.34
    strip.location.x = -.04
    strip.active_material.cycles.emission_sampling = 'NONE'
    box("踢脚 · 遮檐", (-.04, 1.997, .1695), (8.34, .044, .012), BRASS, .0015)
    wash = light("踢脚 · 掠光", 'AREA', (-.04, 1.988, .143), (-.04, 1.84, 0), (1, .55, .24))
    wash.data.shape = 'RECTANGLE'
    wash.data.size, wash.data.size_y = 8.30, .012
    wash.data.spread = radians(105)
    power(wash, "踢脚", .26, .7, 11)

    # The two feet were buried 8 mm into the timber. Seat them against a
    # fixing plate and connect their inner faces with a recessed stretcher.
    for foot in [o for o in scene.objects if o.name.startswith("金属支座")]:
        foot.dimensions.z = .40
        foot.location.z = .20
        x = foot.location.x
        plate = box("长椅 · 托板", (x, -1.62, .406), (.223, .466, .012), BLACK, .003)
        plate["foreground"] = "bench"
        for z in (.065, .335):
            bolt = disc("长椅 · 内六角", (x, -1.85, z), .012, .004, BRASS, (0,-1,0), edge=.001)
            bolt["foreground"] = "bench"
    brace = box("长椅 · 横撑", (-.55, -1.62, .34), (1.89, .046, .064), BLACK, .004)
    brace["foreground"] = "bench"


def bounce_receivers(scene):
    # The room plates already contain the aggregate. Sample only the
    # low-frequency diffuse response to the photograph in the colour mask.
    receiver = finish("回光 · 石灰岩", (.46,)*3, 1)
    shader(receiver).inputs['Specular'].default_value = 0
    for obj in scene.objects:
        if obj.name.startswith("地坪 · 整板"):
            obj.active_material = receiver
