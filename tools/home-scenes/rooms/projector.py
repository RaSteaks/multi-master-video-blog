"""35 mm pedestal projector. +Y points down the bench, the operator stands at +X."""
from math import asin, atan2, cos, hypot, pi, sin, tau

import bpy
from mathutils import Vector

from rooms.lab import cable, grain
from rooms.machining import assembly, disc, indicator, label, rod, turn
from standards import anchor, box, finish, graph, matrix, mesh, shader

SIDE = (1, 0, 0)
REAR = (0, -1, 0)
FRONT = (0, 1, 0)
SCALE = .842
LENS = Vector((-1.506, -1.735, 1.969))
SPOOLS = {"supply": (-.51, 1.991, .186), "takeup": (-.201, 1.16, .133)}


def build(screen):
    ray = screen - LENS
    yaw = -atan2(ray.x, ray.y)
    pitch = atan2(ray.z, hypot(ray.x, ray.y))
    origin = LENS - ray.normalized() * (.95*SCALE)
    # The projector and its cabinet share a casting scale. Derive the rise of
    # the concrete deck from the pivot height so the feet still meet the floor.
    base = origin.z - 1.893*SCALE
    cast = grain("铸铁 · 墨绿锤纹漆", (.038, .064, .067), .33, .53, .45, 380)
    enamel = finish("灯箱 · 蓝黑烤漆", (.021, .035, .049), .24, .52)
    shader(enamel).inputs['Clearcoat'].default_value = .36
    black = finish("放映 · 硫化橡胶", (.006, .008, .011), .61)
    nickel = grain("机头 · 镍钢", (.31, .36, .39), .31, .82, .23, 690)
    brass = finish("放映 · 旧黄铜", (.54, .292, .098), .29, .81)
    ivory = finish("放映 · 珐琅字", (.67, .61, .46), .46)
    amber = finish("放映 · 检视灯", (.35, .085, .012), .25, .25, (1, .26, .045))
    scene = bpy.context.scene
    previous = set(scene.collection.objects)
    with assembly("放映机总成", (origin.x, origin.y, base), (0, 0, yaw)) as machine:
        machine.scale = (SCALE,)*3
        rise = base/SCALE
        box("放映台 · 地台", (0, -.139, -rise/2), (1.26, 1.915, rise), cast, .021)
        box("放映台 · 下级踏步", (0, -1.241, -rise*.75), (1.26, .317, rise/2), black, .022)
        pedestal(cast, black, nickel, brass, amber)
        with assembly("放映 · 俯仰座", (0, 0, 1.893), (pitch, 0, 0)):
            # A single pitched axis passes through the lamp, gate and objective.
            box("承重导轨", (0, .02, -.289), (.515, 1.267, .087), cast, .022)
            for side in (-1, 1):
                rod("导轨 · 滑杆", (side*.21, -.55, -.241), (side*.21, .687, -.241), .023, nickel)
            lamp_house(enamel, black, nickel, brass, amber, ivory)
            head(cast, enamel, black, nickel, brass, ivory)
        # The reels hang on the operator side of the machine. There is no
        # fixed spoke geometry on either cheek: the canvas rotates between
        # the real hub and perforated flange.
        for key, (y, z, roll) in SPOOLS.items():
            rod("卷臂 · 摆架", (.195, .075, 1.58), (.244, y, z), .046, cast)
            rod("卷臂 · 拉筋", (.185, -.355, 1.57), (.225, y, z), .024, nickel)
            disc("卷臂 · 轴承", (.174, y, z), .074, .105, cast, SIDE, edge=.008)
            reel(key, y, z, roll, nickel, black, brass)
        threading(black, brass, nickel)
        cable("灯箱 · 排风管", [(-.14, -.354, 2.046), (-.18, -.405, 2.215),
                             (-.265, -.283, 2.294), (-.265, .035, 2.286), (-.225, .17, 2.069)], .045, black)
        for i in range(3):
            cable("灯箱 · 整流线", [(-.123+i*.063, -.618, 1.592), (-.15+i*.054, -.695, 1.493),
                                (-.16+i*.062, -.61, 1.247), (-.165+i*.061, -.513, 1.155)], .015, black)
            disc("整流线 · 压帽", (-.165+i*.061, -.495, 1.155), .026, .046, brass, REAR, edge=.004)
    for obj in set(scene.collection.objects) - previous:
        if obj.type in ('MESH', 'CURVE', 'FONT') and not obj.hide_render:
            obj["foreground"] = "projector"
    graph().update()
    for key in SPOOLS:
        rim = scene.objects["冲片 · " + key]
        anchor(key, [matrix(rim) @ v.co for v in rim.data.vertices], "ellipse")
    return LENS


def pedestal(cast, black, nickel, brass, amber):
    rubber = grain("放映台 · 防滑橡胶", (.023, .025, .031), .72, .05, .34, 245)
    box("放映台 · 水泥台基", (0, -.035, .16), (1.23, 1.64, .32), cast, .036)
    box("放映台 · 踏步", (0, -.89, .075), (1.23, .37, .15), rubber, .022)
    for y, z in ((-1.066, .14), (-.852, .30)):
        box("放映台 · 防滑收边", (0, y, z), (1.205, .036, .016), brass, .004)
        for x in (-.42, 0, .42):
            box("放映台 · 灯龛", (x, y-.008, z-.071), (.183, .024, .058), black, .011)
            indicator(box("放映台 · 踏步灯", (x, y-.022, z-.067), (.132, .005, .013), amber, .002),
                      "机灯", (.06, .54, 1.45))
    box("放映台 · 嵌面", (0, -.035, .324), (1.19, 1.585, .016), rubber, .006)
    box("放映台 · 侧面收边", (.616, -.04, .289), (.012, 1.562, .014), brass, .004)
    for y in (-.534, 0, .534):
        box("放映台 · 侧灯龛", (.613, y, .165), (.026, .236, .064), black, .008)
        indicator(box("放映台 · 侧阶灯", (.629, y, .161), (.006, .163, .016), amber, .002),
                  "机灯", (.06, .54, 1.45))
    for height, width, length, thick, mat in ((.375, .813, 1.134, .086, black), (.435, .764, 1.092, .058, cast),
                                               (.469, .71, 1.035, .014, nickel), (1.415, .51, 1.051, .084, cast),
                                               (1.467, .513, 1.043, .021, nickel), (1.513, .523, .954, .082, cast)):
        box("机座 · 法兰", (0, -.02, height), (width, length, thick), mat, min(.018, thick*.24))
    box("机座 · 承重箱体", (0, -.02, .927), (.491, .922, .926), cast, .039)
    box("整流柜 · 检修门", (0, -.492, .934), (.485, .039, .831), black, .021)
    box("整流柜 · 门板", (0, -.507, .934), (.469, .026, .803), cast, .018)
    box("整流柜 · 电源箱", (0, -.532, .999), (.465, .052, .302), black, .019)
    for x in (-.115, .115):
        box("整流柜 · 表圈", (x, -.564, 1.053), (.173, .023, .108), nickel, .009)
        indicator(box("整流柜 · 电表", (x, -.577, 1.053), (.152, .004, .087), amber, .0018),
                  "机灯", (.06, .54, 1.45))
        for i in range(-4, 5):
            angle = i*.192
            box("电表 · 表盘", (x+.079*sin(angle), -.58, 1.001+.079*cos(angle)),
                (.003, .002, .014 if i%2 == 0 else .008), black).rotation_euler.y = angle
        rod("电表 · 指针", (x, -.583, 1.012), (x+.356*x, -.583, 1.073), .0025, black)
    for i in range(5):
        disc("整流柜 · 保险丝", ((i-2)*.084, -.564, .923), .023, .029,
             brass if i == 0 else nickel, REAR, edge=.003)
    for i in range(8):
        box("整流柜 · 百叶", (0, -.526, .585+i*.027), (.392, .024, .014), black, .004).rotation_euler.x = -.23
    for i in range(7):
        box("机座 · 侧风道", (.262, .012, .566+i*.03), (.012, .512, .014), black, .004)
    for x in (-.239, .239):
        box("机座 · 侧围", (x, .018, .911), (.043, .737, .803), cast, .016)
        for y in (-.424, .343):
            box("机座 · 立筋", (x, y, .919), (.047, .038, .826), nickel, .008)
    disc("俯仰 · 轴肩", (.269, .041, 1.52), .101, .039, cast, SIDE, edge=.009)
    disc("俯仰 · 紧固螺母", (.302, .041, 1.52), .055, .021, brass, SIDE, steps=6)


def lamp_house(enamel, black, nickel, brass, amber, ivory):
    box("弧光灯箱", (0, -.284, -.026), (.49, .67, .462), enamel, .046)
    box("灯箱 · 后盖法兰", (0, -.612, -.026), (.505, .041, .455), nickel, .017)
    box("灯箱 · 后盖", (0, -.636, -.026), (.479, .054, .43), enamel, .022)
    box("灯箱 · 散热风道", (0, -.663, .004), (.387, .014, .23), black, .006)
    for i in range(9):
        box("灯箱 · 导风百叶", (0, -.68, -.094+i*.025), (.375, .036, .011), enamel, .003).rotation_euler.x = .39
    for x in (-.204, .204):
        for z in (-.197, .141):
            disc("灯箱 · 快拆螺钉", (x, -.66, z), .012, .013, nickel, REAR, edge=.002, steps=8)
    box("灯箱 · 铭牌", (0, -.665, -.176), (.291, .007, .074), brass, .003)
    label("35   /   4 PERF", (0, -.669, -.175), .035, black, (pi/2, 0, 0))
    box("灯箱 · 侧门", (.247, -.25, -.02), (.032, .54, .377), enamel, .013)
    for i in range(10):
        box("灯箱 · 侧风口", (.265, -.457+i*.022, -.06), (.011, .012, .211), black, .004)
    for z in (-.145, .108):
        disc("侧门 · 铰链", (.264, -.515, z-.041), .014, .095, nickel, edge=.003)
    for radius, x, mat in ((.094, .258, black), (.081, .275, brass), (.067, .286, enamel)):
        disc("氙灯 · 观察孔", (x, -.101, -.064), radius, .025, mat, SIDE, edge=.004)
    indicator(disc("氙灯 · 防护玻璃", (.311, -.101, -.064), .054, .005, amber, SIDE, edge=.002),
              "机灯", (.06, .54, 1.45))
    for i in range(-1, 2):
        box("氙灯 · 防护网", (.318, -.101+i*.028, -.064), (.005, .005, .094), black, .002)
    label("ARC", (.268, -.10, .056), .034, ivory, (pi/2, 0, pi/2))


def head(cast, enamel, black, nickel, brass, ivory):
    box("机头 · 间歇齿轮箱", (0, .269, -.033), (.427, .46, .47), cast, .035)
    box("机头 · 油浴盖", (.21, .25, -.028), (.065, .352, .409), enamel, .026)
    for y in (.115, .383):
        for z in (-.185, .134):
            disc("机头 · 大头螺钉", (.242, y, z), .014, .014, nickel, SIDE, steps=6)
    box("机头 · 片门", (.24, .441, .007), (.095, .086, .36), nickel, .01)
    box("片门 · 压片板", (.294, .438, .006), (.023, .059, .231), black, .006)
    rod("片门 · 搭扣", (.304, .411, .064), (.328, .356, .112), .012, brass)
    disc("机头 · 手轮座", (.24, .199, -.062), .126, .028, nickel, SIDE, edge=.006)
    disc("手动盘车 · 轮圈", (.319, .199, -.062), .118, .029, black, SIDE, inner=.091, edge=.009)
    disc("手动盘车 · 轴", (.258, .199, -.062), .041, .106, brass, SIDE, edge=.006)
    for i in range(3):
        a = tau*i/3
        rod("手动盘车 · 筋", (.333, .199, -.062), (.333, .199+.1*cos(a), -.062+.1*sin(a)), .01, nickel)
    disc("手动盘车 · 把手", (.34, .149, -.148), .021, .061, black, SIDE, edge=.007)
    for y, radius, length, mat in ((.46, .174, .104, cast), (.554, .151, .035, nickel),
                                    (.584, .122, .178, black), (.619, .132, .094, enamel),
                                    (.711, .13, .013, brass), (.756, .109, .103, nickel),
                                    (.84, .127, .085, enamel), (.918, .122, .01, brass)):
        disc("物镜 · 调焦筒", (0, y, 0), radius, length, mat, FRONT, edge=min(.006, length*.3))
    for i in range(40):
        a = i*tau/40
        rod("物镜 · 滚花", (.132*sin(a), .623, .132*cos(a)), (.132*sin(a), .707, .132*cos(a)), .005, nickel)
    disc("物镜 · 遮光环", (0, .927, 0), .125, .022, black, FRONT, .103, .004)
    glass = finish("物镜 · 多层镀膜", (.016, .117, .163), .096, .39, (.55, .81, 1))
    front = turn("物镜 · 前镜", (0, .95, 0), [(.105, -.028), (.104, -.019), (.08, -.009),
                 (.05, -.003), (0, 0), (0, -.028)], glass, FRONT)
    indicator(front, "放映", (0, 2.5, 2.5))
    # The camera sees the barrel at a grazing angle. A narrow blue-glass
    # chamfer catches the arc even when the front face turns away from it.
    indicator(disc("物镜 · 镀膜边缘", (0, .943, 0), .125, .007, glass, FRONT, inner=.115, edge=.003),
              "放映", (0, 2.5, 2.5))
    label("FOCUS", (.219, .257, .173), .023, ivory, (pi/2, 0, pi/2))


def reel(key, y, z, roll, nickel, black, brass):
    # The transfer plane is the same x for both spools, rollers and film.
    oxide = finish("醋酸片基 · " + key, (.071, .041, .022), .39, .36)
    disc("片卷", (.2975-.0175/SCALE, y, z), roll, .035/SCALE, oxide, SIDE, edge=.0015, steps=112)
    for i in range(15):
        r = roll - .001 - i*.0048
        disc("片卷 · 片层", (.2975+.0175/SCALE, y, z), r, .00075, black, SIDE, r-.0012, steps=96)
    for x in (.264, .319):
        disc("卷盘 · 卷边", (x, y, z), .249, .012, nickel, SIDE, .236, .003, 112)
        disc("卷盘 · 内缘", (x, y, z), .217, .012, nickel, SIDE, .21, .002, 112)
        # Punched web between continuous rolled edges. The holes go through
        # both flanges, so the rear one is visible in grazing light.
        verts, faces = [], []
        for i in range(40):
            for angle in ((i-.175)*tau/40, (i+.175)*tau/40):
                for u, r in ((x, .216), (x, .237), (x+.012, .237), (x+.012, .216)):
                    verts.append((u, y+r*cos(angle), z+r*sin(angle)))
            for face in ((0, 1, 2, 3), (7, 6, 5, 4), (1, 5, 6, 2), (3, 7, 4, 0), (2, 6, 7, 3), (0, 4, 5, 1)):
                faces.append(tuple(i*8+k for k in face))
        mesh("卷盘 · 冲孔", verts, faces, nickel)
    disc("冲片 · " + key, (.331, y, z), .248, .003, brass, SIDE, .244, .001, 112)
    for x, r, length, mat in ((.26, .061, .079, nickel), (.338, .051, .008, black),
                               (.345, .039, .014, brass), (.357, .022, .018, nickel)):
        disc("片盘 · 快锁", (x, y, z), r, length, mat, SIDE, edge=.003)
    box("片盘 · 蝶形螺母", (.378, y, z), (.014, .055, .012), black, .004).rotation_euler.x = .56


def threading(black, brass, nickel, loops=False):
    # Use cut-outs instead of painted dots. Each 4-perf frame travels 19 mm.
    film = finish("35 mm · 片基", (.16, .079, .026), .282, .391)
    # The film runs on the outer tangents, around the guide drums and
    # through the gate. Positive Z is up in this two-dimensional section.
    wheels = [SPOOLS["supply"], (.039, 2.154, .034), (.215, 2.16, .034),
              (.425, 2.15, .034), (.426, 1.817, .034), (.493, 1.72, .034),
              (.331, 1.616, .034), (.225, 1.525, .034), SPOOLS["takeup"]]
    if loops:
        wheels.pop(4)
    path = []
    for j, ((y, z, r), (ny, nz, nr)) in enumerate(zip(wheels, wheels[1:])):
        a = atan2(nz-z, ny-y) + pi/2 + asin((nr-r)/hypot(ny-y, nz-z))
        if loops and j == 3:
            # Leave the upper drum at its crown, bend back toward the gate
            # and run along the optical bench's pitched gate, not world Z.
            for k in range(1, 9):
                t = previous+(pi/2-previous)*k/8
                path.append((y+r*cos(t), z+r*sin(t)))

            def cubic(u, v, end):
                start = Vector(path[-1])
                for k in range(1, 41):
                    t = k/40
                    path.append(tuple(start*(1-t)**3+3*t*(1-t)**2*Vector(u)+3*t*t*(1-t)*Vector(v)+t**3*Vector(end)))

            pitch = bpy.context.scene.objects["放映 · 俯仰座"].rotation_euler.x

            def gate(d):
                return (.48475*cos(pitch)-d*sin(pitch), 1.893+.48475*sin(pitch)+d*cos(pitch))

            cubic((.646, 2.184), gate(.16), gate(.07))
            path.append(gate(-.058))
            cubic(gate(-.157), (.605, 1.833), (.554, 1.789))
            cubic((.53, 1.768), (ny+nr, nz+.035), (ny+nr, nz))
            previous = 0
            continue
        if j:
            delta = (a-previous+pi) % tau - pi
            for k in range(1, 9):
                t = previous+delta*k/8
                path.append((y+r*cos(t), z+r*sin(t)))
        else:
            path.append((y+r*cos(a), z+r*sin(a)))
        path.append((ny+nr*cos(a), nz+nr*sin(a)))
        previous = a
    for y, z, r in wheels[1:-1]:
        # The upper row is carried by a cast bracket bolted to the lamp
        # housing. Lower rollers share a stay with the intermittent gearbox.
        mount = (.182, min(y, .392), 2.01 if z > 2 else 1.772)
        rod("走片 · 轴架", mount, (.201, y, z), .028, black)
        disc("走片 · 导轮", (.185, y, z), r, .134, nickel, SIDE, edge=.004)
        disc("走片 · 轮缘", (.319, y, z), .045, .011, black, SIDE, edge=.003)
        disc("走片 · 轮轴", (.329, y, z), .018, .014, brass, SIDE, edge=.003)
        disc("走片 · 定位螺栓", (.342, y, z), .008, .005, nickel, SIDE, steps=6)
    # Resample by travelled length to keep the pitch constant on tight arcs.
    samples = [Vector((.2975, *path[0]))]
    pitch = .00475/SCALE
    remainder = 0
    for start, end in zip(path, path[1:]):
        a, b = Vector((.2975, *start)), Vector((.2975, *end))
        length = (b-a).length
        distance = pitch-remainder
        while distance <= length:
            samples.append(a.lerp(b, distance/length))
            distance += pitch
        remainder = length + pitch - distance
    samples.append(Vector((.2975, *path[-1])))
    verts, faces = [], []
    for a, b in zip(samples, samples[1:]):
        for left, right, stop in ((-.0175, -.016, 1), (-.016, -.013, .55), (-.013, .013, 1),
                                  (.013, .016, .55), (.016, .0175, 1)):
            faces.append(tuple(range(len(verts), len(verts)+4)))
            for x, k in ((left, 0), (right, 0), (right, stop), (left, stop)):
                verts.append(a.lerp(b, k) + Vector((x/SCALE, 0, 0)))
    mesh("走片 · 双排齿孔", verts, faces, film)


def refit(scene):
    from rooms.machining import retire
    from standards import light, power

    objects = scene.objects
    machine = objects["放映机总成"]
    black = objects["灯箱 · 排风管"].active_material
    brass = objects["走片 · 轮轴"].active_material
    nickel = objects["走片 · 导轮"].active_material
    existing = set(scene.collection.objects)
    for obj in list(objects):
        if obj.hide_render:
            continue
        name = obj.name.split(".")[0]
        if name in ("放映台 · 踏步灯", "放映台 · 侧阶灯"):
            side = name == "放映台 · 侧阶灯"
            outward = Vector(SIDE if side else REAR)
            start = obj.location + outward*.012
            lamp = light("踏步 · 下照", 'AREA', start, start+outward*.042-Vector((0, 0, .093)), (1, .34, .094))
            lamp.data.shape = 'RECTANGLE'
            lamp.data.size, lamp.data.size_y = (.145 if side else .119), .009
            lamp.data.spread = 1.85
            power(lamp, "机灯", .00003, .059 if side else .016, .27 if side else .076)
        elif name == "放映台 · 地台":
            # A tread below the three side lights catches their grazing pools.
            for v in obj.data.vertices:
                if v.co.x > 0:
                    v.co.x += .128
        elif name == "电表 · 指针":
            obj.location.y = -.5813
        elif name == "整流柜 · 保险丝":
            obj.location.y = -.558
        elif name == "俯仰 · 轴肩":
            obj.location.x = .2614
        elif name == "俯仰 · 紧固螺母":
            obj.location.x = .3004
        elif name == "片门 · 搭扣":
            retire(obj)
        elif name == "片门 · 压片板":
            obj.location = (.294, .515, .006)
            obj.dimensions.z = .122
        elif name.startswith("走片 · ") or name == "灯箱 · 排风管":
            retire(obj)
        elif name in ("丝印 · ARC", "丝印 · FOCUS", "丝印 · 35   /   4 PERF"):
            if name == "丝印 · ARC":
                obj.location.x = .26315
            elif name == "丝印 · FOCUS":
                obj.location.x = .24265
                obj.location.z = .149
            else:
                obj.location.y = -.66865
            obj.visible_shadow = False
    # Pressure shoe clamped to the gate, leaving a film-width slit.
    for dz in (-.043, .043):
        box("片门 · 连杆", (.251, .488, .006+dz), (.042, .07, .012), nickel, .002).parent = objects["放映 · 俯仰座"]
        box("片门 · 夹持", (.28, .508, .006+dz), (.039, .026, .012), nickel, .002).parent = objects["放映 · 俯仰座"]
    rod("片门 · 搭扣", (.304, .516, .035), (.338, .53, .071), .011, brass).parent = objects["放映 · 俯仰座"]
    threading(black, brass, nickel, loops=True)
    for obj in set(scene.collection.objects)-existing:
        if not obj.parent:
            obj.parent = machine
        if obj.type != 'LIGHT':
            obj["foreground"] = "projector"

    # The duct turns away from the operator, reaching the left wall at
    # normal incidence. Ribbed matte hose keeps the header dark.
    previous = set(scene.collection.objects)
    base = matrix(objects["放映 · 俯仰座"]) @ Vector((-.14, -.354, .203))
    hose = finish("排风 · 黑色织物", (.009, .011, .014), .93)
    shader(hose).inputs["Specular"].default_value = .055
    ring = finish("排风 · 发黑钢", (.025, .029, .033), .67, .43)
    path = [base, base+Vector((0, 0, .125))]
    for i in range(1, 19):
        angle = i*pi/36
        path.append(base+Vector((.165*(cos(angle)-1), 0, .125+.165*sin(angle))))
    end = Vector((-3.93, base.y, path[-1].z))
    path.append(end)
    cable("灯箱 · 排风管", path, .043, hose)
    disc("排风 · 法兰", end, .101, .018, ring, SIDE, edge=.005)
    disc("排风 · 卡箍", end+Vector((.018, 0, 0)), .048, .039, ring, SIDE, edge=.002)
    disc("排风 · 卡箍", base, .051, .044, ring, edge=.003)
    distance = .055
    for a, b in zip(path, path[1:]):
        length = (b-a).length
        while distance < length:
            disc("排风 · 波纹", a.lerp(b, distance/length), .0455, .006, hose, b-a, .041, .0018, 24)
            distance += .018
        distance -= length
    for obj in set(scene.collection.objects)-previous:
        obj["foreground"] = "projector"
