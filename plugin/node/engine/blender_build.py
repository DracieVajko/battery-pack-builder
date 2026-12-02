"""Blender 4.2+ / 5.x headless builder for battery-pack-builder.

Run as:
    blender --background --factory-startup --python blender_build.py -- job.json

Reads a job produced by engine/cad.cjs, builds every part as its own object,
cuts the holes with one joined cutter (one boolean per part instead of one per
hole), exports an STL per part plus an assembly STL, renders a preview, and writes
build-result.json next to the job file.

Only the Blender API is used, so no add-ons have to be enabled.
"""

import json
import os
import sys
import time
import traceback

import bpy
import bmesh
from mathutils import Matrix, Vector

SEGMENTS = 28


def log(msg):
    print("[builder] %s" % msg, flush=True)


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for block in (bpy.data.meshes, bpy.data.objects, bpy.data.materials):
        for item in list(block):
            try:
                block.remove(item)
            except Exception:
                pass


def box_mesh(name, w, h, t):
    verts = [(0, 0, 0), (w, 0, 0), (w, h, 0), (0, h, 0),
             (0, 0, t), (w, 0, t), (w, h, t), (0, h, t)]
    faces = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
             (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]
    me = bpy.data.meshes.new(name)
    me.from_pydata(verts, [], faces)
    me.update()
    me.validate()
    return me


def new_object(name, mesh):
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def hole_radius(hole):
    rect = hole.get("rect")
    if rect:
        return (float(rect["w"]) ** 2 + float(rect["h"]) ** 2) ** 0.5 / 2.0
    return float(hole["d"]) / 2.0


def hole_centre(hole):
    return (float(hole["x"]), float(hole["y"]))


def split_conflicting(holes):
    """Split holes into groups that do not overlap each other.

    Why: one joined cutter mesh whose cylinders intersect is self-intersecting, and
    an EXACT difference against a self-intersecting cutter can delete the whole
    plate - which is exactly what a vent grid overlapping a bolt hole did. Groups of
    mutually disjoint holes stay valid; each group costs one boolean.
    """
    groups = []
    for hole in holes:
        hx, hy = hole_centre(hole)
        hr = hole_radius(hole)
        placed = False
        for group in groups:
            conflict = False
            for other in group:
                ox, oy = hole_centre(other)
                if ((hx - ox) ** 2 + (hy - oy) ** 2) ** 0.5 < hr + hole_radius(other) + 0.05:
                    conflict = True
                    break
            if not conflict:
                group.append(hole)
                placed = True
                break
        if not placed:
            groups.append([hole])
    return groups


def cutter_from_holes(name, t, holes):
    """One mesh holding the given holes: cylinders and rectangular slots."""
    bm = bmesh.new()
    made = 0
    for hole in holes:
        depth = hole.get("depth")
        if depth is None:
            z0, dz = -1.0, t + 2.0
        else:
            z0, dz = t - float(depth), float(depth) + 1.0
        zc = z0 + dz / 2.0
        rect = hole.get("rect")
        if rect:
            w = float(rect["w"])
            h = float(rect["h"])
            sub = bmesh.new()
            bmesh.ops.create_cube(sub, size=1.0)
            for v in sub.verts:
                v.co.x = hole["x"] + v.co.x * w
                v.co.y = hole["y"] + v.co.y * h
                v.co.z = zc + v.co.z * dz
            append_bmesh(bm, sub)
            sub.free()
            made += 1
            continue
        radius = float(hole["d"]) / 2.0
        mat = Matrix.Translation((hole["x"], hole["y"], zc))
        bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=SEGMENTS,
                              radius1=radius, radius2=radius, depth=dz, matrix=mat)
        made += 1
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    me.update()
    return me, made


def append_bmesh(target, source):
    me = bpy.data.meshes.new("tmp_append")
    source.to_mesh(me)
    target.from_mesh(me)
    bpy.data.meshes.remove(me)


def apply_boolean(target, cutter):
    mod = target.modifiers.new("cut", "BOOLEAN")
    mod.operation = "DIFFERENCE"
    mod.object = cutter
    try:
        mod.solver = "EXACT"
    except Exception:
        pass
    bpy.context.view_layer.objects.active = target
    target.select_set(True)
    ok = True
    try:
        bpy.ops.object.modifier_apply(modifier=mod.name)
    except Exception as exc:
        log("modifier_apply failed (%s), baking evaluated mesh" % exc)
        ok = False
        deps = bpy.context.evaluated_depsgraph_get()
        eval_obj = target.evaluated_get(deps)
        baked = bpy.data.meshes.new_from_object(eval_obj)
        target.modifiers.clear()
        old = target.data
        target.data = baked
        bpy.data.meshes.remove(old)
    try:
        bpy.data.objects.remove(cutter, do_unlink=True)
    except Exception:
        pass
    return ok


def mesh_stats(mesh):
    bm = bmesh.new()
    bm.from_mesh(mesh)
    non_manifold = sum(1 for e in bm.edges if not e.is_manifold)
    try:
        volume = abs(bm.calc_volume(signed=True))
    except Exception:
        volume = 0.0
    bm.free()
    return {"triangles": len(mesh.loop_triangles) if mesh.loop_triangles else len(mesh.polygons),
            "vertices": len(mesh.vertices),
            "nonManifoldEdges": non_manifold,
            "volumeMm3": round(volume, 1)}


def cleanup(obj):
    """Boolean output often carries duplicate verts and slivers; weld them so the
    STL is watertight and the slicer does not have to repair anything."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=1e-4)
    bmesh.ops.dissolve_degenerate(bm, dist=1e-4, edges=bm.edges[:])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.validate(verbose=False)
    obj.data.update()


def triangulate(obj):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()


def export_stl(obj, filepath):
    for o in bpy.context.scene.objects:
        o.select_set(False)
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    props = bpy.ops.wm.stl_export.get_rna_type().properties.keys()
    kwargs = {"filepath": filepath}
    if "export_selected_objects" in props:
        kwargs["export_selected_objects"] = True
    elif "use_selection" in props:
        kwargs["use_selection"] = True
    if "global_scale" in props:
        kwargs["global_scale"] = 1.0
    bpy.ops.wm.stl_export(**kwargs)


def transform_verts(mesh, rot, loc):
    """Copy a mesh, permute its axes for the assembly and move it into place."""
    out = mesh.copy()
    for v in out.vertices:
        x, y, z = v.co
        if rot == "y":
            v.co = (x + loc[0], z + loc[1], y + loc[2])
        elif rot == "x":
            v.co = (z + loc[0], x + loc[1], y + loc[2])
        else:
            v.co = (x + loc[0], y + loc[1], z + loc[2])
    if rot in ("x", "y"):
        bm = bmesh.new()
        bm.from_mesh(out)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
        bm.to_mesh(out)
        bm.free()
    out.update()
    return out


def cell_color(group):
    palette = [(0.85, 0.91, 0.99), (0.84, 0.92, 0.83), (1.0, 0.90, 0.80),
               (0.97, 0.81, 0.80), (0.89, 0.84, 0.92), (0.82, 0.94, 0.94),
               (1.0, 0.95, 0.80), (0.96, 0.85, 0.94)]
    return palette[(group or 0) % len(palette)]


def build_assembly(part_objects, job):
    """Show cells and the real part positions so the render reads as a pack."""
    coll = bpy.context.scene.collection
    bodies = []
    for cell in job.get("cells", []):
        me = bpy.data.meshes.new("cell")
        bm = bmesh.new()
        d = float(cell["d"])
        h = float(cell["h"])
        if cell.get("axis") == "x":
            mat = Matrix.Translation((cell["x"], cell["y"], cell["z"])) @ Matrix.Rotation(1.5707963, 4, "Y")
        else:
            mat = Matrix.Translation((cell["x"], cell["y"], cell["z"]))
        bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=24,
                              radius1=d / 2.0, radius2=d / 2.0, depth=h, matrix=mat)
        bm.to_mesh(me)
        bm.free()
        obj = new_object("cell-%s" % cell.get("x"), me)
        col = cell_color(cell.get("group"))
        obj.color = (col[0], col[1], col[2], 1.0)
        bodies.append(obj)

    for part in part_objects:
        place = part.get("place") or {}
        loc = (place.get("x", 0.0), place.get("y", 0.0), place.get("z", 0.0))
        me = transform_verts(part["object"].data, place.get("rot", "z"), loc)
        obj = new_object(part["name"] + "-placed", me)
        obj.color = (0.72, 0.74, 0.78, 1.0)
        bodies.append(obj)
        # The flat original stays in the scene from the export loop. Leave it there
        # and the assembly STL and the render contain every panel twice: once in
        # place, once stacked at the origin. Unlink it now that its mesh is copied.
        try:
            bpy.context.scene.collection.objects.unlink(part["object"])
        except Exception:
            pass
    return bodies


def scene_bounds(objects):
    lo = Vector((1e9, 1e9, 1e9))
    hi = Vector((-1e9, -1e9, -1e9))
    for o in objects:
        for corner in o.bound_box:
            world = o.matrix_world @ Vector(corner)
            lo = Vector((min(lo[i], world[i]) for i in range(3)))
            hi = Vector((max(hi[i], world[i]) for i in range(3)))
    return lo, hi


def setup_render(objects, job, out_png):
    scene = bpy.context.scene
    lo, hi = scene_bounds(objects)
    center = (lo + hi) / 2.0
    size = (hi - lo).length

    cam_data = bpy.data.cameras.new("cam")
    cam_data.lens = 52
    cam = bpy.data.objects.new("cam", cam_data)
    scene.collection.objects.link(cam)
    direction = Vector((1.0, -1.35, 0.85)).normalized()
    cam.location = center + direction * size * 1.15
    cam.rotation_euler = (center - cam.location).to_track_quat("-Z", "Y").to_euler()
    scene.camera = cam

    light_data = bpy.data.lights.new("sun", type="SUN")
    light_data.energy = 3.2
    light = bpy.data.objects.new("sun", light_data)
    light.rotation_euler = (0.9, 0.12, 0.7)
    scene.collection.objects.link(light)

    scene.render.engine = "BLENDER_WORKBENCH"
    shading = scene.display.shading
    shading.light = "STUDIO"
    shading.color_type = "OBJECT"
    shading.show_cavity = True
    shading.cavity_type = "BOTH"
    shading.show_shadows = True
    scene.display.render_aa = "8"
    scene.render.film_transparent = False
    scene.world = bpy.data.worlds.new("w")
    scene.render.resolution_x = int((job.get("render") or {}).get("width", 1400))
    scene.render.resolution_y = int((job.get("render") or {}).get("height", 1000))
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.filepath = out_png
    bpy.ops.render.render(write_still=True)
    return out_png


def render_only(job, out_dir, result, started):
    """Import the assembly STL and render it. Separate process on purpose."""
    stl = job.get("assemblyStl")
    props = bpy.ops.wm.stl_import.get_rna_type().properties.keys()
    if not stl or not os.path.exists(stl):
        result["warnings"].append("assembly STL na render chyba")
    else:
        kwargs = {"filepath": stl}
        bpy.ops.wm.stl_import(**kwargs)
        bodies = [o for o in bpy.context.scene.objects if o.type == "MESH"]
        for o in bodies:
            o.color = (0.74, 0.76, 0.80, 1.0)
        if bodies:
            png = os.path.join(out_dir, "preview.png")
            setup_render(bodies, job, png)
            result["render"] = png if os.path.exists(png) else None
            result["ok"] = True
    result["elapsedSec"] = round(time.time() - started, 1)
    with open(os.path.join(out_dir, "build-result.json"), "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False, indent=2)
    log("render hotovy za %.1fs" % result["elapsedSec"])
    return 0


def main():
    argv = sys.argv
    if "--" not in argv:
        print("no job file given")
        return 1
    job_file = argv[argv.index("--") + 1]
    with open(job_file, "r", encoding="utf-8") as fh:
        job = json.load(fh)
    out_dir = job["outDir"]
    os.makedirs(out_dir, exist_ok=True)

    started = time.time()
    result = {"ok": False, "parts": [], "warnings": [], "blender": bpy.app.version_string}
    reset_scene()

    if job.get("renderOnly"):
        return render_only(job, out_dir, result, started)

    built = []
    total = len(job.get("parts", []))
    for pi, part in enumerate(job.get("parts", [])):
        name = part["name"]
        log("part %d/%d %s (%d holes)" % (pi + 1, total, name, len(part.get("holes") or [])))
        w = float(part["w"])
        h = float(part["h"])
        t = float(part["t"])
        holes = part.get("holes") or []
        try:
            me = box_mesh(name, w, h, t)
            obj = new_object(name, me)
            if holes:
                groups = split_conflicting(holes)
                for gi, group in enumerate(groups):
                    cutter_mesh, made = cutter_from_holes(name + "-cut%d" % gi, t, group)
                    if not made:
                        continue
                    cutter = new_object(name + "-cut%d" % gi, cutter_mesh)
                    apply_boolean(obj, cutter)
                if not len(obj.data.polygons):
                    # Last resort: one boolean per hole, which cannot self-intersect.
                    log("%s: joined cutter emptied the mesh, retrying hole by hole" % name)
                    bpy.data.objects.remove(obj, do_unlink=True)
                    obj = new_object(name, box_mesh(name + "-retry", w, h, t))
                    for hole in holes:
                        single, made = cutter_from_holes(name + "-one", t, [hole])
                        if not made:
                            continue
                        cut = new_object(name + "-one", single)
                        apply_boolean(obj, cut)
                    result["warnings"].append("%s potreboval diery po jednej (zlozity rez)" % name)
            cleanup(obj)
            stats = mesh_stats(obj.data)
            stl = os.path.join(out_dir, "stl", name + ".stl")
            os.makedirs(os.path.dirname(stl), exist_ok=True)
            export_stl(obj, stl)
            entry = {"name": name, "file": stl, "bytes": os.path.getsize(stl), "holes": len(holes)}
            if not stats["triangles"]:
                result["warnings"].append("%s vysiel prazdny (0 trojuholnikov) - rez zlyhal" % name)
            entry.update(stats)
            if stats["nonManifoldEdges"]:
                result["warnings"].append("%s má %d neuzavretých hrán" % (name, stats["nonManifoldEdges"]))
            result["parts"].append(entry)
            built.append({"name": name, "object": obj, "place": part.get("place") or {}})
        except Exception as exc:
            result["warnings"].append("%s zlyhal: %s" % (name, exc))
            log(traceback.format_exc())

    # assembly: cells + placed parts, exported and rendered
    try:
        bodies = build_assembly(built, job)
        if bodies:
            lo, hi = scene_bounds(bodies)
            for o in bpy.context.scene.objects:
                o.select_set(True)
            asm = os.path.join(out_dir, "stl", "assembly.stl")
            log("assembly objects: %d, bodies %d" % (len(bpy.context.scene.objects), len(bodies)))
            glo, ghi = scene_bounds(bodies)
            log("bodies bounds z %.2f..%.2f" % (glo[2], ghi[2]))
            for o in bodies:
                if "panel" in o.name and ("bottom" in o.name or "lid" in o.name):
                    blo, bhi = scene_bounds([o])
                    log("  found %s z %.2f..%.2f" % (o.name, blo[2], bhi[2]))
            for o in bodies[:3] + bodies[-3:]:
                lo2, hi2 = scene_bounds([o])
                log("  %s z %.2f..%.2f tris %d" % (o.name, lo2[2], hi2[2], len(o.data.polygons)))
            props = bpy.ops.wm.stl_export.get_rna_type().properties.keys()
            kwargs = {"filepath": asm}
            if "export_selected_objects" in props:
                kwargs["export_selected_objects"] = True
            elif "use_selection" in props:
                kwargs["use_selection"] = True
            bpy.ops.wm.stl_export(**kwargs)
            result["assembly"] = {
                "file": asm,
                "bbox": [round(hi[i] - lo[i], 1) for i in range(3)],
            }
            # Rendering is a separate, time-bounded pass: a preview must never hold
            # the STL hostage, and a hung GL context is not catchable in-process.
            result["render"] = None
    except Exception as exc:
        result["warnings"].append("Zostava/render zlyhali: %s" % exc)
        log(traceback.format_exc())

    result["ok"] = len(result["parts"]) > 0
    result["elapsedSec"] = round(time.time() - started, 1)
    with open(os.path.join(out_dir, "build-result.json"), "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False, indent=2)
    log("hotovo: %d dielov za %.1fs" % (len(result["parts"]), result["elapsedSec"]))
    return 0


if __name__ == "__main__":
    try:
        main()
    except Exception:
        traceback.print_exc()
        sys.exit(1)
