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
