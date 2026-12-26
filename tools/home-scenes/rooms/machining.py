"""Local assemblies and turned parts for the screening room. Units are metres."""
from contextlib import contextmanager
from math import cos, sin, tau

import bpy
from mathutils import Vector

from standards import add, material, mesh, power


@contextmanager
def assembly(name, origin, angles=(0, 0, 0)):
    # Local coordinates follow the optical bench, inclined deck or spindle.
    # Keep nested assemblies intact so an operator can still pose each part.
    root = add(name, None, origin)
    root.empty_display_size = .04
    root.rotation_euler = angles
    objects = bpy.context.scene.collection.objects
    existing = set(objects)
    yield root
    for child in set(objects) - existing:
        if child.parent is None:
            child.parent = root


def turn(name, origin, profile, mat, axis=(0, 0, 1), steps=64):
    """Revolve a closed (radius, axial position) section, including real bores."""
    vertices, faces = [], []
    # At the rotation axis each cap has a single pole, not a ring of
    # coincident vertices. Do not split the smooth sides at the seam.
    rings = []
    for r, z in profile:
        if abs(r) < 1e-9:
            rings.append([len(vertices)]*steps)
            vertices.append((0, 0, z))
        else:
            rings.append(list(range(len(vertices), len(vertices)+steps)))
            vertices.extend((r*cos(tau*i/steps), r*sin(tau*i/steps), z) for i in range(steps))
    for a, b in zip(rings, rings[1:]+rings[:1]):
        for i in range(steps):
            face = tuple(dict.fromkeys((a[i-1], a[i], b[i], b[i-1])))
            if len(face) >= 3:
                faces.append(face)
    obj = mesh(name, vertices, faces, mat, origin)
    obj.rotation_euler = Vector(axis).to_track_quat('Z', 'Y').to_euler()
    for face in obj.data.polygons:
        face.use_smooth = abs(face.normal.z) < .999
    obj.data.use_auto_smooth = True
    return obj


def disc(name, origin, radius, height, mat, axis=(0, 0, 1), inner=0, edge=0, steps=48):
    # Explicit chamfers avoid a modifier and a dependency graph update per
    # fastener, including the submillimetre lips around the instrument rings.
    if edge:
        profile = [(radius-edge, 0), (radius, edge), (radius, height-edge), (radius-edge, height)]
    else:
        profile = [(radius, 0), (radius, height)]
    profile.extend([(inner, height), (inner, 0)])
    return turn(name, origin, profile, mat, axis, steps)


def rod(name, a, b, radius, mat):
    axis = Vector(b) - Vector(a)
    return disc(name, a, radius, axis.length, mat, axis, edge=radius*.12, steps=24)


def label(text, origin, size, mat, angles=(0, 0, 0)):
    font = bpy.data.curves.new(text, 'FONT')
    font.body = text
    font.size = size
    font.align_x = font.align_y = 'CENTER'
    font.materials.append(material(mat))
    obj = add("丝印 · " + text, font, origin)
    obj.rotation_euler = angles
    return obj


def indicator(obj, group, values):
    power(obj, group, *values)
    # Small luminous marks have no measurable spill. Excluding them from
    # light sampling keeps Cycles focused on the practical fixtures.
    obj.active_material.cycles.emission_sampling = 'NONE'
    return obj


def retire(obj):
    """Keep the source object and its data in the master, outside all passes."""
    obj.hide_render = obj.hide_viewport = obj["retired"] = True
    obj.name = "原件 · " + obj.name
    for key in ("foreground", "beam", "bounce"):
        if key in obj:
            del obj[key]


def frame(print_obj, wall):
    from standards import BLACK, PAPER, box, bevel

    # Work from the original image corners, never move the surveyed plane.
    x, y, z = print_obj.location
    w, h = print_obj.dimensions.x/2, print_obj.dimensions.z/2
    box("装裱 · 背板", (x, y+.0061, z), (2*w+.08, .012, 2*h+.08), PAPER)
    for sign in (-1, 1):
        box("隐藏挂条", (x, (wall+y+.012)/2, z+sign*h*.71), (1.7*w, wall-y-.012, .049), BLACK, .002)

    # Mitred rails: a projecting lip, rebate for the board and a deep side
    # return. The mat is a separate beveled window, open through its centre.
    for name, mat, profile in (
        ("拉丝边框", BLACK, [(.038, -.010), (.0575, -.010), (.0575, .064), (.043, .064),
                          (.043, -.0015), (.038, -.0015)]),
        ("卡纸", PAPER, [(.003, 0), (.0045, -.0015), (.043, -.0015), (.043, 0)]),
    ):
        for i in range(4):
            corners = ((-1,-1), (1,-1), (1,1), (-1,1))
            verts = [(sx*(w+d), depth, sz*(h+d)) for sx, sz in (corners[i], corners[(i+1)%4]) for d, depth in profile]
            n = len(profile)
            faces = [tuple(reversed(range(n))), tuple(range(n, 2*n))]
            faces.extend((j, (j+1)%n, n+(j+1)%n, n+j) for j in range(n))
            bar = mesh(name, verts, faces, mat, (x, y, z))
            if name == "拉丝边框":
                bevel(bar, .0008)


def velvet(name, mat, start, width, depth, height, folds, amplitude, sign=1):
    """Gathered header, fuller skirt and a turned hem with a weighted cord."""
    vertices, faces = [], []
    columns = 32*folds
    for j, z in enumerate([0, .005, .053, .058, .061]+[.064+(height-.064)*j/38 for j in range(39)]):
        t = z/height
        for i in range(columns+1):
            u = i/columns
            # The free selvedge drops plumb from its hook. Only the
            # interior folds open out under the weight of the hem.
            interior = min(1, u*folds*2, (1-u)*folds*2)
            a = tau*(folds*u+.055*sin(11*u)+.038*(1-t)*sin(16*u+2*t)*interior)
            # Reverse horizontal travel near the deep trough, pinching the
            # neck while keeping the two faces at different depths.
            x = start+width*u
            x += width/folds*(.141+.026*t)*sin(a)
            y = depth-amplitude*(.89+.09*sin(17*u)+.085*cos(11*u))*(.59+.60*(1-t)*interior)*cos(a)
            y += .012*sin(15*u+1.8*t)*interior-(.004 if j in (1, 2, 3) else 0)
            vertices.append((sign*x, y, z+.002*(1+sin(13*u))*(1-t)))
            if i and j:
                k = len(vertices)-1
                faces.append((k-columns-2, k-columns-1, k, k-1))
    obj = mesh(name, vertices, faces, mat)
    for f in obj.data.polygons:
        f.use_smooth = True
    obj.modifiers.new("双层折边", 'SOLIDIFY').thickness = .0012
    return obj


def grains(name, centres, mat):
    # Batch the icosahedra in one mesh. No luminous material or sprites.
    import bmesh
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=1, radius=1)
    bm.verts.index_update()
    points = [v.co.copy() for v in bm.verts]
    triangles = [tuple(v.index for v in f.verts) for f in bm.faces]
    bm.free()
    vertices, faces = [], []
    for p, r in centres:
        start = len(vertices)
        vertices.extend(p+r*v for v in points)
        faces.extend(tuple(start+j for j in tri) for tri in triangles)
    obj = mesh(name, vertices, faces, mat)
    for f in obj.data.polygons:
        f.use_smooth = True
    return obj
