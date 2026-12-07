'use strict';
/**
 * CAD: turns the solved layout into printable/hackable parts and, when Blender is
 * available, into real STL files plus a preview render.
 *
 * Blender is the only external tool. When it is missing the same job file is
 * written next to a ready-to-run command, so nothing is lost - the user just runs
 * it themselves. Every hole lands in the job file first, which is why the report
 * can print exact coordinates without Blender ever being present.
 *
 * Part semantics: a part is a flat plate, `w` along local x, `h` along local y,
 * `t` along local z, with an optional `place.rot` used only for the assembly view:
 *   rot 'z' - stays flat (bottom, lid, holders)
 *   rot 'y' - local x -> world x, local y -> world z, t -> world y  (front/back)
 *   rot 'x' - local x -> world y, local y -> world z, t -> world x  (left/right)
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { round } = require('./spec.cjs');

const VERSION = '1.0.0';
const SIDE_SCREW = { d: 3.4, dx: 6 };

function findBlender(configPath) {
  if (configPath && fs.existsSync(configPath)) return configPath;
  if (process.env.BLENDER_EXE && fs.existsSync(process.env.BLENDER_EXE)) return process.env.BLENDER_EXE;

  const roots = process.platform === 'win32'
    ? ['C:\\Program Files\\Blender Foundation', 'C:\\Program Files (x86)\\Blender Foundation']
    : ['/Applications', '/usr/share/blender', '/opt/blender'];
  const found = [];
  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root); } catch { continue; }
    for (const e of entries) {
      const candidates = [
        path.join(root, e, 'blender.exe'),
        path.join(root, e, 'blender'),
        path.join(root, e, 'Contents', 'MacOS', 'Blender'),
      ];
      for (const c of candidates) if (fs.existsSync(c)) found.push(c);
    }
  }
  if (found.length) {
    found.sort((a, b) => versionScore(b) - versionScore(a));
    return found[0];
  }
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['blender'], { encoding: 'utf8' });
  if (which.status === 0) {
    const first = String(which.stdout || '').split(/\r?\n/).filter(Boolean)[0];
    if (first && fs.existsSync(first)) return first;
  }
  return null;
}

function versionScore(p) {
  const m = p.match(/(\d+)\.(\d+)/);
  return m ? Number(m[1]) * 100 + Number(m[2]) : 0;
}

/* ------------------------------------------------------------------ */
/* Part generation                                                     */
/* ------------------------------------------------------------------ */

function buildParts(spec, layout) {
  const parts = [];
  const cell = spec._resolvedCell;
  const W = spec.envelope.width;
  const H = spec.envelope.height;
  const D = spec.envelope.depth;
  const t = Number(spec.envelope.sheetThickness) || 2;
  const boltHole = layout.fasteners.holeDiameter || 4.5;
  const bolts = layout.fasteners.positions || [];

  /* ---------- printed holder tiles ---------- */
  if (layout.holder && layout.holder.enabled) {
    const h = layout.holder;
    const plateOrigin = {
      x: layout.planBlock.x - h.borderMm,
      y: layout.planBlock.y - h.borderMm,
    };
    for (const tile of h.tiles) {
      const plate = h.plates.find((p) => p.id === tile.plate);
      const offX = tile.x0 != null ? tile.x0 : tile.tx * h.tileW;
      const offY = tile.y0 != null ? tile.y0 : tile.ty * h.tileH;
      // The layout already decided every hole this plate has, including the ones
      // the through bolts make. Only the depth rule lives here.
      const holes = tile.holes.map((hole) => ({
        x: hole.x, y: hole.y, d: hole.d,
        depth: hole.kind === 'bolt' ? null : (plate && plate.blind ? plate.pocketDepth : null),
      }));
      parts.push({
        name: 'holder-' + tile.plate.replace(/^holder-/, '') + '-tile-' + (tile.tx + 1) + 'x' + (tile.ty + 1),
        cutAt: { x: round(offX, 2), y: round(offY, 2) },
        group: 'printed',
        w: tile.w, h: tile.h, t: tile.thickness,
        holes,
        printNote: plate && plate.blind
          ? 'Slepé kapsy hĺbky ' + plate.pocketDepth + ' mm - články sa vkladajú z hornej strany.'
          : 'Priechodzie diery - článok prejde skrz.',
        place: {
          x: round(plateOrigin.x + offX, 2),
          y: round(plateOrigin.y + offY, 2),
          z: round(plate ? plate.z : 0, 2),
          rot: 'z',
        },
      });
    }
  }

  /* ---------- prismatic clamp end plates ---------- */
  if (cell.format === 'prismatic' && layout.plan.mode === 'stack') {
    const nStacks = layout.plan.stacks || 1;
    const boltD = ({ M4: 4.5, M5: 5.5, M6: 6.6, M8: 9 })[spec.prismaticClamp.bolt] || 6.6;
    const stackEnd = (layout.plan.totalT || 0) - spec.prismaticClamp.endPlateMm;
    const rowPitch = cell.w + (Number(spec.cells.gapMm) || 0);
    for (let i = 0; i < nStacks; i++) {
      for (const side of ['A', 'B']) {
        const inset = Math.min(11, Math.min(cell.w, cell.h) / 4);
        const holes = [[inset, inset], [cell.w - inset, inset], [inset, cell.h - inset], [cell.w - inset, cell.h - inset]]
          .map(([x, y]) => ({ x: round(x, 2), y: round(y, 2), d: boltD, depth: null }));
        parts.push({
          name: 'clamp-endplate-' + (i + 1) + side,
          group: 'plate',
          w: cell.w, h: cell.h, t: spec.prismaticClamp.endPlateMm,
          holes,
          printNote: 'Koncová doska zovretia na ' + spec.prismaticClamp.forceN + ' N. Tlač 100 % infill alebo plech 4-6 mm.',
          place: { x: side === 'A' ? 0 : stackEnd, y: round(i * rowPitch, 2), z: 0, rot: 'x' },
        });
      }
    }
  }

  /* ---------- sheet panels ---------- */
  // The through bolts run along z, so they only pierce the bottom and the lid.
  const bottomHoles = [];
  const lidHoles = [];
  for (const b of bolts) {
    bottomHoles.push({ x: round(b.x + t, 2), y: round(b.y + t, 2), d: round(boltHole, 2), depth: null });
    lidHoles.push({ x: round(b.x + t, 2), y: round(b.y + t, 2), d: round(boltHole, 2), depth: null });
  }
  if (layout.vents && layout.vents.enabled) {
    for (const v of layout.vents.holes) {
      lidHoles.push({ x: round(v.x + t, 2), y: round(v.y + t, 2), d: v.d, depth: null });
      // Bottom vents too: with alternating polarity half the cells vent downward.
      bottomHoles.push({ x: round(v.x + t, 2), y: round(v.y + t, 2), d: v.d, depth: null });
    }
  }

  // Wall screws: each side wall gets a row at the bottom edge and one at the top,
  // and the bottom panel / lid get matching holes so the box actually closes.
  const walls = [
    { panel: 'panel-front', rot: 'y', length: W, at: 0, axis: 'y' },
    { panel: 'panel-back', rot: 'y', length: W, at: H, axis: 'y' },
    { panel: 'panel-left', rot: 'x', length: H, at: 0, axis: 'x' },
    { panel: 'panel-right', rot: 'x', length: H, at: W, axis: 'x' },
  ];
  const connector = layout.components.find((c) => c.role === 'connector' || c.role === 'switch');
  const connectorWall = connector ? nearestWall(connector, W, H) : null;

  const wallParts = [];
  for (const wall of walls) {
    const count = Math.max(2, Math.round(wall.length / 130) + 1);
    const step = (wall.length - 2 * SIDE_SCREW.dx) / (count - 1);
    const screws = [];
    for (let i = 0; i < count; i++) screws.push(round(SIDE_SCREW.dx + i * step, 2));

    const holes = [];
    for (const sx of screws) {
      holes.push({ x: sx, y: SIDE_SCREW.dx, d: SIDE_SCREW.d, depth: null });
      holes.push({ x: sx, y: round(D - SIDE_SCREW.dx, 2), d: SIDE_SCREW.d, depth: null });
    }
    if (connector && connectorWall === wall.panel) {
      // The cut-out is the part's silhouette on that wall: w x h for a front or
      // back wall (x is horizontal there), d x h for a left or right wall.
      const wide = wall.rot === 'y' ? connector.w : connector.d;
      const localX = wall.rot === 'y' ? connector.x + connector.w / 2 : connector.y + connector.d / 2;
      holes.push({
        x: round(Math.min(Math.max(localX, wide / 2 + 4), wall.length - wide / 2 - 4), 2),
        y: round(Math.max(connector.h / 2 + 2, 8), 2),
        d: null,
        rect: { w: round(wide + 1, 2), h: round(connector.h + 1, 2) },
        label: connector.label,
      });
    }

    // Matching holes in bottom and lid: wall plane -> (x,y) plan coordinates.
    for (const sx of screws) {
      const px = wall.rot === 'y' ? sx : (wall.at === 0 ? SIDE_SCREW.dx : W - SIDE_SCREW.dx);
      const py = wall.rot === 'y' ? (wall.at === 0 ? SIDE_SCREW.dx : H - SIDE_SCREW.dx) : sx;
      bottomHoles.push({ x: round(px + t, 2), y: round(py + t, 2), d: SIDE_SCREW.d, depth: null });
      lidHoles.push({ x: round(px + t, 2), y: round(py + t, 2), d: SIDE_SCREW.d, depth: null });
    }

    wallParts.push({
      name: wall.panel, group: 'sheet', w: round(wall.length, 2), h: round(D, 2), t,
      holes, rot: wall.rot,
      printNote: 'Plech ' + t + ' mm. Dá sa vytlačiť aj ako 1:1 šablóna na vŕtanie.',
      place: {
        x: wall.rot === 'y' ? 0 : (wall.at === 0 ? -t : W),
        y: wall.rot === 'y' ? (wall.at === 0 ? -t : H) : 0,
        z: 0,
        rot: wall.rot,
      },
    });
  }

  parts.push({
    name: 'panel-bottom', group: 'sheet', w: round(W + 2 * t, 2), h: round(H + 2 * t, 2), t,
    holes: bottomHoles, rot: 'z',
    printNote: 'Dno ' + t + ' mm, nesie pack aj skrutky stien.',
    place: { x: -t, y: -t, z: -t, rot: 'z' },
  });
  parts.push({
    name: 'panel-lid', group: 'sheet', w: round(W + 2 * t, 2), h: round(H + 2 * t, 2), t,
    holes: lidHoles, rot: 'z',
    printNote: layout.vents && layout.vents.enabled
      ? 'Veko s odvetraním a skrutkami stien.'
      : 'Veko bez odvetrania.',
    place: { x: -t, y: -t, z: D, rot: 'z' },
  });
  for (const p of wallParts) parts.push(p);

  return parts;
}

function nearestWall(c, W, H) {
  const d = [
    { name: 'panel-front', dist: c.y },
    { name: 'panel-back', dist: H - (c.y + c.h) },
    { name: 'panel-left', dist: c.x },
    { name: 'panel-right', dist: W - (c.x + c.w) },
  ];
  d.sort((a, b) => a.dist - b.dist);
  return d[0].name;
}

function buildJob(spec, layout, outDir) {
  const cell = spec._resolvedCell;
  const parts = buildParts(spec, layout);

  const cells = layout.cells.map((c) => ({
    x: c.x, y: c.y, z: c.z,
    d: cell.format === 'cylindrical' ? cell.d : Math.min(cell.w, cell.t),
    h: cell.h,
    axis: layout.orientation.axis,
    group: c.group,
    polarity: c.polarity,
  }));

  return {
    version: VERSION,
    outDir,
    title: spec.title || 'battery-pack',
    envelope: { w: spec.envelope.width, h: spec.envelope.height, d: spec.envelope.depth },
    parts,
    cells,
    render: { enabled: true, width: 1400, height: 1000 },
  };
}

function writeJob(job, outDir) {
  const file = path.join(outDir, 'build-job.json');
  fs.writeFileSync(file, JSON.stringify(job, null, 2), 'utf8');
  return file;
}

function runBlender(options) {
  const { job, outDir, blenderPath, timeoutMs } = options;
  const blender = findBlender(blenderPath);
  if (!blender) {
    return { ok: false, code: 'NO_BLENDER', message: 'Blender sa nenašiel.', jobFile: options.jobFile || null };
  }
  const script = path.join(__dirname, 'blender_build.py');
  // Rendering always happens in its own pass (see runRender): the job written
  // here never asks for it, so a stuck preview cannot hold up the STL export.
  job.render = { enabled: false };
  const jobFile = options.jobFile || writeJob(job, outDir);
  const resultFile = path.join(outDir, 'build-result.json');
  fs.rmSync(resultFile, { force: true }); // a stale result from an earlier run must not be mistaken for this one

  const started = Date.now();
  const run = spawnSync(blender, ['--background', '--factory-startup', '--python', script, '--', jobFile], {
    encoding: 'utf8',
    timeout: timeoutMs || 420000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  const elapsedMs = Date.now() - started;

  let result = null;
  if (fs.existsSync(resultFile)) {
    try { result = JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch (e) { result = null; }
  }
  if (!result) {
    const tail = String(run.stderr || run.stdout || '').split(/\r?\n/).filter(Boolean).slice(-14).join('\n');
    return {
      ok: false,
      code: 'BLENDER_FAILED',
      message: 'Blender dobehol s kódom ' + run.status + ' bez výsledku.',
      detail: tail,
      blender,
      elapsedMs,
      jobFile,
    };
  }
  return { ok: Boolean(result.ok), blender, elapsedMs, jobFile, resultFile, result };
}

/**
 * Render pass: import the finished assembly STL and draw it. Own process, own
 * deadline. A hang here costs the preview and a warning, never the parts - and on a
 * machine whose GL context wedges, that is the difference between a usable build and
 * a build that never returns.
 */
function runRender(options) {
  const { outDir, blenderPath, timeoutMs } = options;
  const blender = findBlender(blenderPath);
  const stl = path.join(outDir, 'stl', 'assembly.stl');
  if (!blender) return { ok: false, code: 'NO_BLENDER' };
  if (!fs.existsSync(stl)) return { ok: false, code: 'NO_ASSEMBLY', message: 'assembly.stl chyba' };

  const script = path.join(__dirname, 'blender_build.py');
  const dir = path.join(outDir, 'render');
  fs.mkdirSync(dir, { recursive: true });
  const jobFile = path.join(dir, 'render-job.json');
  fs.writeFileSync(jobFile, JSON.stringify({
    outDir: dir, renderOnly: true, assemblyStl: stl,
    render: { enabled: true, width: 1400, height: 1000 },
  }, null, 2), 'utf8');
  const resultFile = path.join(dir, 'build-result.json');
  fs.rmSync(resultFile, { force: true }); // a stale result from an earlier run must not be mistaken for this one

  const started = Date.now();
  const run = spawnSync(blender, ['--background', '--factory-startup', '--python', script, '--', jobFile], {
    encoding: 'utf8',
    timeout: timeoutMs || 90000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  const elapsedMs = Date.now() - started;
  let result = null;
  if (fs.existsSync(resultFile)) {
    try { result = JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch (e) { result = null; }
  }
  if (!result) {
    return {
      ok: false,
      code: run.error && run.error.code === 'ETIMEDOUT' ? 'RENDER_TIMEOUT' : 'RENDER_FAILED',
      message: run.error && run.error.code === 'ETIMEDOUT'
        ? 'Render sa nestihol za ' + Math.round((timeoutMs || 90000) / 1000) + ' s a bol ukončený.'
        : 'Render zlyhal (kód ' + run.status + ').',
      elapsedMs,
    };
  }
  if (!result.render) {
    return { ok: false, code: 'RENDER_FAILED', message: 'Render nedal súbor.', elapsedMs, warnings: result.warnings || [] };
  }
  // Keep the preview where the docs promise it: next to stl/, in the project root.
  const target = path.join(outDir, 'preview.png');
  try {
    fs.copyFileSync(result.render, target);
  } catch {
    return { ok: true, render: result.render, elapsedMs, warnings: result.warnings || [] };
  }
  return { ok: true, render: target, elapsedMs, warnings: result.warnings || [] };
}

module.exports = { buildParts, buildJob, writeJob, runBlender, runRender, findBlender, nearestWall };
