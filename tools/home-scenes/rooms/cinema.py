from math import radians
from random import Random

from mathutils import Vector

from standards import BLACK, BRASS, OAK, PAPER, anchor, box, cylinder, face_anchor, finish, graph, light, matrix, mesh, power, shader, volume


def bounce_receivers(scene):
    # Meter diffuse spill only. The specular image of the screen in the
    # carpet and the two speaker cabinets would otherwise set the white point.
    def matte(name, value):
        mat = finish("回光 · " + name, (value,)*3, 1)
        shader(mat).inputs['Specular'].default_value = 0
        return mat

    objects = scene.objects
    objects["调色台"].active_material = matte("操作台", .34)
    trim = matte("监看器", .45)
    cloth = matte("音箱布", .009)
    baffle = matte("吸音板", .014)
    for obj in objects:
        if obj.name.startswith("有源监听"):
            obj.active_material = cloth
        elif obj.name.startswith("示波监看"):
            obj.active_material = trim
        elif obj.name.startswith("吸音扩散体"):
            obj.active_material = baffle

    # The black surround stays opaque to the camera. Let the reverse of
    # the same white screen cast a soft bias light onto the wall behind it.
    surround = objects["银幕黑边"]
    surround.visible_shadow = surround.visible_diffuse = False
    objects["中性灰背墙"].active_material = matte("墙面", .013)

    # Weight the carpet in world space. Only the strip in front of the
    # console receives appreciable colour, even at a different resolution.
    carpet = matte("地毯", 0)
    objects["地毯"].active_material = carpet
    tree = carpet.node_tree
    position = tree.nodes.new("ShaderNodeNewGeometry")
    axis = tree.nodes.new("ShaderNodeSeparateXYZ")
    fade = tree.nodes.new("ShaderNodeMapRange")
    fade.interpolation_type = 'SMOOTHSTEP'
    fade.inputs['From Min'].default_value = -2.45
    fade.inputs['From Max'].default_value = -.7
    fade.inputs['To Min'].default_value = .12
    fade.inputs['To Max'].default_value = .008
    tree.links.new(position.outputs['Position'], axis.inputs[0])
    tree.links.new(axis.outputs['Y'], fade.inputs[0])
    tree.links.new(fade.outputs[0], shader(carpet).inputs['Base Color'])


def build(scene):
    scene["states"] = ["dark", "beam", "house"]
    scene["sky"] = [[.002, .003, .005], [.01, .014, .023], [.024, .032, .044]]
    objects = scene.objects
    screen = objects["视频占位 · 2.20"]
    # At seated-console height the monitor bezels would obscure the bottom
    # of the image. Leave physical clearance for the whole DOM rectangle.
    screen.location.z += .125
    objects["银幕黑边"].location.z += .125
    objects["放映机总成"].location.x += .035
    for x in (-.75, .75):
        box("示波器 · 支架", (x, -.46, .95), (.115, .08, .095), BLACK, .006)
        box("示波器 · 脚", (x, -.46, .913), (.44, .24, .016), BLACK, .005)
    graph().update()
    screen.active_material = finish("银幕 · 石板灰", (.047, .05, .055), .9, emission=(.77, .87, 1))
    power(screen, "银幕", .005, .041, .041)
    screen["bounce"] = True
    face_anchor("screen", screen)
    power(objects["机台柔光"], "控制台", 0, 0, 68)
    objects["机台柔光"].data.color = (1, .72, .44)
    power(objects["机械轮廓光"], "机身", 1, 54, 61)
    objects["机械轮廓光"].data.color = (.64, .8, 1)
    power(objects["前景填充"], "机身", 0, 9, 33)
    power(objects["放映物镜.003"], "放映", 0, 3.6, 3.6)
    trace = finish("控制台 · 波形", (.09, .16, .19), emission=(.52, .85, 1))
    for obj in list(objects):
        if obj.name.startswith("中性偏置光"):
            obj.data.color = (.6, .74, 1)
            power(obj, "银幕后", 0, 6, 9)
        elif obj.name.startswith("波形"):
            obj.active_material = trace
            power(obj, "示波器", .004, .105, .16)
        elif obj.name.startswith("轮辐"):
            # Six spokes are drawn by the canvas. Baking a second set into
            # the flange would produce stationary ghosts when it turns.
            obj.hide_render = True
        elif "放映机" in obj.users_collection[0].name and obj.type == 'MESH':
            obj["foreground"] = "projector"
    box("调色台 · 收边", (0, -1.256, .85), (3.26, .014, .021), OAK, .004)
    box("工作记录", (1.36, -.98, .909), (.33, .28, .006), PAPER, .002).rotation_euler.z = -.16
    box("工作记录 · 笔", (1.43, -.98, .918), (.018, .32, .014), BRASS, .005).rotation_euler.z = -.16
    for key, name in (("supply", "轮缘"), ("takeup", "轮缘.002")):
        rim = objects[name]
        anchor(key, [matrix(rim) @ v.co for v in rim.data.vertices], "ellipse")

    # An independent, camera-visible scatter pass. The screen contributes
    # its own bounce in both bright plates, with no cone baked into either.
    lens = objects["放映物镜.003"]
    direction = (screen.location - matrix(lens).translation).normalized()
    start = matrix(lens).translation + direction * .034
    end = screen.location - direction * .025
    shaft = cylinder("放映 · 浮尘体积", start, end, .084, volume("放映 · 体散射", .038, (.69, .83, 1)), top=.97)
    spot = light("氙灯 · 光束", 'SPOT', start, end, (.77, .88, 1))
    spot.data.spot_size = radians(30)
    spot.data.spot_blend = .52
    spot.data.shadow_soft_size = .036
    power(spot, "放映", 0, 380, 380)
    rng = Random(35)
    verts, faces = [], []
    for i in range(116):
        # Avoid clipping white flecks right at the spot's near field.
        t = rng.uniform(.105, .97)
        dx, dz = (rng.uniform(-.69, .69) * t for _ in range(2))
        p = start.lerp(end, t) + Vector((dx, 0, dz))
        r = rng.uniform(.0014, .0037)
        verts.extend([p + Vector(offset) for offset in ((-r, 0, -r), (r, 0, -r), (0, 0, r))])
        faces.append((i*3, i*3+1, i*3+2))
    dust = mesh("放映 · 尘粒", verts, faces, finish("悬尘 · 漫射", (.15, .17, .21), .94))
    for obj in (shaft, spot, dust):
        obj["beam"] = True
