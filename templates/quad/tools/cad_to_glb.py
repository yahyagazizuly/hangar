"""Convert the drone CAD (.3mf) into the GLB that Hangar shows in its 3D view.

    ~/Hangar/venv/bin/python tools/cad_to_glb.py cad/Aether4XL.3mf cad/aether4xl.glb

What it does (pure Python, no extra packages):
- reads every object of the 3MF with its colour (units: mm);
- moves the origin to the frame centre = the middle of the four motors, and turns the axes into the
  Hangar body frame (x right, y forward, z up — `--front` says which CAD axis points forward);
- simplifies very dense parts by vertex clustering (`--cell` mm) and computes normals that keep sharp
  CAD edges sharp;
- merges parts of the same colour into one mesh (few draw calls), but writes each propeller as its own
  node pivoting on its motor axis, so Hangar can spin the props;
- adds a named node for every recognisable part (motor, propeller, battery, sensors…) so the Drone
  panel can list them.
The GLB is marked as aligned, so Hangar does not re-centre or rescale it.
"""

import argparse
import json
import math
import re
import struct
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter, defaultdict

NS = "{http://schemas.microsoft.com/3dmanufacturing/core/2015/02}"
MAT = "{http://schemas.microsoft.com/3dmanufacturing/material/2015/02}"
CREASE_DEG = 40

# Part names in the CAD (Turkish) → what Hangar's part list should call them.
PART_NAMES = [
    (r"^T-R Case", "Ultrasonic HC-SR04 transducer"),
    (r"^PCB$", "Ultrasonic HC-SR04 board"),
    (r"^Dielectric$", "Camera Module 3 board"),
    (r"^kapak$", "Camera cover"),
    (r"^akis_kamera$", "Optical flow camera (MTF-02P)"),
    (r"^tof$", "Optical flow ToF rangefinder (MTF-02P)"),
    (r"^kart$", "VL53L0X ToF sensor board"),
    (r"^hucre_\d", "Battery cell 21700 Tenpower 50XG"),
    (r"^pil_kabuk$", "Battery shell"),
    (r"^Govde$", "Frame"),
    (r"^kasa$", "Body case"),
    (r"^inis_takimi$", "Landing gear"),
    (r"^XT30", "XT30 connector"),
    (r"^sarj_karti", "Charge board"),
    (r"^usbc_soket$", "USB-C socket"),
    (r"^mentese", "Hinge"),
    (r"^Standoff", "Standoff"),
]


def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def read_3mf(path):
    with zipfile.ZipFile(path) as z:
        name = next(n for n in z.namelist() if n.lower().endswith(".model"))
        f = z.open(name)
        colors, objs, cur = {}, [], None
        for ev, el in ET.iterparse(f, events=("start", "end")):
            tag = el.tag
            if ev == "start":
                if tag == NS + "object":
                    cur = dict(name=el.get("name") or "", pid=el.get("pid"), pindex=int(el.get("pindex") or 0), v=[], t=[])
                continue
            if tag == MAT + "colorgroup":
                colors[el.get("id")] = [c.get("color") for c in el]
                el.clear()
            elif tag == NS + "vertex":
                cur["v"].append((float(el.get("x")), float(el.get("y")), float(el.get("z"))))
                el.clear()
            elif tag == NS + "triangle":
                cur["t"].append((int(el.get("v1")), int(el.get("v2")), int(el.get("v3"))))
                el.clear()
            elif tag == NS + "object":
                c = colors.get(cur["pid"])
                cur["color"] = c[cur["pindex"]] if c else "#888888FF"
                objs.append(cur)
                cur = None
                el.clear()
    return objs


def bbox(o):
    xs, ys, zs = zip(*o["v"])
    return (min(xs), min(ys), min(zs)), (max(xs), max(ys), max(zs))


def centre(o):
    lo, hi = bbox(o)
    return tuple((a + b) / 2 for a, b in zip(lo, hi))


def find_motors_and_props(objs):
    """Motors: four identical compact parts at the frame corners; props: four identical flat discs."""
    groups = defaultdict(list)
    for o in objs:
        groups[(o["name"], len(o["t"]))].append(o)
    props, motors = [], []
    for lst in groups.values():
        if len(lst) != 4:
            continue
        lo, hi = bbox(lst[0])
        s = [b - a for a, b in zip(lo, hi)]
        if max(s[0], s[1]) > 70 and s[2] < 15:
            props = lst
        elif 15 < max(s[0], s[1]) < 35 and len(lst[0]["t"]) > len(motors[0]["t"] if motors else []):
            # the most detailed set of four compact parts = motor bells
            cs = [centre(o) for o in lst]
            if min(math.hypot(c[0], c[1]) for c in cs) > 50:
                motors = lst
    return motors, props


def simplify(verts, tris, cell):
    """Vertex clustering: vertices in the same `cell` (mm) merge; collapsed triangles are dropped."""
    if cell <= 0:
        return verts, tris
    key_of, sums, out_v = {}, [], []
    remap = []
    for x, y, z in verts:
        k = (math.floor(x / cell), math.floor(y / cell), math.floor(z / cell))
        i = key_of.get(k)
        if i is None:
            i = key_of[k] = len(sums)
            sums.append([0.0, 0.0, 0.0, 0])
        s = sums[i]
        s[0] += x
        s[1] += y
        s[2] += z
        s[3] += 1
        remap.append(i)
    out_v = [(s[0] / s[3], s[1] / s[3], s[2] / s[3]) for s in sums]
    seen, out_t = set(), []
    for a, b, c in tris:
        a, b, c = remap[a], remap[b], remap[c]
        if a == b or b == c or a == c:
            continue
        k = tuple(sorted((a, b, c)))
        if k in seen:
            continue
        seen.add(k)
        out_t.append((a, b, c))
    return out_v, out_t


def with_normals(verts, tris):
    """Split vertices where faces meet at more than CREASE_DEG; smooth normals elsewhere."""
    cos_c = math.cos(math.radians(CREASE_DEG))
    fn = []
    corners = defaultdict(list)
    for fi, (a, b, c) in enumerate(tris):
        p, q, r = verts[a], verts[b], verts[c]
        u = (q[0] - p[0], q[1] - p[1], q[2] - p[2])
        w = (r[0] - p[0], r[1] - p[1], r[2] - p[2])
        n = (u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0])
        area = math.sqrt(n[0] ** 2 + n[1] ** 2 + n[2] ** 2)
        un = (n[0] / area, n[1] / area, n[2] / area) if area > 1e-12 else (0.0, 0.0, 1.0)
        fn.append((un, n))
        for slot, v in enumerate((a, b, c)):
            corners[v].append((fi, slot))
    out_p, out_n = [], []
    out_t = [[0, 0, 0] for _ in tris]
    for v, lst in corners.items():
        groups = []  # [unit normal of first face, accumulated normal, [(fi, slot)]]
        for fi, slot in lst:
            un, n = fn[fi]
            for g in groups:
                if g[0][0] * un[0] + g[0][1] * un[1] + g[0][2] * un[2] >= cos_c:
                    g[1][0] += n[0]
                    g[1][1] += n[1]
                    g[1][2] += n[2]
                    g[2].append((fi, slot))
                    break
            else:
                groups.append([un, [n[0], n[1], n[2]], [(fi, slot)]])
        for un, acc, members in groups:
            length = math.sqrt(acc[0] ** 2 + acc[1] ** 2 + acc[2] ** 2) or 1.0
            idx = len(out_p)
            out_p.append(verts[v])
            out_n.append((acc[0] / length, acc[1] / length, acc[2] / length))
            for fi, slot in members:
                out_t[fi][slot] = idx
    return out_p, out_n, out_t


class Glb:
    def __init__(self):
        self.bin = bytearray()
        self.views, self.accessors, self.meshes, self.materials, self.nodes = [], [], [], [], []
        self.mat_of = {}

    def _view(self, data, target):
        while len(self.bin) % 4:
            self.bin.append(0)
        self.views.append({"buffer": 0, "byteOffset": len(self.bin), "byteLength": len(data), "target": target})
        self.bin += data
        return len(self.views) - 1

    def _acc(self, view, ctype, count, typ, lo=None, hi=None):
        a = {"bufferView": view, "componentType": ctype, "count": count, "type": typ}
        if lo is not None:
            a["min"], a["max"] = lo, hi
        self.accessors.append(a)
        return len(self.accessors) - 1

    def material(self, color):
        if color not in self.mat_of:
            r, g, b = (int(color[i:i + 2], 16) / 255 for i in (1, 3, 5))
            metal = 0.7 if color.upper().startswith(("#B87333", "#C0C", "#D1D1D1", "#C8CCD0", "#ACACAC")) else 0.05
            self.materials.append({
                "name": color,
                "pbrMetallicRoughness": {"baseColorFactor": [srgb_to_linear(r), srgb_to_linear(g), srgb_to_linear(b), 1.0],
                                         "metallicFactor": metal, "roughnessFactor": 0.5 if metal > 0.5 else 0.62},
                "doubleSided": True,
            })
            self.mat_of[color] = len(self.materials) - 1
        return self.mat_of[color]

    def mesh(self, name, prims):
        """prims: [(color, positions m, normals, triangles)] → mesh index."""
        out = []
        for color, pos, nrm, tris in prims:
            if not tris:
                continue
            pb = struct.pack(f"<{len(pos) * 3}f", *[c for p in pos for c in p])
            nb = struct.pack(f"<{len(nrm) * 3}f", *[c for p in nrm for c in p])
            ib = struct.pack(f"<{len(tris) * 3}I", *[i for t in tris for i in t])
            lo = [min(p[k] for p in pos) for k in range(3)]
            hi = [max(p[k] for p in pos) for k in range(3)]
            pa = self._acc(self._view(pb, 34962), 5126, len(pos), "VEC3", lo, hi)
            na = self._acc(self._view(nb, 34962), 5126, len(nrm), "VEC3")
            ia = self._acc(self._view(ib, 34963), 5125, len(tris) * 3, "SCALAR")
            out.append({"attributes": {"POSITION": pa, "NORMAL": na}, "indices": ia, "material": self.material(color)})
        self.meshes.append({"name": name, "primitives": out})
        return len(self.meshes) - 1

    def write(self, path, root_children, extras):
        gltf = {
            "asset": {"version": "2.0", "generator": "hangar tools/cad_to_glb.py"},
            "scene": 0,
            "scenes": [{"nodes": root_children, "extras": extras}],
            "nodes": self.nodes,
            "meshes": self.meshes,
            "materials": self.materials,
            "accessors": self.accessors,
            "bufferViews": self.views,
            "buffers": [{"byteLength": len(self.bin)}],
        }
        js = json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode()
        js += b" " * (-len(js) % 4)
        while len(self.bin) % 4:
            self.bin.append(0)
        with open(path, "wb") as f:
            f.write(struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(self.bin)))
            f.write(struct.pack("<II", len(js), 0x4E4F534A) + js)
            f.write(struct.pack("<II", len(self.bin), 0x004E4942) + bytes(self.bin))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("src")
    ap.add_argument("dst")
    ap.add_argument("--front", default="-y", choices=["+x", "-x", "+y", "-y"], help="CAD axis pointing forward")
    ap.add_argument("--cell", type=float, default=0.5, help="clustering cell in mm for dense parts (0 = keep all)")
    ap.add_argument("--dense", type=int, default=0, help="parts with more triangles than this are simplified")
    a = ap.parse_args()

    objs = read_3mf(a.src)
    motors, props = find_motors_and_props(objs)
    if len(motors) != 4:
        raise SystemExit("could not find the four motors")
    mc = [centre(o) for o in motors]
    ox = sum(c[0] for c in mc) / 4
    oy = sum(c[1] for c in mc) / 4
    oz = sum(c[2] for c in mc) / 4

    # CAD (mm) → Hangar body (x right, y forward, z up) → three.js / glTF (x, y up, z back), metres.
    def to_body(p):
        x, y, z = p[0] - ox, p[1] - oy, p[2] - oz
        if a.front == "+y":
            return (x, y, z)
        if a.front == "-y":
            return (-x, -y, z)
        if a.front == "+x":
            return (-y, x, z)
        return (y, -x, z)

    def to_gl(p):
        b = to_body(p)
        return (b[0] / 1000, b[2] / 1000, -b[1] / 1000)

    glb = Glb()
    prop_ids = {id(o) for o in props}
    by_color = defaultdict(lambda: ([], [], []))
    total_in = total_out = 0
    for o in objs:
        if id(o) in prop_ids:
            continue
        v, t = o["v"], o["t"]
        total_in += len(t)
        if len(t) > a.dense:
            v, t = simplify(v, t, a.cell)
        total_out += len(t)
        pos, nrm, tri = with_normals([to_gl(p) for p in v], t)
        P, N, T = by_color[o["color"]]
        base = len(P)
        P += pos
        N += nrm
        T += [(x + base, y + base, z + base) for x, y, z in tri]
    body_mesh = glb.mesh("geometry", [(c, P, N, T) for c, (P, N, T) in sorted(by_color.items())])
    glb.nodes.append({"name": "cad", "mesh": body_mesh})
    root = [0]

    # Propellers: own node each, pivoting on the motor axis.
    motor_gl = [to_gl(c) for c in mc]
    for o in props:
        total_in += len(o["t"])
        pc = to_gl(centre(o))
        m = min(motor_gl, key=lambda q: (q[0] - pc[0]) ** 2 + (q[2] - pc[2]) ** 2)
        pivot = (m[0], pc[1], m[2])
        v, t = simplify(o["v"], o["t"], a.cell) if len(o["t"]) > a.dense else (o["v"], o["t"])
        total_out += len(t)
        gl = [to_gl(p) for p in v]
        pos, nrm, tri = with_normals([(p[0] - pivot[0], p[1] - pivot[1], p[2] - pivot[2]) for p in gl], t)
        mi = glb.mesh("blades", [(o["color"], pos, nrm, tri)])
        body = to_body(centre(o))
        label = f"Propeller {'front' if body[1] > 0 else 'back'} {'right' if body[0] > 0 else 'left'}"
        glb.nodes.append({"name": label, "mesh": mi, "translation": list(pivot), "extras": {"prop": True, "label": label}})
        root.append(len(glb.nodes) - 1)

    # Named markers for the part list (the label keeps spaces; glTF loaders sanitise node names).
    flow = [centre(o) for o in objs if o["name"] == "akis_kamera"]
    names = Counter({"Motor": len(motors)})
    for o in objs:
        if o["name"] == "kart" and any(math.dist(centre(o), f) < 20 for f in flow):
            continue  # the optical-flow module's own board
        for pat, label in PART_NAMES:
            if re.match(pat, o["name"]):
                names[label] += 1
                break
    for label, n in sorted(names.items()):
        text = label if n == 1 else f"{label} ×{n}"
        glb.nodes.append({"name": text, "extras": {"label": text}})
        root.append(len(glb.nodes) - 1)

    lo = [min(to_body(p)[k] for o in objs for p in o["v"]) for k in range(3)]
    glb.write(a.dst, root, {"hangarAligned": True, "source": a.src.split("/")[-1], "units": "m"})
    print(f"{len(objs)} parts, {total_in:,} → {total_out:,} triangles, {len(by_color)} colours")
    print(f"motors (body mm): " + ", ".join(f"({to_body(c)[0]:.1f}, {to_body(c)[1]:.1f}, {to_body(c)[2]:.1f})" for c in mc))
    print(f"lowest point {lo[2]:.1f} mm below the motor plane; size {[round(-l * 2) for l in lo[:2]]} mm")


if __name__ == "__main__":
    main()
