"""A synthetic dusk frame and the scopes measured from that same frame."""
import bpy
import numpy as np

from rooms.machining import indicator
from standards import finish, print_plane, shader


def displays():
    rng = np.random.default_rng(35)
    y, x = np.mgrid[0:288, 0:512]
    u, v = x/512, y/288
    # Soft sunset reflected in water. Layers are evaluated in display RGB,
    # including the low-contrast log view on the second reference monitor.
    glow = np.exp(-((u-.67)**2*17+(v-.39)**2*11))
    sky = np.array([.134, .332, .536]) + glow[..., None]*[.89, .367, -.193]
    sky += (1-v[..., None])*[.277, .172, .065]
    sky[((u-.674)*1.78)**2+(v-.491)**2 < .079**2] = (1, .963, .722)
    for i, color in enumerate(((.298,.285,.358), (.141,.191,.264), (.043,.103,.135))):
        ridge = .426 - i*.097 + .154*np.cos(6*u+i*.86) + .064*np.sin(16*u+i)
        for n in range(3, 9):
            ridge += .23*np.sin(2**n*u+2.36*i)/(1.67**n)
        sky[v < ridge] = color
    ripple = rng.normal(0, .036, (288, 1))
    water = np.exp(-(u-.674+ripple)**2*96)
    sky[v < .203] = (np.array([.071,.17,.263])+water[..., None]*[.87,.355,.033])[v < .203]
    rgb = np.clip(sky + rng.normal(0, .014, sky.shape), 0, 1)
    log = np.clip(.14+.67*rgb**.69, 0, 1)
    bg = np.array([.018, .027, .041])
    grid = ((x % 64 < 2) | (y % 48 < 2))[..., None]*[.077,.114,.129]
    waveform = grid + bg
    for c in range(3):
        bins = np.histogram2d(rgb[..., c].ravel(), u.ravel(), bins=x.shape, range=((-0.06, 1.06), (0, 1)))[0]
        # Integrate a finite phosphor spot. Traces show density within a
        # column, not the maximum of each channel or evenly spaced bars.
        bins += np.roll(bins, 1, axis=0)+np.roll(bins, -1, axis=0)
        waveform[..., c] += np.minimum(1, np.log1p(bins)*.279)
    luma = rgb @ [.2126, .7152, .0722]
    cr, cb = (rgb[..., 0]-luma)/1.5748, (rgb[..., 2]-luma)/1.8556
    scope = np.full_like(rgb, bg)
    dx, dy = x-256, y-144
    radius = np.hypot(dx, dy)
    scope[(np.abs(dx) < 2) | (np.abs(dy) < 2) | (np.abs(radius-126)<2) | (np.abs(radius-68)<1)] = (.127,.2,.232)
    for i in range(6):
        a = i*np.pi/3+.24
        hit = (np.abs(dx-109*np.cos(a)) < 7) & (np.abs(dy-109*np.sin(a)) < 7)
        scope[hit] = np.roll([.87, .67 if i%2 else .17, .21], i//2)
    density = np.histogram2d(cr.ravel(), cb.ravel(), bins=x.shape, range=((-0.52,.52), (-.925,.925)))[0]
    scope += np.minimum(1, np.log1p(density)*.205)[...,None]*[.21, 1, .73]
    nodes = grid*.43 + bg
    for i, (left, bottom) in enumerate(((18, 101), (153, 171), (153, 33), (294, 101), (415, 101))):
        if not i:
            continue
        for start in ([0] if i < 3 else ([1, 2] if i == 3 else [3])):
            x0, y0 = ((96, 142), (231, 212), (231, 74), (372, 142))[start]
            t = np.clip((x-x0)/(left-x0), 0, 1)
            nodes[(x>=x0) & (x<=left) & (np.abs(y-y0-(bottom+41-y0)*t*t*(3-2*t)) < 3)] = (.22, .79, .64)
        nodes[bottom:bottom+82, left:left+78] = (.76,.29,.08) if i == 3 else (.27,.37,.41)
        nodes[bottom+8:bottom+74, left+5:left+73] = (.047, .067, .082)
        nodes[bottom+23:bottom+69, left+7:left+71] = rgb[6:282:6, ::8]
        nodes[bottom+11:bottom+16, left+13:left+43] = (.451,.531,.594)
    nodes[101:183, 18:96] = (.32, .42, .48)
    nodes[110:172, 25:89] = log[20:268:4, ::8]
    # The five wide LCDs share a blue menu strip and four encoder readouts.
    # Keep the scope thumbnails at their native aspect ratio inside the strip.
    signals = {"LOG": log, "OUT": rgb}
    for key, preview, values in (
        ("WINDOW", log, (.21, .57, .32, .74)),
        ("WFM", waveform, (.47, .52, .49, .55)),
        ("VEC", scope, (.53, .41, .65, .59)),
        ("NODE", nodes, (.67, .46, .56, .71)),
        ("SIZING", rgb, (.45, .5, .53, .39)),
    ):
        panel = np.full((144, 522, 3), (.014, .064, .137))
        panel[100:] = np.linspace((.023, .55, 1), (.012, .194, .684), 44)[:, None, :]
        panel[2:98, :171] = preview[::3, ::3]
        for i, value in enumerate(values):
            left = 179+i*86
            panel[21:31, left:left+76] = (.053, .214, .357)
            panel[21:31, left:left+int(76*value)] = (.111, .784, 1)
        signals[key] = panel
    return signals


def display(key, pixels, location, width, height):
    h, w, _ = pixels.shape
    image = bpy.data.images.new("调色 · " + key, width=w, height=h, alpha=False)
    image.colorspace_settings.name = 'Non-Color'
    rgba = np.ones((h, w, 4), dtype=np.float32)
    rgba[:, :, :3] = np.clip(pixels, 0, 1)**1.85
    image.pixels.foreach_set(rgba.ravel())
    image.pack()
    glass = finish("监看玻璃 · " + key, (.003, .006, .009), .264)
    tree = glass.node_tree
    tex = tree.nodes.new('ShaderNodeTexImage')
    tex.image = image
    tree.links.new(tex.outputs['Color'], shader(glass).inputs['Emission'])
    shader(glass).inputs['Specular'].default_value = .024
    obj = print_plane("调色显示 · " + key, location, width, height, glass)
    indicator(obj, "监看", (.004, .143, .354) if key in ("LOG", "OUT") else (.011, .351, .831))
