"""04. A field monitor on the DIT's desk. Local origin is the front glass centre."""
from math import cos, pi, radians, sin, tan

import bpy
from standards import (add, anchor, box, configure, cylinder, finish, graph, illuminate, light,
                       matrix, mesh, power, shader)
from rooms.studio import title

ROOM = "04 · 监看工作台"
ARCHIVE = "04 · 光学台（存档）"
HEIGHT = 1.55
# The wider negative leaves room for both phone and landscape crops. The
# camera, web shader and DOM share the same plane at the front of the glass.
WIDTH, HEIGHT_LCD = .56, .35
TABLE = -.265


def build(scene):
    root = scene.collection
    if ROOM not in root.children:
        old = bpy.data.collections.new(ARCHIVE)
        for collection in list(root.children):
            old.children.link(collection)
            root.children.unlink(collection)
        for obj in list(root.objects):
            old.objects.link(obj)
            root.objects.unlink(obj)
        root.children.link(old)
        old.hide_render = old.hide_viewport = True
        for obj in old.all_objects:
            obj["retired"] = True
    else:
        group = root.children[ROOM]
        assert all(obj.get("monitor") for obj in group.objects) and not group.children, "Preserve manual additions before rebuilding 04"
        for obj in list(group.objects):
            bpy.data.objects.remove(obj, do_unlink=True)
        bpy.data.collections.remove(group)
    scene.name = "04 实验室 · 监看工作台"
    scene["states"] = ["night", "signal"]
    scene["sky"] = [[.015, .022, .046], [.038, .057, .091]]
    scene.world = bpy.data.worlds.new("04 · 夜班")
    scene.camera = add("主机位 04 · 监看工作台", bpy.data.cameras.new("35 mm"), (0, 0, 0))
    anchor("screen", [(x, 0, z) for x in (-WIDTH/2, WIDTH/2) for z in (-HEIGHT_LCD/2, HEIGHT_LCD/2)])
    furniture()
    background = set(root.objects)
    monitor(1.4 * 35 / 36)
    # The chassis is the only plane that moves towards the visitor. The desk,
    # feet and cables stay in the room, with the monitor's contact shadows.
    for obj in set(root.objects) - background:
        obj["foreground"] = "monitor"
    lighting()
    group = bpy.data.collections.new(ROOM)
    root.children.link(group)
    for obj in list(root.objects):
        group.objects.link(obj)
        root.objects.unlink(obj)
        obj["monitor"] = True
        if not obj.parent:
            obj.location.z += HEIGHT
    configure(scene, "lab")
    illuminate(scene, -1)
    graph().update()


def cable(name, points, radius, mat):
    curve = bpy.data.curves.new(name, 'CURVE')
    curve.dimensions = '3D'
    curve.resolution_u = 20
    curve.bevel_depth = radius
    curve.bevel_resolution = 4
    curve.materials.append(mat)
    path = curve.splines.new('BEZIER')
    path.bezier_points.add(len(points) - 1)
    for point, xyz in zip(path.bezier_points, points):
        point.co = xyz
        point.handle_left_type = point.handle_right_type = 'AUTO'
    # Auto interpolation would send a short arc underneath the tabletop.
    for point in path.bezier_points:
        if point.co.z < TABLE + .01:
            point.handle_left_type = point.handle_right_type = 'FREE'
            point.handle_left.z = point.handle_right.z = point.co.z
    return add(name, curve, (0, 0, 0))


def lead(name, socket, outlet, radius, mat, reaction, tension, bend, turn_y, exit_x):
    """Integrate a loaded elastic rod backwards from its free contact point."""
    from rooms.machining import rod
    x, y, z = outlet
    clamp = finish("弯头 · 护套", (.023, .026, .032), .51)
    # The offset elbow lives on the desk plate. No changes to the GLB.
    rod("线缆 · 接头", socket, (socket[0], y, socket[2]), .009, clamp)
    rod("线缆 · 弯头", (socket[0], y, socket[2]), (x, y, socket[2]), .008, clamp)
    rod("线缆 · 尾套", (x, y, socket[2]+.004), (x, y, z-.002), .006, clamp)

    # Planar Euler elastica. At lift-off the tangent is horizontal and
    # bending moment zero. Forces are divided by EI, w/EI = 250 m^-3.
    # The short socket boot takes up the remaining pitch at the plug.
    s = theta = curvature = run = height = 0
    rise = z-TABLE-radius
    arc = [(0, 0)]
    ds = .002
    while height < rise:
        curvature += ds*((reaction-250*s)*cos(theta)-tension*sin(theta))
        theta += ds*curvature
        step = min(ds, (rise-height)/sin(theta))
        run += step*cos(theta)
        height += step*sin(theta)
        s += ds
        if step == ds or step > .001:
            arc.append((run, height))
        else:
            arc[-1] = run, height
        assert s < .5
    flat = TABLE+radius
    points = [(x, y-run+u, flat+h) for u, h in reversed(arc)]
    assert turn_y < points[-1][1]
    # A short straight landing keeps vertical and horizontal curvatures
    # separate. Ease into the turn before sweeping towards the frame edge.
    side = 1 if exit_x > 0 else -1
    for i in range(49):
        angle = i*(pi/2-.052)/48
        points.append((x+side*bend*(1-cos(angle)), turn_y-bend*sin(angle), flat))
    px, py, _ = points[-1]
    points.append((exit_x, py-abs(exit_x-px)*tan(.052), flat))
    curve = bpy.data.curves.new(name, 'CURVE')
    curve.dimensions = '3D'
    curve.bevel_depth = radius
    curve.bevel_resolution = 6
    curve.materials.append(mat)
    spline = curve.splines.new('POLY')
    spline.points.add(len(points)-1)
    for point, xyz in zip(spline.points, points):
        point.co = (*xyz, 1)
    return add(name, curve, (0, 0, 0))


def grain(name, rgb, rough, metallic, strength, scale):
    mat = finish(name, rgb, rough, metallic)
    tree = mat.node_tree
    coords = tree.nodes.new("ShaderNodeTexCoord")
    noise = tree.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = scale
    noise.inputs["Detail"].default_value = 2
    bump = tree.nodes.new("ShaderNodeBump")
    bump.inputs["Distance"].default_value = .00013
    bump.inputs["Strength"].default_value = strength
    tree.links.new(coords.outputs["Object"], noise.inputs["Vector"])
    tree.links.new(noise.outputs["Fac"], bump.inputs["Height"])
    tree.links.new(bump.outputs[0], shader(mat).inputs["Normal"])
    return mat


def furniture():
    felt = grain("吸音毡", (.055, .076, .105), .92, 0, .6, 800)
    wall = grain("夜蓝墙", (.022, .035, .053), .83, 0, .4, 270)
    steel = finish("支架", (.077, .082, .097), .32, .85)
    rubber = finish("护套", (.009, .009, .012), .56)
    desk = grain("亚光桌面", (.060, .072, .083), .51, .45, .35, 900)
    box("后墙", (0, .62, .22), (4, .03, 2.15), wall)
    box("工作台", (0, -.20, TABLE-.035), (3.5, 1.5, .07), desk, .005)
    box("实验室 · 地面", (0, 0, -1.59), (5, 5, .08), wall)
    for x in (-1.4, 1.4):
        box("工作台 · 侧架", (x, -.2, -(.335+HEIGHT)/2), (.06, .93, HEIGHT-.335), steel)
    for i in range(50):
        x = -.45 + i * .025
        box("消声格栅", (x, .579, .20), (.0175, .052, 1.65), felt, .002)
    for x in (-.193, .193):
        box("监看器 · 脚", (x, .017, TABLE+.005), (.093, .159, .008), steel, .003)
        box("监看器 · 脚垫", (x, .017, TABLE+.001), (.082, .146, .002), rubber, .0008)
        box("监看器 · 托臂", (x, .031, TABLE+.037), (.029, .028, .064), steel, .002)

    # A pair of compact recording decks and coiled SDI leads, below the text.
    alloy = grain("铝 · 录机", (.12, .126, .146), .38, .79, .28, 1250)
    panel = finish("录机 · 黑色面板", (.021, .025, .033), .4, .56)
    orange = finish("琥珀色信号线", (.60, .11, .024), .46)
    lamp = finish("录机 · 数据灯", (.3, .09, .012), emission=(1, .28, .035))
    for i in range(2):
        z = TABLE+.02+i*.039
        for x in (-.561, -.397):
            for y in (-.039, .109):
                cylinder("录机 · 脚垫", (x, y, TABLE+.0375*i), (x, y, z-.0175), .011, rubber, .00045)
        box("录机", (-.479, .035, z), (.208, .192, .035), alloy, .005)
        box("前面板", (-.479, -.061, z), (.198, .003, .028), panel, .0014)
        box("卡槽", (-.492, -.063, z+.003), (.106, .001, .005), rubber, .0004)
        for j in range(6):
            box("散热孔", (-.417+j*.0043, -.063, z), (.002, .001, .013), rubber, .0004)
        for j in range(23):
            box("侧面风道", (-.3748, -.046+j*.005, z), (.001, .0023, .02), rubber, .0004)
        title("CFexpress", (-.523, -.0626, z-.0065), .0047, steel)
        led = box("读写", (-.56, -.0635, z+.003), (.007, .0012, .0016), lamp, .0005)
        power(led, "录机", .12, 3.6)
    lead("SDI", (-.27, .072, -.09), (-.306, .125, -.104), .0032, orange, 88, 45, .083, -.073, -1.05)
    lead("电源线", (.25, .072, -.09), (.311, .121, -.104), .0034, rubber, 93, 45, .078, -.066, .95)
    lead("同步线", (-.385, .131, -.207), (-.366, .150, -.216), .0028, rubber, 291, 0, .044, -.067, -1)


def monitor(scene_distance):
    shell = grain("外壳 · 枪灰", (.115, .135, .155), .38, .76, .37, 1350)
    trim = finish("阳极氧化铝", (.053, .064, .078), .36, .8)
    dark = finish("遮光框", (.009, .012, .016), .49, .18)
    silver = finish("亮边", (.38, .41, .43), .28, .86)
    ink = finish("丝印", (.48, .52, .57), .56)
    key = finish("按键", (.13, .142, .157), .43, .35)
    accent = finish("橙色确认键", (.8, .145, .018), .38, .1)
    glow = finish("电源指示灯", (.32, .075, .013), emission=(1, .22, .032))
    glass = finish("监看屏 · 待机", (.0015, .0023, .0031), .27, .3)
    box("后壳", (0, .039, -.014), (.595, .066, .408), shell, .009)
    box("壳体接线", (0, .007, -.014), (.589, .004, .404), dark, .002)
    box("前壳", (0, .002, -.014), (.594, .010, .406), shell, .004)
    box("屏幕 · 内沿", (0, -.0031, 0), (.574, .003, .364), trim, .0014)
    box("屏幕 · 密封圈", (0, -.0044, 0), (.565, .002, .355), dark, .0009)
    fit = 1 - .0061 / scene_distance
    box("屏幕 · 玻璃", (0, -.0056, 0), (WIDTH*fit, .001, HEIGHT_LCD*fit), glass, .0004)
    # Hex socket screws. The inner sockets carry no specular highlights.
    for x in (-.288, .288):
        for z in (-.207, -.01, .179):
            cylinder("埋头螺钉", (x, -.003, z), (x, -.0036, z), .00325, trim, .0003)
            cylinder("螺孔", (x, -.0036, z), (x, -.0038, z), .00135, dark)
    for side in (-1, 1):
        x = side*.301
        for z in (-.09, .093):
            box("提手座", (x, .002, z), (.017, .027, .03), trim, .002)
        cable("防撞提手", [(x, .005, -.09), (x, -.02, -.089), (x, -.029, -.077),
                      (x, -.029, .079), (x, -.02, .092), (x, .005, .093)], .004, shell)

    z = -.1978
    box("控制条 · 内沿", (.001, -.0031, z), (.561, .002, .031), trim, .001)
    for x in (-.249, .244):
        for i in range(12):
            box("散热槽", (x-.021+i*.00375, -.0043, z), (.0018, .001, .014), dark, .0004)
    # Raised keys on a common black rail, with a power lamp at its left end.
    box("开关座", (-.138, -.0046, z), (.141, .002, .019), dark, .0009)
    for i in range(7):
        x = -.198 + .02*i
        box("按键", (x, -.0074, z), (.017, .005, .013), accent if i == 0 else key, .00135)
        if i:
            box("标记", (x, -.01, z+.0025), (.0047, .0003, .0006), ink)
    led = box("通电", (-.057, -.0047, z), (.006, .0015, .0017), glow, .0007)
    power(led, "指示灯", .06, 8)
    for i, rgb in enumerate(((.77, .77, .76), (.92, .64, .12), (.08, .6, .68), (.17, .64, .27),
                             (.64, .16, .42), (.75, .1, .06), (.08, .17, .65))):
        box("色标", (-.026+i*.0036, -.00465, z), (.00345, .001, .0062), finish("色块", rgb))
    title("REFERENCE", (.022, -.0042, z), .006, ink)
    for i, label in enumerate(("R", "G", "B", "Y")):
        x = .082 + i*.039
        cylinder("旋钮 · 底座", (x, -.004, z), (x, -.006, z), .0123, dark, .0008)
        cylinder("旋钮 · 金属环", (x, -.006, z), (x, -.008, z), .0102, silver, .0006)
        cylinder("旋钮", (x, -.008, z), (x, -.018, z), .0096, trim, .001)
        cylinder("旋钮 · 端盖", (x, -.018, z), (x, -.0184, z), .008, shell, .00015)
        box("旋钮 · 白线", (x, -.01865, z+.0054), (.00095, .00055, .0045), ink)
        title(label, (x-.015, -.0042, z), .0048, ink)


def lighting():
    def area(name, origin, target, size, color, low, high):
        lamp = light(name, 'AREA', origin, target, color)
        lamp.data.shape = 'RECTANGLE'
        lamp.data.size, lamp.data.size_y = size
        power(lamp, name, low, high)

    area("冷光 · 柔光箱", (-.61, -.57, .57), (0, 0, .03), (.42, .72), (.59, .81, 1), 1.5, 7)
    area("冷光 · 轮廓", (.02, .20, .48), (0, .02, -.2), (.95, .21), (.50, .78, 1), 1.1, 8)
    area("台面回光", (0, -.014, -.158), (0, -.06, TABLE), (.51, .025), (.62, .8, 1), .01, .82)
    area("蓝光 · 背墙", (-.25, .13, .08), (-.14, .57, .08), (.26, .44), (.14, .5, 1), .38, 2.2)
    area("暖光 · 栅格", (.25, .30, .036), (.56, .56, .07), (.11, .48), (1, .29, .056), .12, 9.6)
    area("暖光 · 轮廓", (.63, -.37, -.05), (0, 0, -.14), (.06, .62), (1, .55, .24), .48, 5.2)

    # Narrow spill from the same window as the preceding moonlit print.
    moon = light("月光", 'SPOT', (-1.95, -.24, .87), (-.70, .6, .02), (.32, .62, 1))
    moon.data.spot_size = radians(22)
    moon.data.spot_blend = .7
    moon.data.shadow_soft_size = .024
    power(moon, "月光", 6, 34)
    slat = finish("窗棂", (.006, .008, .014))
    for i in range(-4, 5):
        bar = box("窗影", (.5*(moon.location.x-.70), .18, .445+i*.092), (.58, .01, .051), slat)
        bar.rotation_euler.y = radians(18)


def export_monitor(scene, out):
    # Project the two Cycles exposures onto the real case during the push in.
    # Positions suffice. The silkscreen and shallow relief are in the plates.
    groups = {"Case": ([], []), "Handles": ([], []), "Controls": ([], [])}
    deps = graph()
    for obj in scene.collection.children[ROOM].objects:
        if "foreground" not in obj or obj.type == "FONT":
            continue
        group = "Case"
        if obj.type == 'CURVE' or obj.name.startswith("提手座"):
            group = "Handles"
        elif obj.name.startswith(("旋钮", "按键", "开关座")):
            group = "Controls"
        elif obj.location.y < -.003 and obj.dimensions.x < .2:
            continue
        vertices, faces = groups[group]
        start = len(vertices)
        evaluated = obj.evaluated_get(deps)
        source = evaluated.to_mesh()
        transform = matrix(obj)
        for v in source.vertices:
            xyz = transform @ v.co
            vertices.append((xyz.x, xyz.y, xyz.z - HEIGHT))
        for face in source.polygons:
            faces.append(tuple(start + i for i in face.vertices))
        evaluated.to_mesh_clear()

    bpy.ops.object.select_all(action='DESELECT')
    meshes = []
    for name, (vertices, faces) in groups.items():
        obj = mesh(name, vertices, faces, None)
        obj.select_set(True)
        meshes.append(obj)
    graph().update()
    bpy.ops.export_scene.gltf(filepath=str(out / "monitor.glb"), export_format='GLB',
                              use_active_scene=True, use_selection=True, export_animations=False,
                              export_normals=False, export_materials='NONE', export_texcoords=False, export_yup=True)
    for obj in meshes:
        bpy.data.objects.remove(obj, do_unlink=True)


def dress(scene):
    from rooms.machining import disc, indicator

    # Compact two-channel field meter on the upper recording deck. The
    # feet clear the vents. No part follows the travelling monitor.
    rubber = scene.objects["卡槽"].active_material
    alloy = grain("监听表 · 氧化铝", (.105, .118, .137), .34, .72, .31, 1070)
    nickel = finish("监听表 · 镍", (.4, .44, .49), .30, .83)
    lens = finish("监听表 · 滤色片", (.008, .015, .016), .23)
    top = max(o.location.z+o.dimensions.z/2 for o in scene.objects if o.name.partition('.')[0] == "录机")
    for x in (-.548, -.410):
        for y in (-.028, .08):
            disc("监听表 · 机脚", (x, y, top), .009, .006, rubber, edge=.0009)
    z = top+.026
    box("监听表 · 机壳", (-.479, .027, z), (.184, .148, .04), alloy, .004)
    # A short rear patch lead turns on a 22 mm radius between the two
    # strain reliefs. Its plane is well to the left of the SDI elbow.
    for y, h in ((.101, z), (.131, z-.044)):
        disc("监听表 · 尾套", (-.535, y, h), .005, .154-y, rubber, (0, 1, 0), edge=.0007)
    link = cable("监听表 · 跳线", [(-.535, .154+.022*sin(i*pi/8), z-.022+.022*cos(i*pi/8))
                               for i in range(9)], .002, rubber)
    for end in (link.data.splines[0].bezier_points[0], link.data.splines[0].bezier_points[-1]):
        end.handle_left_type = end.handle_right_type = 'FREE'
        end.handle_left.z = end.handle_right.z = end.co.z
    box("监听表 · 面板", (-.479, -.048, z), (.177, .002, .033), rubber, .0009)
    box("监听表 · 玻璃", (-.49, -.0495, z), (.093, .001, .021), lens, .00045)
    axis = (0, -1, 0)
    # Recess the headphone jack into a separate sleeve. The encoder's
    # index belongs on the rotating cap, clear of the mounting bezel.
    disc("监听表 · 插座", (-.552, -.049, z), .009, .004, nickel, axis, .004, .0007, 6)
    disc("监听表 · 插孔", (-.552, -.053, z), .006, .002, alloy, axis, .0035, .0003)
    disc("监听表 · 刻盘", (-.417, -.049, z), .014, .003, nickel, axis, edge=.0006)
    disc("监听表 · 旋钮", (-.417, -.052, z), .012, .011, alloy, axis, edge=.0013)
    box("监听表 · 游标", (-.417, -.0631, z+.007), (.0013, .0002, .006), nickel)
    green = finish("监听表 · 信号", (.008, .095, .058), emission=(.02, 1, .53))
    amber = finish("监听表 · 峰值", (.15, .038, .003), emission=(1, .37, .04))
    for side, peak in ((1, 15), (-1, 12)):
        for i in range(18):
            mat = green if i < 12 else amber
            if i >= peak:
                mat = lens
            segment = box("监听表 · 电平", (-.529+.0046*i, -.0501, z+side*.004),
                          (.00335, .0002, .0043), mat, .00005)
            if i < peak:
                indicator(segment, "监听表", (0, 1.65))
    # A narrow strip models the integrated flux from the active segments,
    # with no additional virtual source reflected on the reference glass.
    glow = light("监听表 · 回光", 'AREA', (-.493, -.051, z), (-.493, -.106, 1.285), (.08, 1, .61))
    glow.data.shape = 'RECTANGLE'
    glow.data.size, glow.data.size_y = .064, .009
    glow.visible_glossy = False
    power(glow, "监听表", 0, .007)
