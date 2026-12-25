"""02. A 35 mm screening room with a separate projector and shaft pass."""
from math import cos, sin, tau
from random import Random

import bpy
from mathutils import Vector

from rooms import console, projector
from rooms.lab import grain
from rooms.machining import assembly, disc, indicator, turn
from standards import anchor, box, finish, graph, light, mesh, power, shader, volume

SCREEN = Vector((0, 1.693, 2.262))
WIDTH = 3.843
HEIGHT = WIDTH*9/16


def build(scene):
    # Preserve the old room as one disabled collection. Only the camera is
    # reused. Retired tags must not select old holdouts, masks or anchors.
    root = scene.collection
    archive = bpy.data.collections.new("02 · 旧审片室（存档）")
    for collection in list(root.children):
        archive.children.link(collection)
        root.children.unlink(collection)
    for obj in list(root.objects):
        archive.objects.link(obj)
        root.objects.unlink(obj)
    root.children.link(archive)
    archive.hide_render = archive.hide_viewport = True
    for collection in scene.camera.users_collection:
        collection.objects.unlink(scene.camera)
    root.objects.link(scene.camera)
    for obj in list(archive.all_objects):
        obj["retired"] = obj.hide_render = True
        for key in ("foreground", "beam", "bounce"):
            if key in obj:
                del obj[key]
    scene.objects["放映机总成"].name = "旧放映机总成"
    scene.name = "02 视频 · 放映厅"
    scene["states"] = ["dark", "beam", "house"]
    scene["sky"] = [[.002, .003, .005], [.01, .014, .023], [.024, .032, .044]]
    room()
    console.build()
    lens = projector.build(SCREEN)
    projection(lens)
    lighting()
    graph().update()


def fabric(name, color, axes):
    # The weave and pile are in local metres. Fine crossed yarns catch side
    # light while slower colour variation survives the smaller image sizes.
    mat = grain(name, color, .925, 0, .79, 221)
    tree = mat.node_tree
    noise = next(node for node in tree.nodes if node.type == 'TEX_NOISE')
    coords = next(node for node in tree.nodes if node.type == 'TEX_COORD')
    yarn = tree.nodes.new('ShaderNodeMath')
    yarn.operation = 'MULTIPLY'
    for i, axis in enumerate(axes):
        wave = tree.nodes.new('ShaderNodeTexWave')
        wave.bands_direction = axis
        wave.inputs['Scale'].default_value = 39 + 4*i
        wave.inputs['Distortion'].default_value = .81
        tree.links.new(coords.outputs['Object'], wave.inputs['Vector'])
        tree.links.new(wave.outputs['Fac'], yarn.inputs[i])
    pile = tree.nodes.new('ShaderNodeMixRGB')
    pile.inputs[0].default_value = .28
    tree.links.new(noise.outputs['Fac'], pile.inputs[1])
    tree.links.new(yarn.outputs[0], pile.inputs[2])
    tint = tree.nodes.new('ShaderNodeMixRGB')
    tint.inputs[1].default_value = (*[.47*v for v in color], 1)
    tint.inputs[2].default_value = (*[1.76*v for v in color], 1)
    tree.links.new(pile.outputs[0], tint.inputs[0])
    tree.links.new(tint.outputs[0], shader(mat).inputs['Base Color'])
    return mat


def room():
    cloth = fabric("吸音布 · 羊毛", (.036, .048, .071), "XZ")
    carpet = fabric("圈绒地毯", (.039, .042, .054), "XY")
    black = finish("黑绒 · 遮幅", (.003, .004, .006), .9)
    shader(black).inputs["Specular"].default_value = .09
    trim = finish("压条 · 熏黄铜", (.29, .166, .067), .38, .81)
    velvet = grain("丝绒 · 酒红", (.076, .009, .017), .85, .02, .58, 660)
    shader(velvet).inputs['Sheen'].default_value = .26
    box("放映厅 · 地毯", (0, -2.48, -.04), (8.23, 9.96, .08), carpet, .009)
    box("放映厅 · 背墙", (0, 2.261, 2.19), (8.4, .12, 4.38), cloth, .014)
    box("放映厅 · 天花", (0, -2.6, 4.26), (8.4, 10.2, .12), black, .01)
    for z, h in ((.41, .766), (1.628, 1.623), (3.319, 1.695)):
        for i in range(-5, 6):
            box("放映厅 · 吸音板", (i*.752, 2.155, z), (.738, .136, h), cloth, .013)
        for sign in (-1, 1):
            for i in range(9):
                y = 1.618-i*1.065
                box("放映厅 · 侧墙", (sign*4.01, y, z), (.16, 1.049, h), cloth, .014)
                box("侧墙 · 嵌条", (sign*3.932, y+.531, z), (.023, .01, h), trim, .004)
    amber = finish("壁灯 · 磨砂玻璃", (.31, .146, .052), .42, .05, (1, .47, .162))
    for sign in (-1, 1):
        box("放映厅 · 踢脚", (sign*3.916, -2.69, .099), (.061, 9.68, .191), black, .006)
        box("放映厅 · 黄铜线", (sign*3.883, -2.69, .187), (.009, 9.68, .009), trim, .003)
        box("顶部 · 遮光檐", (sign*3.753, -2.53, 3.83), (.428, 9.41, .29), cloth, .016)
        for y in (1.63, -.53, -2.69):
            box("侧灯 · 灯体", (sign*3.88, y, 2.076), (.151, .236, .591), trim, .024)
            indicator(box("侧灯 · 灯芯", (sign*3.792, y, 2.076), (.066, .139, .361), amber, .028),
                      "壁灯", (.009, .216, 1.013))
            for dz in (-.185, -.108, .108, .185):
                box("侧灯 · 格栅", (sign*3.761, y, 2.076+dz), (.039, .187, .015), trim, .006)
            for dz in (-1, 1):
                spot = light("壁灯 · 洗墙", 'SPOT', (sign*3.724, y, 2.076+dz*.21),
                             (sign*3.947, y, 2.076+dz*.87), (1, .423, .159))
                spot.data.spot_size, spot.data.spot_blend = 1.26, .81
                spot.data.shadow_soft_size = .06
                power(spot, "壁灯", .09, 3.3, 15)
        # Unequal fold depths and a slight flare at the hem avoid a row of
        # rigid tubes. Each curtain is a continuous, double-sided mesh.
        verts, faces = [], []
        for j in range(33):
            t = j/32
            for i in range(193):
                u = i/192
                a = (u*8.5 + .038*sin(4*t+u*9))*tau
                x = 2.144 + u*1.73 + .052*t
                y = 1.721 + (.079*cos(a)+.027*sin(2*a)+.028*sin(a*.43))*(1.28-.53*t)
                verts.append((sign*x, y, .044+.017*cos(a)+t*3.917))
                if i and j:
                    k = len(verts)-1
                    faces.append((k-194, k-193, k, k-1))
        curtain = mesh("侧幕 · 摺绒", verts, faces, velvet)
        for poly in curtain.data.polygons:
            poly.use_smooth = True
        speaker(sign, cloth, trim, black)
        box("放映厅 · 墙面压条", (sign*2.082, 2.036, 2.05), (.016, .022, 4.1), trim, .004)
        box("顶篷 · 窄灯槽", (sign*2.91, 1.381, 3.782), (1.48, .147, .072), black, .013)
        indicator(box("顶篷 · 间接光", (sign*2.91, 1.301, 3.78), (1.36, .014, .012), amber, .004),
                  "壁灯", (.009, .216, 1.013))
    box("顶篷 · 遮光", (0, 1.467, 3.991), (8.08, .488, .361), black, .02)
    box("幕框 · 窄边", SCREEN+Vector((0, .074, 0)), (WIDTH+.192, .091, HEIGHT+.192), trim, .017)
    box("幕框 · 黑绒遮幅", SCREEN+Vector((0, .027, 0)), (WIDTH+.169, .048, HEIGHT+.169), black, .009)
    points = [SCREEN+Vector((u*WIDTH/2, 0, v*HEIGHT/2)) for u, v in ((-1,-1), (1,-1), (1,1), (-1,1))]
    silver = finish("银幕 · 珠光", (.084, .092, .116), .72, .06, (.76, .86, 1))
    shader(silver).inputs["Sheen"].default_value = .18
    screen = mesh("放映厅 · 16∶9 银幕", points, [(0,1,2,3)], silver)
    screen["bounce"] = True
    power(screen, "银幕", .003, .066, .073)
    anchor("screen", points)


def speaker(sign, cloth, trim, black):
    steel = finish("监听 · 石墨", (.031, .036, .048), .4, .68)
    cone = finish("监听 · 复合纤维", (.16, .143, .121), .57, .32)
    with assembly("监听 · 吊架", (sign*2.66, .96, 1.702), (0, 0, -sign*.209)):
        box("监听 · 壁架", (0, .362, 0), (.122, .734, .43), steel, .017)
        box("监听 · 箱体", (0, 0, 0), (.544, .429, .926), steel, .044)
        box("监听 · 障板", (0, -.216, 0), (.501, .037, .883), black, .016)
        for z, radius in ((-.129, .203), (.231, .099)):
            axis = (0, -1, 0)
            disc("监听 · 悬边", (0, -.231, z), radius, .037, steel, axis, radius*.792, .011)
            disc("监听 · 压圈", (0, -.264, z), radius*.936, .007, trim, axis, radius*.902, .002)
            turn("监听 · 振膜", (0, -.237, z), [(radius*.813, .027), (radius*.769, .029),
                 (radius*.274, .005), (0, .004), (0, 0), (radius*.77, .022)], cone, axis)
            disc("监听 · 防尘帽", (0, -.242, z), radius*.346, .036, steel, axis, edge=.013)
        for x in (-.182, .182):
            for z in (-.376, .376):
                disc("监听 · 固定钉", (x, -.234, z), .01, .006, trim, (0, -1, 0), steps=8)
        box("监听 · 导向孔", (0, -.236, -.378), (.249, .014, .039), steel, .005)
        verts, faces = [], []
        for j in range(101):
            for x, z, w, h in ((-.233+j*.00466, 0, .00068, .83), (0, -.415+j*.0083, .467, .00068)):
                k = len(verts)
                verts.extend([(x+u*w, -.281, z+v*h) for u, v in ((-.5,-.5), (.5,-.5), (.5,.5), (-.5,.5))])
                faces.append((k, k+1, k+2, k+3))
        mesh("监听 · 细网罩", verts, faces, cloth)


def projection(lens):
    corners = [v.co.copy() for v in bpy.context.scene.objects["放映厅 · 16∶9 银幕"].data.vertices]
    # A sealed, convex pyramid. Each scattering ray starts at the principal
    # point of the front element and stops on the actual projection plane.
    shaft = mesh("放映 · 四棱锥", [lens, *corners], [(0, 1, 2), (0, 2, 3), (0, 3, 4), (0, 4, 1), (4, 3, 2, 1)],
                 volume("放映 · 空气", .039, (.72, .837, 1)))
    spot = light("氙灯 · 光束", 'SPOT', lens, SCREEN, (.686, .829, 1))
    spot.data.spot_size = 1.414
    spot.data.spot_blend = .154
    spot.data.shadow_soft_size = .041
    power(spot, "放映", 0, 504, 504)
    rng = Random(35)
    vertices, faces = [], []
    for i in range(246):
        t = rng.uniform(.081, .998)
        target = SCREEN + Vector((rng.uniform(-.49, .49)*WIDTH, 0, rng.uniform(-.49, .49)*HEIGHT))
        p = lens.lerp(target, t)
        r = rng.uniform(.001, .0041)
        vertices.extend([p+Vector(offset) for offset in ((-r, 0, -r), (r, 0, -r), (0, 0, r))])
        faces.append((i*3, i*3+1, i*3+2))
    dust = mesh("放映 · 浮尘", vertices, faces, finish("放映 · 悬尘", (.142, .16, .21), .91))
    for obj in (shaft, spot, dust):
        obj["beam"] = obj.hide_render = True


def lighting():
    def area(name, group, start, target, width, height, color, levels):
        obj = light(name, 'AREA', start, target, color)
        obj.data.shape = 'RECTANGLE'
        obj.data.size, obj.data.size_y = width, height
        power(obj, group, *levels)

    for sign in (-1, 1):
        area("暗槽 · 银幕背光", "幕墙", (sign*1.78, 1.858, 2.2), (sign*1.8, 2.24, 2.2),
             .17, 2.023, (.452, .657, 1), (.12, 8, 16))
        area("顶灯 · 侧幕", "幕墙", (sign*2.99, 1.13, 3.71), (sign*2.861, 1.72, 1.119),
             1.37, .184, (1, .451, .195), (.057, 2.3, 8))
        area("监听 · 侧光", "幕墙", (sign*1.787, -.13, 2.725), (sign*2.66, .82, 1.533),
             .34, .71, (.622, .769, 1), (.022, 2.3, 6.5))
    area("机身 · 冷轮廓", "机身", (-2.703, -1.723, 3.051), (-1.6, -2.824, 1.768),
         .531, 1.541, (.399, .639, 1), (.38, 48, 93))
    area("机身 · 工作灯", "机身", (-.475, -4.324, 2.847), (-1.651, -2.842, 1.52),
         .856, 1.05, (1, .699, .418), (.4, 11, 41))
    area("机身 · 柔光", "机身", (-2.916, -4.862, 2.23), (-1.795, -3.344, 1.251),
         1.53, 1.841, (.562, .711, .951), (.12, 7, 33))
    area("操作台 · 格栅柔光", "工作灯", (.69, -2.671, 2.899), (.073, -1.176, .904),
         2.782, .944, (1, .762, .542), (.47, 8.6, 66))
    area("操作台 · 银幕回光", "工作灯", (0, .223, 2.128), (0, -1.483, 1),
         2.676, .616, (.463, .721, 1), (.16, 13.6, 25))
    area("幕下 · 洗墙", "幕墙", (0, 1.609, 1.164), (0, 2.25, .53),
         3.68, .064, (.49, .684, 1), (0, 3, 8))


def bounce_receivers(scene):
    # Only the diffuse part of the furniture takes on the cover colour.
    # A specular image in a lens or a trackball would set a false white point.
    receivers = {}
    for obj in scene.objects:
        if obj.hide_render or "foreground" in obj or obj.get("bounce") or obj.type not in ('MESH', 'FONT', 'CURVE'):
            continue
        if obj.name.startswith("幕框"):
            obj.visible_shadow = obj.visible_diffuse = False
        value = .015
        if obj.name.startswith(("操作台", "调色", "参考屏")):
            value = .275
        elif obj.name.startswith("放映厅 · 地毯"):
            value = .051
        if value not in receivers:
            mat = finish("回光 · 漫反射", (value,)*3, 1)
            shader(mat).inputs['Specular'].default_value = 0
            receivers[value] = mat
        obj.active_material = receivers[value]
