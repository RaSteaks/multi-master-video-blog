"""Read-only surveys of the evaluated geometry. Run with --python-exit-code 1."""
import re
import sys
from collections import Counter
from math import atan2, degrees
from pathlib import Path

import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

sys.path.insert(0, str(Path(__file__).resolve().parent))
from standards import HERE, ROOMS, activate, graph, matrix, shader

EPS = .0005
UP = Vector((0, 0, 1))
failures = []


def check(code, valid, *detail):
    print("PASS" if valid else "FAIL", code, *detail, flush=True)
    if not valid:
        failures.append(code)


def stem(obj):
    return re.sub(r'\.\d+$', '', obj.name)


def active(collection):
    if not collection.hide_render:
        yield from (o for o in collection.objects if not o.hide_render and not o.get("retired"))
        for child in collection.children:
            yield from active(child)


class Surface:
    def __init__(self, obj, deps):
        self.obj = obj
        source = obj.evaluated_get(deps)
        data = source.to_mesh()
        self.points = [source.matrix_world @ v.co for v in data.vertices]
        self.lo = Vector(min(p[i] for p in self.points) for i in range(3))
        self.hi = Vector(max(p[i] for p in self.points) for i in range(3))
        self.centre = (self.hi+self.lo)/2
        self.tree = BVHTree.FromPolygons(self.points, [p.vertices[:] for p in data.polygons])
        source.to_mesh_clear()

    def touches(self, other):
        if any(self.lo[k] > other.hi[k]+EPS or other.lo[k] > self.hi[k]+EPS for k in range(3)):
            return False
        # An intersection can occur halfway along an edge. For parallel
        # faces measure the real separation, without inflating both BVHs.
        if self.tree.overlap(other.tree):
            return True
        return any(b.tree.find_nearest(v, EPS)[0] is not None
                   for a, b in ((self, other), (other, self)) for v in a.points)


def support(room, surfaces):
    roots = {"gallery": ("石灰岩地坪", "展墙", "吊顶龙骨"), "cinema": ("放映厅 · 地毯", "放映厅 · 背墙", "放映厅 · 天花"),
             "journal": ("印样间 · 地面",), "lab": ("后墙", "实验室 · 地面"), "studio": ("橡木地板", "暖灰墙")}
    # These off-camera flags cast the window patterns. They still occlude
    # sun rays in S8. Anchors, atmosphere, the shaft and particles have no load.
    flags = ("侧窗 · 月光窗棂", "侧窗 · 投影百叶", "侧窗 · 遮光", "窗影")
    items = sorted((a for a in surfaces if stem(a.obj) not in flags), key=lambda a: a.lo.x)
    parents = {a: a for a in items}

    def root(a):
        while parents[a] != a:
            parents[a] = parents[parents[a]]
            a = parents[a]
        return a

    for i, a in enumerate(items):
        for j in range(i+1, len(items)):
            b = items[j]
            if b.lo.x > a.hi.x+EPS:
                break
            if root(a) != root(b) and a.touches(b):
                parents[root(a)] = root(b)
    # The two animated sets of spokes exist only in the browser. Their
    # measured rims must still be coaxial with the corresponding spindle.
    if room == "cinema":
        for rim in (a for a in items if a.obj.name.startswith("冲片 · ")):
            hubs = [a for a in items if stem(a.obj) == "片盘 · 快锁" and
                    (a.obj.location.yz-rim.obj.location.yz).length < EPS and a.obj.parent == rim.obj.parent]
            if hubs:
                parents[root(rim)] = root(hubs[0])
    fixed = {root(a) for a in items if stem(a.obj) in roots[room]}
    loose = [a for a in items if root(a) not in fixed]
    check(room+".support", not loose, len(items), "meshes", len(loose), "unsupported",
          dict(Counter(stem(a.obj) for a in loose)))


def stability(code, base, loads, circular=False, local=None):
    # Mass estimates are specified in the survey, never inferred from a
    # bounding box filled with solid metal. Locations come from the mesh.
    mass = sum(m for m, _ in loads)
    centre = sum((p*m for m, p in loads), Vector())/mass
    lo, hi = base.lo, base.hi
    if local is not None:
        # Measure the yawed stand in its own axes, inset by the rolled lip.
        points = [local @ v for v in base.points]
        lo = Vector(min(v[k] for v in points) for k in range(3))+Vector((.012, .012, 0))
        hi = Vector(max(v[k] for v in points) for k in range(3))-Vector((.012, .012, 0))
    offset = centre-(hi+lo)/2
    height = centre.z-lo.z
    width, depth = (hi-lo).xy/2
    if circular:
        edges = [min(width, depth)-offset.xy.length]
    else:
        edges = [width+offset.x, width-offset.x, depth+offset.y, depth-offset.y]
    angles = [round(degrees(atan2(edge, height)), 3) for edge in edges]
    check(code, height > 0 and min(angles) >= 10, "kg", mass, "CoM from base", (offset.x, offset.y, height), "tilt °", angles)


def printing(code, parts, supports, limit=.0003):
    offsets = []
    for part in parts:
        board = min(supports, key=lambda s: (s.centre.xz-part.centre.xz).length)
        offsets.extend(board.lo.y-p.y for p in part.points)
    check(code, offsets and min(offsets) >= -1e-6 and max(offsets) <= limit+1e-6 and
          all(not a.obj.visible_shadow for a in parts), len(parts), "layers, max mm", round(max(offsets, default=0)*1000, 4))


def receiver(lamp, surfaces):
    """Follow the fixture axis to the nearest real surface, including the hood."""
    pose = matrix(lamp)
    hits = [(hit[3], stem(a.obj)) for a in surfaces if a.obj.visible_shadow and
            (hit := a.tree.ray_cast(pose.translation, -pose.col[2].xyz))[0] is not None]
    return min(hits)[1] if hits else None


def gallery(scene, group, one):
    wall = one("展墙").lo.y
    cards = group("铭牌")
    check("G1", len(cards) == 3 and all(.003 <= a.hi.y-a.lo.y <= .005 and abs(wall-a.hi.y) < EPS for a in cards),
          "wall gap mm", (wall-cards[0].hi.y)*1000)
    printing("G1.ink", group("铭牌字行"), cards, .0002)
    check("G2", len(group("吊顶 · 钢索")) >= 3 and min(a.hi.z for a in group("吊顶 · 钢索")) >= 4 and
          len(group("灯轭 · 旋钮")) == 6 and len(group("灯轭 · 引线")) == 3)
    prints = [a for a in group() if a.obj.name.startswith("可替换画面")]
    bars = group("拉丝边框")
    check("G3", len(bars) == 12 and all(.008 <= prints[0].lo.y-b.lo.y <= .012 for b in bars)
          and all(.001 <= prints[0].lo.y-m.lo.y <= .002 for m in group("卡纸")) and len(group("隐藏挂条")) == 6,
          "recess mm", (prints[0].lo.y-bars[0].lo.y)*1000)
    backs = group("装裱 · 背板")
    # A second face at exactly the print depth self-shadows in Cycles,
    # even when a contact test and the sightline test both pass.
    gaps = [b.lo.y-p.hi.y for b in backs for p in prints
            if b.lo.x < p.hi.x and p.lo.x < b.hi.x and b.lo.z < p.hi.z and p.lo.z < b.hi.z]
    check("G3.coplanar", len(gaps) == 3 and all(.00002 < g <= EPS for g in gaps), "mm", [round(g*1000, 4) for g in gaps])
    for p in prints:
        # The opening must clear the entire projected photograph, even on
        # the two oblique sightlines.
        camera = matrix(scene.camera).translation
        check("G3.aperture", not any(a.tree.ray_cast(camera, v-camera, (v-camera).length)[0] for v in p.points
              for a in bars+group("卡纸")), p.obj.name)
    cloth = one("侧门 · 丝绒帘")
    edge = [p for p in cloth.points if p.x <= cloth.lo.x+.0015]
    drift = max((p.xy-q.xy).length for p in edge for q in edge)
    check("G4", abs(cloth.lo.z) < EPS and len(cloth.points) > 1000 and drift <= .015 and
          max(p.z for p in edge)-min(p.z for p in edge) > 3, "edge mm", round(drift*1000, 3))
    if scene.get("interiors"):
        seat = one("悬挑坐板")
        feet = group("金属支座")
        check("G5.bench", len(feet) == 2 and all(any(foot.touches(tile) for tile in group("地坪 · 整板"))
              and any(foot.touches(p) and p.touches(seat) and abs(p.hi.z-seat.lo.z) < EPS
                      and abs(foot.hi.z-p.lo.z) < EPS for p in group("长椅 · 托板"))
              and foot.touches(one("长椅 · 横撑")) for foot in feet))
        light = scene.objects["踢脚 · 掠光"]
        check("G6.wash", receiver(light, group()) == "地坪 · 整板" and
              0 < light["power"][0] < light["power"][1] < light["power"][2])


def particles(obj):
    # Each disconnected icosahedron has twelve vertices. Test the mesh
    # after transforming it, including the radius of every vertex.
    transform = matrix(obj)
    points = [transform @ v.co for v in obj.data.vertices]
    if len(points) % 12 or len(obj.data.polygons)*3 != len(points)*5:
        return []
    result = []
    for i in range(0, len(points), 12):
        cloud = points[i:i+12]
        centre = sum(cloud, Vector())/12
        radii = [(p-centre).length for p in cloud]
        if max(radii)-min(radii) > .000004:
            return []
        result.append((centre, max(radii)))
    return result


def cinema(scene, group, one):
    boxes = group("监听 · 箱体")
    check("C1", not group("监听 · 壁架") and len(group("监听 · 配重")) == len(boxes) == 2)
    for box in boxes:
        def sibling(name):
            return next(a for a in group(name) if a.obj.parent == box.obj.parent)
        if not group("监听 · 配重"):
            break
        foot, pole, tray = (sibling("监听 · "+k) for k in ("配重", "立柱", "托板"))
        check("C1.contact", abs(foot.lo.z) < EPS and abs(box.lo.z-tray.hi.z) < EPS and
              box.touches(tray) and tray.touches(pole) and pole.touches(foot))
        inv = matrix(box.obj.parent).inverted()
        local = [(m, inv @ s.centre) for m, s in ((32, box), (3, tray), (5, pole), (24, foot))]
        local[0][1].y -= .042
        stability("C1.stability", foot, local, local=inv)
    lamps = [o for o in active(scene.collection) if o.type == 'LIGHT' and o.name.startswith("踏步 · 下照")]
    if scene.get("interiors"):
        lights = [o for o in active(scene.collection) if stem(o) == "走道 · 下照"]
        check("C8.aisle", len(lights) == 6 and all(0 < o["power"][0] < o["power"][1] < o["power"][2]
              and receiver(o, group()) == "放映厅 · 地毯" for o in lights))
    check("C2", len(lamps) == len(group("放映台 · 踏步灯", "放映台 · 侧阶灯")) == 9 and
          all(o.data.type == 'AREA' and matrix(o).col[2].z > .35 and 0 <= o["power"][0] < o["power"][1] < o["power"][2]
              for o in lamps), len(lamps), "lights")
    check("C3", one("灯箱 · 排风管").lo.x <= -3.90 and group("排风 · 法兰") and len(group("排风 · 卡箍")) >= 2)
    mounts = group("幕框 · 墙座")
    check("C4", matrix(scene.objects["幕下 · 洗墙"]).translation.y >= 1.83 and len(mounts) == 4 and
          all(a.touches(one("幕框 · 窄边")) and any(a.touches(b) for b in group("放映厅 · 吸音板")) for a in mounts))
    dust = particles(scene.objects["放映 · 浮尘"])
    source, *corners = [v.co for v in scene.objects["放映 · 四棱锥"].data.vertices]
    def inside(p):
        t = (p.y-source.y)/(corners[0].y-source.y)
        return 0 < t < 1 and all(min(c[i] for c in corners) <= source[i]+(p[i]-source[i])/t <=
                                 max(c[i] for c in corners) for i in (0, 2))

    check("C5", len(dust) > 246 and all(.00025 <= r <= .0009 and inside(p) for p, r in dust), len(dust), "grains")
    check("C6", len(group("监听 · 插脚")) == 8 and all(any(a.touches(b) for b in group("监听 · 网框"))
          for a in group("监听 · 细网罩")) and all(a.touches(one("整流柜 · 电源箱")) for a in group("整流柜 · 保险丝"))
          and any(one("笔记本 · 笔").touches(a) for a in group("笔记本 · 封皮")))
    film = one("走片 · 双排齿孔")
    local = matrix(film.obj.parent).inverted()
    edges = sorted({round((local @ p).x, 5) for a in group("卷盘 · 卷边") for p in a.points})
    path = [local @ v for v in film.points]
    xs = [v.x for v in path]
    # The two bights must project beyond the gate, with a straight section
    # between them. Checking a tag alone cannot detect a taut strip.
    upper = max(v.y for v in path if 2.01 < v.z < 2.18)
    lower = max(v.y for v in path if 1.735 < v.z < 1.861)
    gate = max(v.y for v in path if 1.91 < v.z < 1.96)
    check("C7", max(x for x in edges if x < .29) < min(xs) < max(xs) < min(x for x in edges if x > .30)
          and upper > gate+.04 and lower > gate+.04 and
          not any(film.tree.overlap(a.tree) for a in group("片门 · 压片板", "机头 · 片门", "卷盘 · 卷边", "卷盘 · 冲孔")),
          "film x", min(xs), max(xs), "loops", upper, lower, gate)


def journal(scene, group, one):
    boards = group("胡桃木 · 印样台")
    desk = boards[0].hi.z
    film = one("底片 · 片基")
    hits = Counter()
    placement = matrix(film.obj)
    for i in range(32):
        for side in (-1, 1):
            x, y = side*.133, (i-15.5)*.31*4.75/35
            p = placement @ Vector((x, y, 0))
            p.z = 3
            nearest = [(hit[3], a.obj.name) for a in group() if (hit := a.tree.ray_cast(p, -UP))[0] is not None]
            hits[min(nearest)[1] if nearest else "miss"] += 1
    check("J1", sum(hits[a.obj.name] for a in boards) == 64, dict(hits))
    slips = group("衬条 · 纸")
    check("J2.backing", len(slips) == 1 and 0 < slips[0].hi.z-slips[0].lo.z <= .003 and
          abs(slips[0].lo.z-desk) < EPS and .00002 <= film.lo.z-slips[0].hi.z <= EPS and
          max(shader(slips[0].obj.active_material).inputs["Emission"].default_value[:3]) == 0)
    layer = next((m for m in film.obj.modifiers if m.type == 'SOLIDIFY'), None)
    check("J2.thickness", layer and 0 < layer.thickness <= .002 and len(film.obj.data.materials) == 5)
    local = [v.co for v in film.obj.data.vertices]
    ends = [max(p.z for p in local if sign*p.y > 0) for sign in (-1, 1)]
    lift = [round((z-min(p.z for p in local))*35/.31, 3) for z in ends]
    check("J2", len(film.points) > 1000 and all(3 <= h <= 6 for h in lift) and
          any(n.type == 'BSDF_TRANSPARENT' for n in film.obj.active_material.node_tree.nodes), "lift mm", lift)
    fills = [o for o in active(scene.collection) if stem(o) in ("反光板", "灯罩 · 窄条反光", "灯盘 · 柔光反射")]
    check("J3", len(fills) == 3 and all(not o.visible_glossy for o in fills), "reflected", [o.name for o in fills if o.visible_glossy])
    lens = one("放大镜 · 双凸透镜")
    window = scene.objects["侧窗 · 玻璃反光"]
    # In orthographic projection the outgoing ray is vertical. Find the
    # front facet whose normal bisects it and the incident window ray.
    source = matrix(window).translation
    vertices = [v for v in lens.points if v.z > lens.centre.z]
    radius = ((lens.hi.x-lens.lo.x)/2)**2/(lens.hi.z-lens.lo.z)

    def reflection_error(v):
        normal = (v-lens.centre).xy.to_3d()+UP*radius
        return (normal.normalized()-((source-v).normalized()+UP).normalized()).length
    spec = min(vertices, key=reflection_error)
    window_dir = (source-lens.centre).xy.normalized()
    moon_dir = (matrix(scene.objects["窗光"]).translation-lens.centre).xy.normalized()
    check("J3.reflection", window_dir.dot(moon_dir) > .999 and reflection_error(spec) < .015,
          "front px", round((spec.x+2.4)*2560/4.8, 1), round((1.35-spec.y)*2560/4.8, 1))
    sheets = sorted(group("试印 · 纸"), key=lambda a: a.lo.z)
    check("J4", len(sheets) == 3 and all(len(s.points) > 500 and .0088 < s.hi.z-s.lo.z < .05 for s in sheets)
          and any(sheets[0].touches(b) for b in boards) and all(a.touches(b) for a, b in zip(sheets, sheets[1:])))
    collisions = [len(a.tree.overlap(b.tree)) for a, b in zip(sheets, sheets[1:])]
    check("J4.stack", not any(collisions) and all(any(m.type == 'SOLIDIFY' and 0 < m.thickness <= .003
          for m in a.obj.modifiers) for a in sheets), "intersections", collisions)
    pen = group("钢笔 · 夹", "钢笔 · 尾", "钢笔 · 环")
    check("J5", len(pen) == 3 and all(abs(a.lo.z-desk) < EPS for a in pen+group("钢笔 · 杆", "钢笔 · 帽"))
          and min(a.lo.z for a in group() if a.obj.name.startswith("钢笔")) >= desk-.00005, "gaps mm",
          [round((a.lo.z-desk)*1000, 3) for a in pen])
    foot = one("黄铜 · 灯座")
    check("J6", group("印样灯 · 编织线") and abs(foot.lo.z-desk) < EPS and
          abs(one("印样灯 · 编织线").lo.z-desk) < .00002)
    stability("J6.stability", foot, [(1.25, foot.centre), (.15, one("台灯 · 立柱").centre),
              (.12, one("台灯 · 悬臂").centre), (.22, one("台灯 · 旋压铜罩").centre)], True)
    check("J.clear", all(a.hi.x < -1.68 or a.lo.x > 1.68 for a in group()
          if a.hi.z > .8 and a.obj.visible_camera and not a.obj.name.startswith(("底片", "试印"))))
    if scene.get("interiors"):
        contacts = group("暗盒 · 卷边", "暗盒 · 片唇")
        check("J7.noRoll", len(contacts) == 3 and all(abs(p.lo.z-desk) < EPS and
              any(p.touches(b) for b in boards) for p in contacts) and
              not any(a.tree.overlap(b.tree) for a in contacts for b in sheets))


def lab(scene, group, one):
    table = one("工作台").hi.z
    decks = sorted(group("录机"), key=lambda a: a.lo.z)
    pads = group("录机 · 脚垫")
    check("L1", len(pads) == 8 and all(sum(abs(p.lo.z-z) < EPS and p.touches(deck) for p in pads) == 4
          for deck, z in zip(decks, (table, decks[0].hi.z))), len(pads), "pads")
    leads = group("SDI", "电源线", "同步线")
    check("L2.leads", len(leads) == 3)
    for a in leads:
        o = a.obj
        radius = o.data.bevel_depth
        # Read Blender's interpolated centreline without touching the saved curve.
        curve = o.data.copy()
        curve.bevel_depth = 0
        temp = bpy.data.objects.new("survey", curve)
        scene.collection.objects.link(temp)
        graph().update()
        raw = temp.evaluated_get(graph()).to_mesh()
        transform = matrix(o)
        points = [transform @ v.co for v in raw.vertices]
        bpy.data.objects.remove(temp, do_unlink=True)
        bpy.data.curves.remove(curve)
        radii = []
        for u, v, w in zip(points, points[1:], points[2:]):
            twice = (v-u).cross(w-u).length
            if twice > 1e-11:
                radii.append((v-u).length*(w-v).length*(w-u).length/(2*twice))
        ratio = min(radii)/(2*radius)
        height = table+radius
        flat = next((i for i, p in enumerate(points) if p.z <= height+.00002), len(points))
        check("L2."+o.name, ratio >= (8 if o.name == 'SDI' else 5) and a.lo.z >= table-.00002 and
              flat < len(points)-5 and all(abs(p.z-height) < .000025 for p in points[flat:]) and
              not any(a.tree.overlap(b.tree) for b in leads+group("监看器 · 脚", "监看器 · 脚垫", "录机") if a != b)
              and not a.tree.overlap(a.tree), "min R mm", round(min(radii)*1000, 3), "D", round(ratio, 3),
              "clearance mm", round((a.lo.z-table)*1000, 4))
    check("L3", len(group("消声格栅")) == 50 and all(abs(a.hi.y-one("后墙").lo.y) < EPS for a in group("消声格栅")))
    if scene.get("interiors"):
        meter = one("监听表 · 机壳")
        feet = group("监听表 · 机脚")
        wire = one("监听表 · 跳线")
        check("L4.meter", len(feet) == 4 and all(p.touches(meter) and p.touches(decks[-1]) and
              abs(p.lo.z-decks[-1].hi.z) < EPS for p in feet) and
              sum(wire.touches(p) for p in group("监听表 · 尾套")) == 2 and
              not any(wire.tree.overlap(a.tree) for a in leads+decks+[meter]))


def studio(scene, group, one):
    desk, body, post, base = one("桌面").hi.z, one("显示器"), one("立柱"), one("底座")
    check("S1", post.lo.y >= body.hi.y and group("显示器 · 背板") and not post.tree.overlap(body.tree),
          "clearance mm", (post.lo.y-body.hi.y)*1000)
    stability("S1.stability", base, [(12, body.centre), (2, post.centre), (4, base.centre)])
    pads = group("音箱 · 隔振垫")
    check("S2", len(pads) == 8 and all(.006 <= a.lo.z-desk <= .0101 and
          sum(abs(p.lo.z-desk) < EPS and abs(p.hi.z-a.lo.z) < EPS and p.touches(a) for p in pads) == 4
          for a in group("有源监听")))
    books = sorted(group("画册"), key=lambda a: a.lo.z)
    check("S3", len(books) == 3 and all(abs(a.lo.z-desk) < EPS for a in group("灯座", "调色台", "咖啡杯", "花盆", "键盘", "底座")+books[:1])
          and all(-.000001 <= b.lo.z-a.hi.z < EPS and a.touches(b) for a, b in zip(books, books[1:]+[one("旁轴相机")]))
          and group("柜体 · 踢脚") and all(abs(a.lo.z) < EPS for a in group("柜体 · 踢脚")))
    printing("S4", group("CIE 1931 · xy", "CIE · 网格", "海报 · 图签", "ColorChecker", "联系表 · 35 mm", "联系表 · 齿孔"),
             [a for a in group() if a.obj.name.startswith("可替换画面")])
    photos = group("联系表 · 35 mm")
    titles = group("海报 · 图签")
    check("S4.content", len(photos) == 12 and len(titles) == 14 and all(a.hi.z-a.lo.z > .11 for a in photos)
          and all(a.hi.z-a.lo.z > .01 for a in titles))
    printing("S5", group("预览监视器", "波形", "音视频轨", "色环"), [body])
    leaves = sorted(group("叶"), key=lambda a: a.obj.name)
    stems = sorted(group("茎"), key=lambda a: a.obj.name)
    check("S6", len(leaves) == len(stems) == 21 and all(a.touches(b) for a, b in zip(leaves, stems)) and
          group("盆土") and .015 <= one("花盆口").hi.z-one("盆土").hi.z <= .03)
    braces = group("椅背 · 后撑")
    check("S7", len(braces) == 2 and all(b.touches(one("椅背")) and b.obj.get("foreground") == "chair"
          and any(b.touches(c) and any(c.touches(leg) for leg in group("椅腿")) for c in group("椅背 · 角码"))
          for b in braces) and len(group("灯臂 · 轴")) >= 2 and group("灯臂 · 电源线"))
    if group("灯臂 · 电源线"):
        cord = one("灯臂 · 电源线")
        top = one("桌面")
        clearance = min(p.z-desk for p in cord.points if p.x < top.hi.x)
        check("S7.cord", -.00002 <= cord.lo.z < EPS and -.00002 <= clearance < EPS,
              "floor and desk mm", round(cord.lo.z*1000, 4), round(clearance*1000, 4))
    foot = one("灯座")
    stability("S7.stability", foot, [(2.2, foot.centre), (.43, one("弧面灯罩").centre)]
              + [(.19, a.centre) for a in group("灯臂")], True)
    dust = particles(scene.objects["晨光 · 微尘"])
    direction = matrix(scene.objects["晨曦 · 侧窗"]).col[2].xyz.normalized()
    shadow = sum(any(a.obj.visible_shadow and a.tree.ray_cast(p, direction)[0] is not None
                     for a in group()) for p, _ in dust)
    check("S8", dust and not shadow and max(r for p, r in dust) <= .0031/3, len(dust), "grains,", shadow, "in shadow")
    check("S9", len(group("画册 · 纸芯")) == 3 and group("镜头 · 前组"))
    if scene.get("interiors"):
        straps = group("天光 · 梯带")
        counts = [sum(s.touches(v) for v in group("天光 · 闭合百叶")) for s in straps]
        check("S10.blinds", counts == [27, 27] and all(s.touches(one("天光 · 下轨")) and
              s.touches(one("天光 · 上轨")) for s in straps), counts, "blade contacts")
        seams = group("椅背 · 缝线")
        check("S11.chair", seams and all(a.obj.get("foreground") == "chair" and a.touches(one("椅背"))
              for a in [one("椅背 · 嵌条"), *seams]))
        lamp = scene.objects["阅读灯"]
        check("S12.taskLight", receiver(lamp, group()) == "桌面" and
              all(obj["power"][0] > 0 and obj["power"][1] == 0 for obj in (lamp, one("灯盘").obj)))


def survey(room):
    scene = activate(room)
    if room == "lab":
        from rooms.lab import ROOM
        if ROOM not in scene.collection.children:
            # Older masters store the optics archive only. Inspect the
            # actual pre-retake workstation instead of generating a new,
            # already corrected one and calling it the baseline.
            saved = HERE / "build/lab-monitor.blend"
            if Path(bpy.data.filepath).name != "blog.pre-physics.blend" or not saved.exists():
                raise ValueError("Missing 04 workstation. Baseline survey requires build/lab-monitor.blend")
            with bpy.data.libraries.load(str(saved), link=False) as (source, target):
                target.scenes = [n for n in source.scenes if n.startswith("04 ")]
            scene, = target.scenes
            bpy.context.window.scene = scene
            graph().update()
    deps = graph()
    items = [Surface(o, deps) for o in dict.fromkeys(active(scene.collection))
             if o.type in ('MESH', 'CURVE', 'FONT') and not o.get("anchor") and not o.get("atmosphere")
             and not o.get("beam") and stem(o) != "晨光 · 微尘"]

    def group(*names):
        return [a for a in items if stem(a.obj) in names] if names else items

    def one(name):
        a, = group(name)
        return a

    support(room, items)
    {"gallery": gallery, "cinema": cinema, "journal": journal, "lab": lab, "studio": studio}[room](scene, group, one)


if __name__ == "__main__":
    for room in (sys.argv[sys.argv.index("--")+1:] if "--" in sys.argv else ROOMS):
        survey(room)
    if failures:
        raise RuntimeError("Failed: " + ", ".join(failures))
