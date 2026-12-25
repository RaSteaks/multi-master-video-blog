"""Inclined colour desk. The control surface and display bridge have separate hinges."""
from math import cos, pi, radians, sin, tau

from rooms.lab import cable, grain
from rooms.machining import assembly, disc, indicator, label, rod, turn
from rooms.scopes import display, displays
from standards import box, finish, mesh, shader

TOP = .792
FRONT = -1.492
HINGE = .842
ANGLE = radians(32)


def build():
    alloy = grain("喷砂 · 太空灰", (.121, .146, .185), .38, .72, .27, 830)
    silver = finish("刻度 · 磨砂镍", (.56, .607, .637), .321, .78)
    black = finish("控制台 · 炭黑", (.012, .016, .021), .374, .19)
    key = finish("控制台 · 键帽", (.054, .066, .087), .417, .25)
    leather = grain("前托 · 细纹皮革", (.042, .025, .018), .626, .03, .83, 531)
    brass = finish("操作台 · 黄铜嵌边", (.507, .249, .067), .313, .827)
    white = finish("控制台 · 印刷", (.748, .768, .746), .56)
    mint = finish("控制台 · 确认", (.08, .231, .206), .33, .22, (.053, .893, .756))
    amber = finish("控制台 · 复位", (.345, .106, .026), .33, .22, (1, .343, .062))
    signals = displays()
    table(black, leather, brass, alloy, mint)
    # The inclined shell sits on a solid wedge. Its front edge is kept low
    # enough for the wrist rest, the rear clears the foot of the LCDs.
    back = FRONT+.414*cos(ANGLE)
    verts = [(x, y, z) for x in (-.814, .814) for y, z in
             ((FRONT, TOP), (back, TOP), (back, HINGE+.414*sin(ANGLE)-.013), (FRONT, HINGE-.013))]
    mesh("调色 · 斜面底座", verts, [(3,2,1,0), (4,5,6,7), (0,1,5,4), (1,2,6,5), (2,3,7,6), (3,0,4,7)], black)
    with assembly("调色 · 铰接台面", (0, FRONT, HINGE), (ANGLE, 0, 0)):
        box("调色 · 操作面", (0, .205, -.014), (1.639, .41, .028), alloy, .012)
        box("调色 · 皮革腕托", (0, -.021, -.009), (1.634, .066, .047), leather, .02)
        for side in (-1, 1):
            box("调色 · 实木侧板", (side*.822, .189, -.011), (.026, .455, .057), leather, .01)
            box("调色 · 金属收口", (side*.806, .197, .002), (.004, .404, .004), brass, .001)
        for i, name in enumerate(("LIFT", "GAMMA", "GAIN")):
            x = (i-1)*.344
            box("调色 · 轨迹球面板", (x, .137, .001), (.338, .263, .006), black, .003)
            trackball(x, name, i, black, white, silver, brass, mint, amber)
            for j in range(4):
                knob(x+(j-1.5)*.081, .335, i*4+j, black, silver, white, mint)
        for side in (-1, 1):
            x = side*.666
            for j in range(2):
                box("调色 · 按键井", (x, .108+j*.199, .003), (.264, .181, .008), black, .004)
                for i in range(4):
                    for k in range(3):
                        kx, ky = x+(i-1.5)*.063, .108+j*.199+(k-1)*.057
                        lit = (5*i + 7*k + j + side)%11
                        cap = key if (i+k+j)%3 else alloy
                        if lit in (0, 1):
                            cap = mint if lit else amber
                        button = box("调色 · 快捷键", (kx, ky, .017), (.054, .046, .024), cap, .006)
                        if lit in (0, 1):
                            indicator(button, "按键", (.008, .184, .661))
                        else:
                            box("调色 · 键位标记", (kx, ky+.004, .0291), (.017, .0032, .0004), silver)
            for y in (.024, .382):
                disc("调色 · 沉头钉", (side*.796, y, .001), .006, .002, silver, steps=12)
    for i, name in enumerate(("WFM", "VEC", "NODE")):
        x = (i-1)*.344
        with assembly("调色 · 示波屏架", (x, back+.024, 1.049), (radians(68), 0, 0)):
            box("调色 · 显示器外壳", (0, .086, -.023), (.335, .19, .041), black, .011)
            box("调色 · 显示器内框", (0, .086, -.003), (.313, .167, .005), alloy, .002)
            display(name, signals[name], (0, .086, .001), .302, .156)
            disc("调色 · 屏轴", (-.161, 0, -.015), .017, .322, alloy, (1, 0, 0), edge=.004)
        box("调色 · 背撑", (x, back+.048, .923), (.113, .114, .256), black, .01)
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


def trackball(x, name, index, black, white, silver, brass, mint, amber):
    y = .141
    disc("调色 · 轴座", (x, y, .004), .121, .015, black, edge=.005)
    disc("调色 · 梭环", (x, y, .013), .112, .031, silver, inner=.08, edge=.005, steps=80)
    disc("调色 · 外环嵌面", (x, y, .044), .106, .002, black, inner=.085, steps=80)
    disc("调色 · 球窝", (x, y, .016), .08, .021, black, inner=.068, edge=.003)
    disc("调色 · 金属内唇", (x, y, .037), .076, .004, brass, inner=.071, edge=.001)
    for k in range(40):
        a = tau*k/40
        box("调色 · 梭环刻度", (x+.096*cos(a), y+.096*sin(a), .0464),
            (.018 if k%5==0 else .008, .0036, .0008), white).rotation_euler.z = a
    # A cap with a swept highlight and a broad matte reflection gives a
    # trackball a different silhouette from the concentric metal rings.
    ball = finish("轨迹球 · "+name, ((.186,.214,.264), (.173,.21,.252), (.219,.236,.26))[index], .248, .41)
    shader(ball).inputs["Clearcoat"].default_value = .44
    r = .067
    turn("调色 · 轨迹球 " + name, (x, y, .037),
         [(r*cos(i*pi/48), r*sin(i*pi/48)) for i in range(-24, 25)], ball)
    for side, mat in ((-1, mint), (1, amber)):
        px = x+side*.138
        disc("调色 · 复位圈", (px, y+.057, .006), .021, .015, silver, edge=.002)
        indicator(disc("调色 · 复位键", (px, y+.057, .021), .016, .006, mat, edge=.002),
                  "按键", (.008, .184, .661))
        box("调色 · 功能键", (px, y-.027, .017), (.034, .061, .024), silver, .004)
    label(name, (x-.119, .033, .005), .016, white)


def knob(x, y, index, black, silver, white, mint):
    disc("调色 · 旋钮底座", (x, y, .003), .033, .012, black, edge=.004)
    disc("调色 · 编码器", (x, y, .014), .023, .045, silver, edge=.004)
    disc("调色 · 旋钮顶帽", (x, y, .059), .019, .002, black)
    a = .28 + 2.56*((index*7)%13)/13
    box("调色 · 指示线", (x+.009*cos(a), y+.009*sin(a), .0614), (.017, .004, .001), white).rotation_euler.z = a
    for k in range(11):
        a = (k-5)*pi/7
        box("调色 · 旋钮刻度", (x+.035*sin(a), y+.035*cos(a), .003),
            (.003, .011 if k%5==0 else .006, .002), white).rotation_euler.z = -a
    indicator(box("调色 · 读数灯", (x, y-.044, .003), (.023, .005, .002), mint), "按键", (.008, .184, .661))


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
