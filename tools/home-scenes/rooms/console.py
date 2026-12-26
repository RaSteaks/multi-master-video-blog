"""Three-module colour desk with independent deck and display bridge angles."""
from math import cos, pi, radians, sin, tau

from rooms.lab import cable, grain
from rooms.machining import assembly, disc, indicator, label, rod, turn
from rooms.scopes import display, displays
from standards import bevel, box, finish, mesh, shader

TOP = .792
FRONT = -1.492
HINGE = .858
ANGLE = radians(24)
YAW = radians(10)
DEPTH = .448


def build():
    alloy = grain("喷砂 · 太空灰", (.121, .146, .185), .38, .72, .27, 830)
    silver = finish("刻度 · 磨砂镍", (.56, .607, .637), .321, .78)
    black = finish("控制台 · 炭黑", (.012, .016, .021), .374, .19)
    key = finish("控制台 · 键帽", (.054, .066, .087), .417, .25)
    leather = grain("操作台 · 细纹皮革", (.042, .025, .018), .626, .03, .83, 531)
    brass = finish("操作台 · 黄铜嵌边", (.507, .249, .067), .313, .827)
    white = finish("控制台 · 印刷", (.748, .768, .746), .56)
    mint = finish("控制台 · 确认", (.08, .231, .206), .33, .22, (.053, .893, .756))
    signals = displays()
    table(black, leather, brass, alloy, mint)
    for side, name in ((-1, "LOG"), (1, "OUT")):
        x = side*1.203
        with assembly("参考屏 · " + name, (x, -.804, 1.020), (radians(84), 0, -side*.166)):
            box("参考屏 · 外壳", (0, 0, -.026), (.622, .361, .046), black, .014)
            box("参考屏 · 金属边", (0, .004, -.004), (.594, .335, .006), alloy, .002)
            display(name, signals[name], (0, .006, 0), .579, .316)
            label(name, (0, -.166, 0), .016, silver)
            indicator(disc("参考屏 · 状态", (.267, -.165, .001), .004, .002, mint), "按键", (.008, .184, .661))
        box("参考屏 · 支架", (x, -.743, .876), (.086, .087, .169), alloy, .011)
        box("参考屏 · 脚", (x, -.752, .804), (.425, .254, .024), black, .011)
        for i in range(2):
            cable("参考屏 · 束线", [(x+.115+i*.032, -.756, .957), (x+.115+i*.032, -.652, .829),
                                (x+.079+i*.023, -.561, .806), (x+.059+i*.022, -.382, .807),
                                (x+.059+i*.022, -.324, .735), (x+.059+i*.022, -.345, .614)], .007, black)
    accessories(black, key, alloy, leather, silver, white, brass)
    surface(black, key, alloy, silver, signals)


def surface(black, key, alloy, silver, signals):
    graphite = grain("调色 · 阳极氧化铝", (.062, .076, .098), .39, .66, .12, 1240)
    glass = finish("调色 · 黑玻璃", (.005, .009, .016), .39, .18)
    shader(glass).inputs["Specular"].default_value = .11
    ruby = finish("调色 · 透光字", (.32, .026, .011), .37, .14, (1, .034, .012))
    cyan = finish("调色 · 液晶字", (.033, .241, .521), .32, .07, (.06, .63, 1))
    ball = finish("调色 · 黑曜石", (.023, .035, .056), .153, .38)
    shader(ball).inputs["Clearcoat"].default_value = .58
    # The wings turn towards the operator. Flare the centre shell to meet
    # their inside edges all the way from the wrist rest to the LCD bridge.
    for side, name in ((0, "主控"), (-1, "划像"), (1, "搜索")):
        with assembly("调色 · " + name, (side*.604, FRONT, HINGE), (0, 0, -side*YAW)):
            front = .204*sin(YAW) if not side else 0
            width = .408 if side else .792
            rear = width if side else width + 2*DEPTH*cos(ANGLE)*sin(YAW)
            with assembly("调色 · 斜面", (0, front, 0), (ANGLE, 0, 0)):
                shell(width, rear, graphite, alloy, black)
                if side:
                    wing(side, key, ruby, black, silver, graphite)
                else:
                    for i, mode in enumerate(("LIFT", "GAMMA", "GAIN", "OFFSET")):
                        x = (i-1.5)*.176
                        trackball(x, .239 if i in (0, 3) else .201, mode, ball, graphite, black, silver, key, ruby)
                    for sign in (-1, 1):
                        for row in range(3):
                            knob(sign*.389, .147+.091*row, graphite, black, silver)
            with assembly("调色 · 显控桥", (0, front+DEPTH*cos(ANGLE), DEPTH*sin(ANGLE)),
                          (radians(68), 0, 0)):
                case = box("调色 · 桥壳", (0, .094, -.034), (rear, .228, .063), alloy, .018)
                face = box("调色 · 黑晶面板", (0, .097, -.006), (rear-.015, .207, .012), glass, .006)
                if side:
                    # Slope just the upper edge of each wing. Keep the entire
                    # lower edge seated on the deck, including the outer corner.
                    for part in (case, face):
                        for vertex in part.data.vertices:
                            if vertex.co.y > 0 and side*vertex.co.x > 0:
                                vertex.co.y -= .022
                    banks = [(-side*.014, "WINDOW" if side < 0 else "SIZING")]
                else:
                    banks = [(-.286, "WFM"), (0, "VEC"), (.286, "NODE")]
                offset = -.006 if side else 0
                channels = ("X", "Y", "Z", "ROT") if side else ("Y", "R", "G", "B")
                for x, mode in banks:
                    display(mode, signals[mode], (x, .151+offset, .001), .232, .064)
                    indicator(label({"WFM": "LIFT", "VEC": "GAMMA", "NODE": "GAIN"}.get(mode, mode),
                                    (x, .173+offset, .0015), .016, cyan), "按键", (.009, .38, 1.12))
                    for i, channel in enumerate(channels):
                        indicator(label(channel, (x-.026+.04*i, .148+offset, .0015), .014, cyan),
                                  "按键", (.009, .38, 1.12))
                    for col in range(4):
                        kx = x+(col-1.5)*.058
                        knob(kx, .092, graphite, black, silver)
                        if not side:
                            knob(kx, .047, graphite, black, silver)
                        else:
                            button(kx, .049, key, cyan, ("X", "Y", "Z", "R")[col])
                        button(kx, .009, key, cyan, ("PREV", "SET", "NEXT", "RST")[col])


def shell(width, rear, graphite, alloy, black):
    # Cut back the front corners of the wider module. The skirt meets the
    # horizontal desk even though its top follows the inclined surface.
    w, r = width/2, rear/2
    outline = [(-w, 0), (w, 0)]
    if rear > width:
        outline = [(-w, 0), (-.267, -.066), (.267, -.066), (w, 0)]
    outline += [(r, DEPTH), (-r, DEPTH)]
    n = len(outline)
    for name, top, bottom, mat, edge in (("底座", -.025, None, black, .007),
                                          ("包边", -.009, -.029, alloy, .006),
                                          ("操作面", 0, -.012, graphite, .005)):
        vertices = [(x, y, bottom if bottom is not None else (TOP-HINGE-y*sin(ANGLE))/cos(ANGLE))
                    for x, y in outline] + [(x, y, top) for x, y in outline]
        faces = [tuple(reversed(range(n))), tuple(range(n, 2*n))]
        faces.extend((i, (i+1)%n, (i+1)%n+n, i+n) for i in range(n))
        bevel(mesh("调色 · " + name, vertices, faces, mat), edge)


def button(x, y, key, ink, text, angle=0):
    box("调色 · 快捷键", (x, y, .008), (.033, .033, .016), key, .003).rotation_euler.z = angle
    # The light pipe shares the legend material and follows its dimmer.
    box("调色 · 导光边", (x+.013*sin(angle), y-.013*cos(angle), .0161),
        (.024, .002, .0003), ink).rotation_euler.z = angle
    indicator(label(text, (x, y, .0164), .011, ink, (0, 0, angle)), "按键", (.009, .38, 1.12))


def trackball(x, y, mode, ball, graphite, black, silver, key, ruby):
    disc("调色 · 轴座", (x, y, .001), .081, .013, black, edge=.004)
    disc("调色 · 轮缘", (x, y, .011), .078, .005, silver, inner=.071, edge=.001)
    # Dished jog ring with a rolled inner edge, around a recessed glass ball.
    turn("调色 · 梭环", (x, y, .015), [(.077, 0), (.077, .009), (.074, .014), (.068, .017),
         (.059, .018), (.05, .015), (.043, .009), (.04, .003), (.04, 0)], graphite)
    disc("调色 · 球窝", (x, y, .012), .044, .008, black, inner=.037, edge=.002)
    r = .038
    turn("调色 · 轨迹球 " + mode, (x, y, .019),
         [(r*cos(i*pi/48), r*sin(i*pi/48)) for i in range(-24, 25)], ball)
    rows = (1, -1) if mode in ("LIFT", "OFFSET") else (1,)
    for sign in rows:
        radius = .126 if sign > 0 else .107
        for i, text in enumerate(("-", mode, "+") if sign > 0 else ("RGB", "ALL", "Y")):
            a = (i-1)*.042/radius
            button(x+radius*sin(a), y+sign*radius*cos(a), key, ruby, text, -sign*a)


def knob(x, y, graphite, black, silver):
    disc("调色 · 旋钮底座", (x, y, .001), .021, .005, black, edge=.002, steps=24)
    disc("调色 · 编码器", (x, y, .005), .016, .027, graphite, edge=.003, steps=32)
    disc("调色 · 顶帽", (x, y, .032), .013, .001, black, steps=32)
    box("调色 · 指示线", (x, y+.009, .033), (.002, .009, .0006), silver)


def wing(side, key, ruby, black, silver, graphite):
    # Gaps between banks separate navigation, memories and the numeric pad.
    if side < 0:
        rows = [
            "REF MEM A B C D E F G H", "STL GRB 1 2 3 4 5 6 7 8",
            "IN OUT PRE PST SRC REC", "CUT ADD HSL KEY LOG RAW",
            "DEL INS RGB YUV CUR MIX", "UP DN ON OFF ALL SEL",
            "TRK WIN PAN TLT SIZ ROT", "F1 F2 F3 F4 F5 F6 A B C D",
            "F7 F8 F9 F10 F11 F12 HLD RST REV INV",
        ]
        box("调色 · 推杆槽", (.112, .233, .001), (.016, .182, .004), black, .002)
        for i in range(11):
            box("调色 · 渐变刻度", (.085, .157+.015*i, .002), (.014 if i%5==0 else .007, .002, .001), silver)
        rod("调色 · 划像臂", (.112, .242, .002), (.112, .194, .061), .008, silver)
        rod("调色 · T 杆", (.049, .194, .061), (.175, .194, .061), .017, graphite)
        for x in (.051, .168):
            disc("调色 · 杆端", (x, .194, .061), .0175, .005, silver, (1, 0, 0))
    else:
        rows = [
            "CLP FLG MRK NOD DEL NEW INS PRE NXT SEL", "ORG MEM PW REF ADD SUB +1 +8 NUM DIV",
            "IN - - - - OUT 7 8 9 MUL", "- - - - - - 4 5 6 SUB",
            "- - - - - - 1 2 3 ADD", "- - - - - - CLR 0 DOT ENT",
            "REV J K L FWD END KEY DYN STA RST", "BEG PREV STOP PLAY NEXT END Z X C V",
            "SET IN OUT LOOP REC ESC FX GRD MIX RAW",
        ]
        x, y = -.075, .234
        disc("调色 · 搜索轮座", (x, y, .001), .08, .01, black, edge=.003)
        disc("调色 · 搜索轮光圈", (x, y, .011), .074, .002, ruby, inner=.071)
        disc("调色 · 搜索轮", (x, y, .012), .071, .029, graphite, edge=.005, steps=80)
        for i in range(48):
            a = tau*i/48
            disc("调色 · 滚花", (x+.070*cos(a), y+.070*sin(a), .016), .002, .024, black, steps=8)
        turn("调色 · 搜索轮盖", (x, y, .041), [(0, 0), (.064, 0), (.06, .002), (0, .002)], black)
        disc("调色 · 拨钮", (x-.03, y-.026, .043), .015, .015, graphite, edge=.004)
    for row, keys in enumerate(rows):
        y = .397-.04*row-.011*(row>=2)-.011*(row>=6)
        for col, text in enumerate(keys.split()):
            if text != "-":
                x = (col-4.5)*.037 + (.005 if col>=6 else -.005)
                button(x, y, key, ruby, text)


def table(black, leather, brass, alloy, mint):
    box("操作台 · 台面", (0, -1.026, TOP-.049), (3.642, 1.297, .098), leather, .021)
    box("操作台 · 封边", (0, -1.676, .737), (3.607, .012, .012), brass, .004)
    box("操作台 · 走线槽", (0, -.44, .626), (3.23, .162, .129), black, .012)
    for side in (-1, 1):
        x = side*1.367
        box("操作台 · 机柜", (x, -1.032, .363), (.567, .971, .653), black, .027)
        box("操作台 · 地脚", (x, -1.032, .048), (.48, .83, .096), alloy, .017)
        for j in range(4):
            z = .187+j*.136
            box("操作台 · 机架", (x, -1.519, z), (.504, .039, .119), alloy, .009)
            for i in range(9):
                box("操作台 · 风道", (x-.152+.031*i, -1.541, z), (.015, .009, .064), black, .003)
            for sign in (-1, 1):
                rod("操作台 · 拉手", (x+sign*.22, -1.566, z-.036), (x+sign*.22, -1.566, z+.036), .009, black)
                for offset in (-.032,.032):
                    rod("操作台 · 拉手", (x+sign*.22, -1.566, z+offset), (x+sign*.22, -1.536, z+offset), .009, black)
            indicator(disc("操作台 · 机架灯", (x+.167, -1.54, z), .006, .005, mint, (0,-1,0)),
                      "按键", (.008, .184, .661))
        for i in range(3):
            cable("操作台 · 束线", [(x, -.409, .645), (x-side*.37, -.487, .66),
                                (x-side*(.472+.013*i), -.683, .487), (x-side*.411, -.787, .331),
                                (x-side*.252, -.839, .331)], .006, black)


def accessories(black, key, alloy, leather, silver, white, brass):
    with assembly("紧凑键盘", (1.234, -1.336, TOP), (0, 0, -.072)):
        box("键盘 · 底壳", (0, 0, .017), (.638, .23, .034), alloy, .009)
        for j in range(5):
            for i in range(15):
                if j == 0 and 4 <= i <= 10:
                    continue
                box("键盘 · 键帽", ((i-7)*.041, (j-2)*.042, .047), (.036, .037, .028),
                    key if i%4 or j else silver, .005)
        box("键盘 · 空格", (0, -.084, .047), (.279, .037, .028), silver, .006)
    box("数位板", (1.209, -1.559, TOP+.008), (.479, .159, .016), black, .006)
    rod("数位笔", (1.014, -1.613, TOP+.029), (1.412, -1.526, TOP+.029), .013, silver)
    rod("数位笔 · 握把", (1.04, -1.607, TOP+.029), (1.158, -1.582, TOP+.029), .015, black)
    with assembly("场记本", (-1.196, -1.35, TOP), (0, 0, .179)):
        box("笔记本 · 封皮", (0, 0, .008), (.441, .337, .016), leather, .006)
        box("笔记本 · 纸芯", (0, 0, .031), (.42, .319, .034), white, .006)
        box("笔记本 · 封皮", (0, 0, .052), (.441, .337, .012), leather, .005)
        box("笔记本 · 绑带", (.161, 0, .059), (.017, .336, .004), black, .001)
        rod("笔记本 · 笔", (-.162, -.091, .072), (.131, .084, .072), .012, brass)
    porcelain = finish("杯 · 青釉", (.211, .28, .268), .183, .11)
    turn("杯 · 杯身", (1.643, -1.086, TOP), [(.064, 0), (.076, .016), (.083, .185), (.082, .19),
         (.074, .19), (.073, .183), (.069, .026), (.062, .016), (0, .016), (0, 0)], porcelain)
    disc("杯 · 咖啡", (1.643, -1.086, TOP+.156), .073, .004, leather)
    turn("杯 · 把手", (1.722, -1.086, TOP+.106), [(.05+.011*cos(a*pi/8), .011*sin(a*pi/8)) for a in range(16)],
         porcelain, (0,1,0))


def contacts(scene):
    # Work in each module's existing local space. Keep the seven packed
    # images, control coordinates and bridge angles from the approved desk.
    for obj in list(scene.objects):
        if obj.hide_render:
            continue
        name = obj.name.split(".")[0]
        if name == "操作台 · 机柜":
            box("操作台 · 托板", (obj.location.x, -1.032, .69175), (.534, .914, .0045), obj.active_material)
        elif name == "操作台 · 机架灯":
            obj.location.y = -1.5385
        elif name == "操作台 · 走线槽":
            obj.location.z += .0035
        elif name == "笔记本 · 笔":
            obj.location.z = .070
        elif name == "参考屏 · 状态":
            obj.location.z = -.003
        elif name in ("调色 · 旋钮底座", "调色 · 轴座", "调色 · 搜索轮座"):
            # Extend only the underside to meet the deck.
            for v in obj.data.vertices:
                if v.co.z < .00001:
                    v.co.z -= .001
        elif name == "调色 · 搜索轮":
            disc("调色 · 搜索轮轴", (-.075, .234, .010), .038, .004, obj.active_material).parent = obj.parent
        elif name == "调色 · 渐变刻度":
            obj.location.z = .00012
            obj.dimensions.z = .0002
            obj.visible_shadow = False
        elif name.startswith("调色显示 · "):
            obj.location.z = -.00089 if obj.parent.name.startswith("参考屏") else .00011
            obj.visible_shadow = False
        elif obj.type == 'FONT' and obj.parent:
            if obj.parent.name.startswith("参考屏"):
                obj.location.z = -.00288
            elif obj.parent.name.startswith("调色 · "):
                obj.location.z = .00023 if obj.location.z < .003 else .01618
            else:
                continue
            obj.visible_shadow = False
