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
