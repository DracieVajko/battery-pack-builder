#!/usr/bin/env node
/**
 * Artifact verification: reads the exported binary STL files and checks what they
 * actually contain, without trusting the generator that wrote them.
 *
 * Why this exists: every other test in this repo asks the code what it thinks it
 * did. This one asks the shipped mesh. It is the check that catches a pocket cut
 * in the wrong place, a plate that lost a hole to a boolean, or a mesh that is not
 * closed - the failures that only show up on the printer.
 *
 *   node tests/artifact.mjs            # a small 4S2P pack: one plate, ~20 s
 *   BP_FULL=1 node tests/artifact.mjs  # the 13S4P example, which splits the plate
 *   BP_KEEP=1 node tests/artifact.mjs  # keep the project folder for inspection
 *
 * The default is deliberately small: a Blender build of a split 52-cell pack takes
 * minutes, and a test nobody waits for is a test nobody runs.
 *
 * Techniques:
 *   - binary STL parse (no dependency)
 *   - watertightness by undirected edge pairing, counted here rather than read
 *     from Blender's report
 *   - signed volume by the divergence theorem, compared with the analytic volume
 *   - point-in-mesh at a chosen z: a vertical ray at a pocket centre must find no
 *     material, and at a point between pockets it must find material
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const pluginRoot = path.resolve(here, '..');
const P = require(path.join(pluginRoot, 'node', 'engine', 'project.cjs'));

let passed = 0;
const failures = [];
function ok(cond, label, detail) {
  if (cond) { passed++; console.log('  ok   ' + label); }
  else { failures.push(label + (detail ? ' — ' + detail : '')); console.log('  FAIL ' + label + (detail ? ' — ' + detail : '')); }
}

/* ------------------------------------------------------------------ */
/* binary STL                                                          */
/* ------------------------------------------------------------------ */

function readStl(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 84) throw new Error('too short for a binary STL: ' + file);
  const count = buf.readUInt32LE(80);
  const expected = 84 + count * 50;
  if (buf.length !== expected) {
    throw new Error(file + ': header says ' + count + ' triangles (' + expected + ' B), file is ' + buf.length + ' B');
  }
  const tris = new Float64Array(count * 9);
  let off = 84;
  for (let i = 0; i < count; i++) {
    off += 12; // normal, recomputed from vertices instead of trusted
    for (let v = 0; v < 3; v++) {
      tris[i * 9 + v * 3] = buf.readFloatLE(off);
      tris[i * 9 + v * 3 + 1] = buf.readFloatLE(off + 4);
      tris[i * 9 + v * 3 + 2] = buf.readFloatLE(off + 8);
      off += 12;
    }
    off += 2; // attribute byte count
  }
  return { count, tris };
}

function bbox(mesh) {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.tris.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      const v = mesh.tris[i + a];
      if (v < lo[a]) lo[a] = v;
      if (v > hi[a]) hi[a] = v;
    }
  }
  return { lo, hi, size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] };
}

function volume(mesh) {
  let v = 0;
  const t = mesh.tris;
  for (let i = 0; i < t.length; i += 9) {
    v += (t[i] * (t[i + 4] * t[i + 8] - t[i + 5] * t[i + 7]) -
      t[i + 1] * (t[i + 3] * t[i + 8] - t[i + 5] * t[i + 6]) +
      t[i + 2] * (t[i + 3] * t[i + 7] - t[i + 4] * t[i + 6])) / 6;
  }
  return Math.abs(v);
}

/** Watertight = every undirected edge is shared by exactly two triangles. */
function edgeReport(mesh) {
  const key = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
  const seen = new Map();
  const t = mesh.tris;
  const vkey = (i) => [t[i].toFixed(3), t[i + 1].toFixed(3), t[i + 2].toFixed(3)].join(',');
  for (let i = 0; i < t.length; i += 9) {
    const p = [vkey(i), vkey(i + 3), vkey(i + 6)];
    for (let e = 0; e < 3; e++) {
      const k = key(p[e], p[(e + 1) % 3]);
      seen.set(k, (seen.get(k) || 0) + 1);
    }
  }
  let open = 0;
  let over = 0;
  for (const n of seen.values()) {
    if (n === 1) open++;
    else if (n > 2) over++;
  }
  return { edges: seen.size, open, over };
}

/**
 * Is (x,y,z) inside the solid? Cast a ray downward and count every face it passes
 * below z: an odd count means the point is enclosed. A blind pocket at a cell
 * centre gives bottom face + pocket floor = two crossings, so the point reads as
 * empty, while the same height between pockets reads as solid.
 */
function solidAt(mesh, x, y, z) {
  const t = mesh.tris;
  let crossings = 0;
  for (let i = 0; i < t.length; i += 9) {
    const ax = t[i], ay = t[i + 1], az = t[i + 2];
    const bx = t[i + 3], by = t[i + 4], bz = t[i + 5];
    const cx = t[i + 6], cy = t[i + 7], cz = t[i + 8];
    const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(den) < 1e-12) continue;
    const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / den;
    const l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / den;
    const l3 = 1 - l1 - l2;
    if (l1 < -1e-9 || l2 < -1e-9 || l3 < -1e-9) continue;
    const zHit = l1 * az + l2 * bz + l3 * cz;
    if (zHit < z) crossings++;
  }
  return { inside: crossings % 2 === 1, crossings };
}

/* ------------------------------------------------------------------ */

async function main() {
  const root = path.join(os.tmpdir(), 'bp-artifact-' + process.pid);
  fs.rmSync(root, { recursive: true, force: true });
  const config = { projectDir: root };

  const full = process.env.BP_FULL === '1';
  const example = full
    ? JSON.parse(fs.readFileSync(path.join(pluginRoot, '..', 'examples', 'ebike-13s4p-21700.json'), 'utf8'))
    : {
      title: 'Artifact audit 4S2P',
      name: 'artifact-4s2p',
      spec: {
        title: 'Artifact audit 4S2P',
        envelope: { width: 170, height: 130, depth: 95, material: 'petg', wallThickness: 2.4, sheetMaterial: 'aluminium', sheetThickness: 2.0, tolerance: 0.35 },
        cells: { format: 'cylindrical', preset: '21700', series: 4, parallel: 2, orientation: 'upright', packing: 'stagger', gapMm: 1.0 },
        holder: { enabled: true, plateThickness: 3.0, pocketClearance: 0.3, columnGapMm: 1.0, floorMm: 0.8 },
        busbar: { material: 'nickel', thicknessMm: 0.2, widthMm: 12, layers: 4 },
        electrical: { loadCurrentA: 30 },
        components: [{ id: 'bms', role: 'bms', label: 'BMS 4S 40A', w: 60, d: 40, h: 12, currentA: 40 }],
        vents: { enabled: true, areaPerCellMm2: 60 },
        fasteners: { bolt: 'M4', insert: 'heat_set' },
      },
    };
  const created = P.createProject(config, example);
  const solved = P.solve(config, created.dir);
  if (!solved.ok) {
    ok(false, 'solve for the audit', solved.message);
    return;
  }
  ok(true, 'solved ' + solved.summary.configuration + ' (' + solved.summary.cells + ' cells)');

  const approved = P.review(config, created.dir, { decision: 'approve', designHash: solved.designHash });
  if (!approved.ok) {
    ok(false, 'approve for the audit', approved.message);
    return;
  }
  const built = P.build(config, created.dir, { render: false });
  if (!built.ok) {
    if (built.code === 'NO_BLENDER') {
      console.log('  skip  no Blender on this machine, the audit needs a build');
      process.exitCode = 2;
      return;
    }
    // A Blender that cannot start says nothing about the geometry. Report it as
    // unverified (exit 2) instead of a product failure, and never as a pass.
    if (built.code === 'BLENDER_FAILED' && !(built.parts || []).length) {
      console.log('  blocked  Blender did not run (' + (built.message || '') + ')');
      if (built.detail) console.log(String(built.detail).split('\n').slice(-3).join('\n'));
      console.log('  the artifact audit is unverified until Blender starts again');
      process.exitCode = 2;
      return;
    }
    ok(false, 'build for the audit', built.message);
    return;
  }

  const design = JSON.parse(fs.readFileSync(path.join(created.dir, 'design.json'), 'utf8'));
  const holder = design.layout.holder;
  const tb = holder.tiles.filter((t) => t.plate === 'holder-bottom-1');

  console.log('\nholder bottom, ' + tb.length + ' tile(s)');
  let audited = 0;
  for (const tile of tb) {
    const name = 'holder-bottom-1-tile-' + (tile.tx + 1) + 'x' + (tile.ty + 1);
    const file = path.join(created.dir, 'stl', name + '.stl');
    if (!fs.existsSync(file)) {
      ok(false, 'tile exported', name);
      continue;
    }
    const mesh = readStl(file);
    const box = bbox(mesh);
    const edges = edgeReport(mesh);
    const vol = volume(mesh);

    ok(Math.abs(box.size[0] - tile.w) < 0.05 && Math.abs(box.size[1] - tile.h) < 0.05 &&
      Math.abs(box.size[2] - tile.thickness) < 0.05,
      name + ': bounding box matches the design (' + box.size.map((v) => v.toFixed(2)).join(' × ') + ')',
      'design ' + tile.w + ' × ' + tile.h + ' × ' + tile.thickness);

    ok(edges.open === 0 && edges.over === 0, name + ': closed mesh by edge pairing',
      edges.open + ' open, ' + edges.over + ' non-manifold');

    // Analytic volume only holds when the tile edges do not slice pockets: a
    // clamped tile loses part of its circles, so the formula would over-count.
    // Every hole on this plate is in the list the layout produced - pockets and
    // through bolts alike - so the analytic volume needs no second rule.
    const plate = holder.plates.find((pl) => pl.id === tile.plate);
    const pocketDepth = plate && plate.blind ? plate.pocketDepth : tile.thickness;
    const plateVol = tile.w * tile.h * tile.thickness;
    let holeVol = 0;
    for (const h of tile.holes) {
      const depth = h.kind === 'bolt' ? tile.thickness : pocketDepth;
      holeVol += Math.PI * (h.d / 2) ** 2 * depth;
    }
    const analytic = plateVol - holeVol;
    if (holder.cleanSplit) {
      const err = Math.abs(vol - analytic) / analytic;
      ok(err < 0.03, name + ': solid volume matches plate minus blind pockets (' + (err * 100).toFixed(1) + ' % off)',
        'mesh ' + Math.round(vol) + ' mm³ vs analytic ' + Math.round(analytic) + ' mm³');
    } else {
      ok(vol > analytic * 0.9 && vol < plateVol,
        name + ': volume is between the clamped and the solid plate (' + Math.round(vol) + ' mm³)',
        'clamped ' + Math.round(analytic) + ' to ' + Math.round(plateVol));
    }

    // Pocket geometry, measured from the mesh at the pocket mid-depth.
    const zProbe = (holder.floorMm || 0.8) + ((tile.thickness - (holder.floorMm || 0.8)) / 2);
    let pocketsFound = 0;
    const cellsInTile = tile.holes.filter((h) => h.kind !== 'bolt');
    for (const h of cellsInTile) {
      const r = solidAt(mesh, h.x, h.y, zProbe);
      if (!r.inside) pocketsFound++;
    }
    ok(pocketsFound === cellsInTile.length,
      name + ': every one of ' + cellsInTile.length + ' pockets is open in the mesh',
      pocketsFound + ' open');

    // A blind plate must keep a floor under each cell: the cell has to rest on
    // something, and a through-hole there means the cell falls out.
    if (plate && plate.blind) {
      const zFloor = Math.max(0.1, (holder.floorMm || 0.8) * 0.5);
      let floors = 0;
      const missing = [];
      for (const h of cellsInTile) {
        const r = solidAt(mesh, h.x, h.y, zFloor);
        if (r.inside) floors++;
        else missing.push(Math.round(h.x) + ',' + Math.round(h.y));
      }
      ok(floors === cellsInTile.length,
        name + ': every cell has a floor under it (' + floors + '/' + cellsInTile.length + ')',
        missing.length ? 'no floor at ' + missing.slice(0, 4).join(' ') : '');
    }

    // Between two neighbouring pockets there must be material: the web.
    let webs = 0;
    let websExpected = 0;
    for (let i = 0; i + 1 < cellsInTile.length; i++) {
      const a = cellsInTile[i];
      const b = cellsInTile[i + 1];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist > holder.pocketD + 3 || dist < holder.pocketD - 1) continue; // not neighbours
      websExpected++;
      const probe = solidAt(mesh, (a.x + b.x) / 2, (a.y + b.y) / 2, tile.thickness / 2);
      if (probe.inside) webs++;
    }
    ok(websExpected === 0 || webs === websExpected,
      name + ': the web between neighbouring pockets is solid (' + webs + '/' + websExpected + ')');

    audited++;
  }
  ok(audited === tb.length, 'every holder tile was audited (' + audited + '/' + tb.length + ')');

  console.log('\nassembly');
  const asmFile = path.join(created.dir, 'stl', 'assembly.stl');
  if (fs.existsSync(asmFile)) {
    const asm = readStl(asmFile);
    const box = bbox(asm);
    const spec = design.spec;
    const t = spec.envelope.sheetThickness;
    const want = [spec.envelope.width + 2 * t, spec.envelope.height + 2 * t, spec.envelope.depth + 2 * t];
    ok(box.size.every((v, i) => Math.abs(v - want[i]) < 1.5),
      'assembly bounding box is the envelope plus two sheet thicknesses (' + box.size.map((v) => v.toFixed(1)).join(' × ') + ')',
      'expected ' + want.join(' × '));
  } else {
    ok(false, 'assembly STL exists');
  }

  if (!process.env.BP_KEEP) fs.rmSync(root, { recursive: true, force: true });
  else console.log('\nkept: ' + created.dir);
}

main()
  .catch((e) => { failures.push('threw: ' + (e && e.message)); console.log('  FAIL threw: ' + (e && e.stack ? e.stack.split('\n')[0] : e)); })
  .finally(() => {
    console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
    if (failures.length) {
      for (const f of failures) console.log(' - ' + f);
      process.exitCode = 1;
    }
  });
