'use strict';
/**
 * Project lifecycle: one folder per pack, a spec that survives between calls, and
 * a gate that only lets CAD run after the *same* design the user approved.
 *
 * Files written per project:
 *   spec.json        the input, safe to edit by hand
 *   design.json      the solved model (layout, wiring, checks, BOM)
 *   report.md        the human report
 *   layout.drawio    three-page draw.io file
 *   layout-paste.xml bare <mxGraphModel> for Extras > Edit Diagram
 *   stl/*.stl        after an approved build
 *   preview.png      after an approved build
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { normalize, validate, specHash, merge, MATERIALS, BOLT_DATA } = require('./spec.cjs');
const { buildLayout } = require('./layout.cjs');
const { solveWiring } = require('./wiring.cjs');
const { runChecks } = require('./checks.cjs');
const { buildBom } = require('./bom.cjs');
const { buildDrawio } = require('./drawio.cjs');
const { markdown, asciiMap } = require('./report.cjs');
const cad = require('./cad.cjs');
const matching = require('./matching.cjs');

function defaultRoot() {
  return path.join(os.homedir(), 'Documents', 'CindyBattery');
}

function resolveRoot(config) {
  const root = (config && config.projectDir) || defaultRoot();
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function slug(text) {
  const s = String(text || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return s || 'pack-' + new Date().toISOString().slice(0, 10);
}

function uniqueDir(root, base) {
  let name = base;
  let i = 2;
  while (fs.existsSync(path.join(root, name))) {
    name = base + '-' + i;
    i++;
  }
  return path.join(root, name);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

/* ------------------------------------------------------------------ */

function createProject(config, input) {
  const root = resolveRoot(config);
  const title = (input && input.title) || 'Battery pack';
  const dir = uniqueDir(root, slug(input && input.name ? input.name : title));
  fs.mkdirSync(dir, { recursive: true });
  const spec = normalize(merge({ title }, (input && input.spec) || {}));
  spec.project = path.basename(dir);
  writeJson(path.join(dir, 'spec.json'), stripInternal(spec));
  return { ok: true, dir, spec: publicSpec(spec) };
}

function projectPath(config, name) {
  const root = resolveRoot(config);
  if (!name) throw new Error('PROJECT_REQUIRED');
  const candidate = path.join(root, slug(name));
  if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
  // Accept a direct path too, so a user can point at any folder they own.
  if (fs.existsSync(name) && fs.statSync(name).isDirectory()) return name;
  const exact = path.join(root, String(name));
  if (fs.existsSync(exact) && fs.statSync(exact).isDirectory()) return exact;
  throw new Error('PROJECT_NOT_FOUND: ' + name + ' (hľadané v ' + root + ')');
}

function listProjects(config) {
  const root = resolveRoot(config);
  let entries = [];
  try { entries = fs.readdirSync(root); } catch { return { ok: true, root, projects: [] }; }
  const projects = [];
  for (const e of entries) {
    const specFile = path.join(root, e, 'spec.json');
    if (!fs.existsSync(specFile)) continue;
    const spec = readJson(specFile);
    if (!spec) continue;
    const wf = spec.workflow || {};
    const design = readJson(path.join(root, e, 'design.json'));
    projects.push({
      name: e,
      dir: path.join(root, e),
      title: spec.title || e,
      config: spec.cells ? (spec.cells.series || '?') + 'S' + (spec.cells.parallel || '?') + 'P' : '?',
      state: wf.state || 'draft',
      updated: design && design.solvedAt ? design.solvedAt : null,
      hasStl: fs.existsSync(path.join(root, e, 'stl')),
    });
  }
  projects.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
  return { ok: true, root, projects };
}

function stripInternal(spec) {
  const out = JSON.parse(JSON.stringify(spec));
  delete out._resolvedCell;
  delete out._cellCount;
  return out;
}

function publicSpec(spec) {
  const s = stripInternal(spec);
  const { openQuestions } = require('./spec.cjs');
  const q = openQuestions(s);
  return {
    spec: s,
    cell: spec._resolvedCell,
    cellCount: spec._cellCount,
    openQuestions: q.open.length,
    criticalOpen: q.open.filter((x) => x.critical).length,
  };
}

/* ------------------------------------------------------------------ */

function patchSpec(config, name, patch) {
  const dir = projectPath(config, name);
  const file = path.join(dir, 'spec.json');
  const current = readJson(file) || {};
  const next = normalize(merge(current, patch || {}));
  next.project = path.basename(dir);
  const v = validate(next);
  if (v.blockers.length === 0 || (patch && patch.force)) {
    // A change invalidates an earlier approval: state goes back to solved/draft.
    // Any change makes the stored design stale, so the project drops back to
    // draft and has to be solved and approved again.
    next.workflow = Object.assign({}, next.workflow, {
      state: 'draft', designHash: null, approvedAt: null,
    });
  }
  writeJson(file, stripInternal(next));
  return Object.assign({ ok: true, dir }, publicSpec(next), { blockers: v.blockers, warnings: v.warnings });
}

/* ------------------------------------------------------------------ */

/**
 * Solve and persist. Never writes STL: that needs an explicit approval first.
 */
function solve(config, name, options) {
  const dir = projectPath(config, name);
  const raw = readJson(path.join(dir, 'spec.json'));
  if (!raw) return { ok: false, code: 'NO_SPEC', message: 'V projekte chýba spec.json.' };

  const spec = normalize(raw);
  const v = validate(spec);
  if (v.blockers.length) {
    return {
      ok: false, code: 'INCOMPLETE', dir,
      blockers: v.blockers,
      message: 'Chýbajú údaje: ' + v.blockers.map((b) => b.message).join(' '),
    };
  }

  const layout = buildLayout(spec);
  if (!layout.ok) {
    return { ok: false, code: 'NO_FIT', dir, message: layout.error.message, detail: layout.error };
  }
  const wiring = solveWiring(spec, layout);
  const measured = readMatching(dir);
  const checks = runChecks(spec, layout, wiring, measured);
  const bom = buildBom(spec, layout, wiring);
  if (measured && measured.groups && measured.groups.length === wiring.groups.length) {
    // A matched set is the truth about this pack: the catalogue capacity is what a
    // new cell would give, the matched minimum is what these cells give.
    const minGroup = measured.pack && measured.pack.capacityLimitedAh;
    if (minGroup) {
      bom.electrical.measured = {
        capacityAh: minGroup,
        energyWh: round1(spec.cells.series * (Number(spec.cells.nominalVoltage) || 3.6) * minGroup),
        imbalancePct: measured.pack.wastedPct,
        irMilliOhm: measured.pack.stringIrMilliOhm,
        cells: measured.cells ? measured.cells.length : null,
        savedAt: measured.savedAt,
      };
      bom.electrical.energyWh = round0(bom.electrical.measured.energyWh);
      bom.electrical.packCapacityAh = minGroup;
    }
  }
  const drawio = buildDrawio(spec, layout, wiring);
  const hash = specHash(spec);
  const solvedAt = new Date().toISOString();

  const design = {
    version: 1,
    solvedAt,
    designHash: hash,
    spec: stripInternal(spec),
    cell: spec._resolvedCell,
    layout: {
      orientation: layout.orientation,
      plan: layout.plan,
      usable: layout.usable,
      block: layout.block,
      planBlock: layout.planBlock,
      cells: layout.cells,
      components: layout.components,
      holder: layout.holder,
      fasteners: layout.fasteners,
      vents: layout.vents,
      freeArea: layout.freeArea,
      capacity: layout.capacity,
    },
    wiring,
    checks,
    bom,
    matching: measured || null,
    warnings: v.warnings,
  };

  writeJson(path.join(dir, 'design.json'), design);
  fs.writeFileSync(path.join(dir, 'report.md'), markdown(spec, layout, wiring, checks, bom, measured), 'utf8');
  fs.writeFileSync(path.join(dir, 'layout.drawio'), drawio.file, 'utf8');
  fs.writeFileSync(path.join(dir, 'layout-paste.xml'), drawio.layoutModel, 'utf8');

  const specOut = stripInternal(spec);
  specOut.workflow = Object.assign({}, specOut.workflow, {
    state: checks.canApprove ? 'solved' : 'needs-fix',
    designHash: hash,
    approvedAt: null,
  });
  writeJson(path.join(dir, 'spec.json'), specOut);

  return {
    ok: true,
    dir,
    designHash: hash,
    solvedAt,
    verdict: checks.canApprove ? 'ready' : 'blocked',
    summary: {
      configuration: spec.cells.series + 'S' + spec.cells.parallel + 'P · ' + spec._resolvedCell.label,
      cells: spec._cellCount,
      pack: bom.electrical.packVoltage + ' V · ' + bom.electrical.packCapacityAh + ' Ah · ' + bom.electrical.energyWh + ' Wh',
      arrangement: layout.orientation.label + ', ' + layout.plan.mode + ', ' + layout.plan.rows + '×' + layout.plan.cols +
        (layout.plan.layers > 1 ? ' × ' + layout.plan.layers + ' vrstiev' : ''),
      blockMm: [round1(layout.planBlock.w), round1(layout.planBlock.h)],
      fillPct: layout.plan.fillPct,
      massKg: bom.totals.massKg,
      ordering: wiring.ordering,
      busbarMm: wiring.busbar.totalLengthMm,
      balanceMm: wiring.cables.balanceMm,
    },
    errors: checks.errors,
    warnings: checks.warnings.concat(v.warnings.map((w) => ({ code: w.code, message: w.message }))),
    checksOk: checks.checks.filter((c) => c.severity === 'ok').map((c) => c.message),
    ascii: asciiMap(spec, layout, wiring),
    files: {
      spec: path.join(dir, 'spec.json'),
      design: path.join(dir, 'design.json'),
      report: path.join(dir, 'report.md'),
      drawio: path.join(dir, 'layout.drawio'),
      paste: path.join(dir, 'layout-paste.xml'),
    },
    next: checks.canApprove
      ? 'Ukáž používateľovi layout a report. Po schválení zavolaj battery_review s decision="approve" a týmto designHash, potom battery_build.'
      : 'Oprav chyby v spec (battery_spec op="patch") a spusti battery_solve znova.',
  };
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

function round0(v) {
  return Math.round(v);
}

/* ------------------------------------------------------------------ */
/* cell matching                                                       */
/* ------------------------------------------------------------------ */

/**
 * Parse a pasted measurement table, describe it, and - when the project's S x P
 * matches the cell count - distribute the cells into groups.
 *
 * The result can be saved to the project, where solve() picks it up and reports the
 * pack the cells will actually give rather than the catalogue figure.
 */
function matchCells(config, name, payload) {
  const parsed = matching.parseCells((payload && payload.cells) || '');
  if (!parsed.cells.length) {
    return { ok: false, code: 'NO_CELLS', message: parsed.note, problems: parsed.problems };
  }
  const analysis = matching.analyse(parsed.cells);

  let series = payload && payload.series;
  let parallel = payload && payload.parallel;
  let projectDir = null;
  let specCapacityAh = null;
  if (name) {
    projectDir = projectPath(config, name);
    const raw = readJson(path.join(projectDir, 'spec.json'));
    if (raw) {
      if (!series) series = raw.cells && raw.cells.series;
      if (!parallel) parallel = raw.cells && raw.cells.parallel;
      specCapacityAh = raw.cells && raw.cells.capacityAh;
    }
  }

  const usable = payload && Array.isArray(payload.rejectIds)
    ? parsed.cells.filter((c) => !payload.rejectIds.includes(c.id))
    : parsed.cells;

  const fits = matching.suggestCounts(usable.length);
  const canAssign = series && parallel && Number(series) * Number(parallel) === usable.length;

  const out = {
    ok: true,
    parsed: {
      count: parsed.cells.length,
      note: parsed.note,
      convertedFromOhm: parsed.convertedFromOhm,
      problems: parsed.problems,
    },
    analysis,
    fits,
    assigned: false,
  };

  if (!canAssign) {
    out.reason = series && parallel
      ? 'S×P = ' + series + '×' + parallel + ' nezodpovedá počtu ' + usable.length + ' článkov.'
      : 'Chýba S alebo P.';
    return out;
  }

  const result = matching.assign(usable, series, parallel, {
    weights: payload && payload.weights,
    maxRounds: payload && payload.maxRounds,
  });
  if (!result.ok) {
    Object.assign(out, { ok: false, code: result.code, message: result.message });
    return out;
  }
  out.assigned = true;
  out.result = result;

  if (payload && payload.save && projectDir) {
    const file = path.join(projectDir, 'matching.json');
    writeJson(file, {
      savedAt: new Date().toISOString(),
      series: result.series,
      parallel: result.parallel,
      analysis,
      groups: result.groups,
      pack: result.pack,
      improvement: result.improvement,
      weights: result.weights,
      cells: usable,
      rejected: (payload.rejectIds || []).slice(),
    });
    out.saved = file;
    out.next = 'Spusti battery_solve - report bude počítať s nameranými hodnotami.';
  } else {
    out.next = 'Ak to sedí, zavolaj znova s save=true.';
  }
  return out;
}

function readMatching(dir) {
  return readJson(path.join(dir, 'matching.json'));
}

/* ------------------------------------------------------------------ */

function review(config, name, payload) {
  const dir = projectPath(config, name);
  const specFile = path.join(dir, 'spec.json');
  const raw = readJson(specFile);
  if (!raw) return { ok: false, code: 'NO_SPEC', message: 'V projekte chýba spec.json.' };
  const spec = normalize(raw);
  const current = specHash(spec);
  const decision = (payload && payload.decision) || '';
  const given = (payload && payload.designHash) || '';

  if (decision === 'reject') {
    spec.workflow = Object.assign({}, spec.workflow, {
      state: 'rejected', rejectedAt: new Date().toISOString(), approvalNote: (payload && payload.note) || '',
      designHash: current,
    });
    writeJson(specFile, stripInternal(spec));
    return { ok: true, state: 'rejected', designHash: current, message: 'Dizajn zamietnutý. Uprav spec a spusti battery_solve znova.' };
  }
  if (decision !== 'approve') {
    return { ok: false, code: 'BAD_DECISION', message: 'decision musí byť "approve" alebo "reject".' };
  }
  if (!given) {
    return {
      ok: false, code: 'HASH_REQUIRED',
      message: 'Na schválenie treba designHash z posledného battery_solve. Bež bez neho sa dizajn schváliť nedá.',
    };
  }
  if (given !== current) {
    return {
      ok: false, code: 'HASH_MISMATCH',
      message: 'designHash ' + given + ' nezodpovedá aktuálnemu spec (' + current + '). Po zmene spec treba znova battery_solve a nové schválenie.',
    };
  }
  const design = readJson(path.join(dir, 'design.json'));
  if (!design) {
    return { ok: false, code: 'NOT_SOLVED', message: 'Projekt ešte nebol vypočítaný - najprv battery_solve.' };
  }
  if (design.checks && design.checks.errors && design.checks.errors.length) {
    return {
      ok: false, code: 'HAS_ERRORS',
      message: 'Dizajn má ' + design.checks.errors.length + ' chybu/y, schváliť sa nedá. Oprav ich a spusti solve znova.',
      errors: design.checks.errors,
    };
  }
  spec.workflow = Object.assign({}, spec.workflow, {
    state: 'approved', approvedAt: new Date().toISOString(), approvalNote: (payload && payload.note) || '', designHash: current,
  });
  writeJson(specFile, stripInternal(spec));
  return {
    ok: true, state: 'approved', designHash: current, dir,
    message: 'Dizajn schválený. battery_build môže vytvoriť STL.',
  };
}

/* ------------------------------------------------------------------ */

function build(config, name, options) {
  const dir = projectPath(config, name);
  const raw = readJson(path.join(dir, 'spec.json'));
  if (!raw) return { ok: false, code: 'NO_SPEC', message: 'V projekte chýba spec.json.' };
  const spec = normalize(raw);
  const current = specHash(spec);
  const wf = spec.workflow || {};

  if (wf.state !== 'approved' && wf.state !== 'built') {
    return {
      ok: false, code: 'APPROVAL_REQUIRED',
      message: 'CAD sa spúšťa až po schválení. Dizajn ukáž používateľovi a zavolaj battery_review s decision="approve".',
      state: wf.state || 'draft',
    };
  }
  if (wf.designHash && wf.designHash !== current) {
    return {
      ok: false, code: 'DESIGN_CHANGED',
      message: 'Spec sa po schválení zmenil. Spusti battery_solve znova a nechaj si nový dizajn schváliť.',
    };
  }

  const design = readJson(path.join(dir, 'design.json'));
  if (!design) return { ok: false, code: 'NOT_SOLVED', message: 'Chýba design.json - najprv battery_solve.' };

  const layout = design.layout;
  const job = cad.buildJob(spec, layout, dir);
  const jobFile = cad.writeJob(job, dir);

  const wantRender = !options || options.render !== false;
  const run = cad.runBlender({
    job, outDir: dir, blenderPath: (config && config.blenderPath) || null, jobFile,
    timeoutMs: (options && options.timeoutMs) || 420000,
  });

  if (!run.ok && run.code === 'NO_BLENDER') {
    return {
      ok: false, code: 'NO_BLENDER',
      message: 'Blender sa nenašiel. Job je pripravený, dá sa spustiť ručne.',
      jobFile,
      command: 'blender --background --factory-startup --python "' + path.join(__dirname, 'blender_build.py') + '" -- "' + jobFile + '"',
      parts: job.parts.length,
      dir,
    };
  }
  if (!run.ok) {
    return {
      ok: false, code: run.code || 'BUILD_FAILED',
      message: run.message || 'Blender zlyhal.',
      detail: run.detail || null,
      jobFile, dir,
      warnings: (run.result && run.result.warnings) || [],
    };
  }

  const result = run.result || {};
  const warnings = (result.warnings || []).slice();

  // Preview is best effort and separately timed: it must not be able to fail a build.
  let render = null;
  if (wantRender) {
    const shot = cad.runRender({
      outDir: dir, blenderPath: (config && config.blenderPath) || null,
      timeoutMs: (options && options.renderTimeoutMs) || 90000,
    });
    if (shot.ok) render = shot.render;
    else warnings.push('Náhľad sa nepodaril (' + (shot.code || 'RENDER_FAILED') + '): ' + (shot.message || '') +
      ' STL diely sú hotové.');
  }

  spec.workflow = Object.assign({}, spec.workflow, { state: 'built', builtAt: new Date().toISOString() });
  writeJson(path.join(dir, 'spec.json'), stripInternal(spec));

  return {
    ok: true,
    dir,
    blender: run.blender,
    elapsedSec: result.elapsedSec,
    parts: (result.parts || []).map((p) => ({
      name: p.name, file: p.file, bytes: p.bytes, holes: p.holes,
      volumeCm3: p.volumeMm3 ? Math.round(p.volumeMm3 / 100) / 10 : null,
      watertight: p.nonManifoldEdges === 0,
    })),
    assembly: result.assembly || null,
    render,
    stlDir: path.join(dir, 'stl'),
    warnings,
    message: 'Hotovo: ' + ((result.parts || []).length) + ' dielov v ' + path.join(dir, 'stl'),
  };
}

/* ------------------------------------------------------------------ */

function status(config, name) {
  const dir = projectPath(config, name);
  const raw = readJson(path.join(dir, 'spec.json')) || {};
  const design = readJson(path.join(dir, 'design.json'));
  const v = validate(normalize(raw));
  const files = {
    spec: fs.existsSync(path.join(dir, 'spec.json')),
    design: fs.existsSync(path.join(dir, 'design.json')),
    report: fs.existsSync(path.join(dir, 'report.md')),
    drawio: fs.existsSync(path.join(dir, 'layout.drawio')),
    stl: fs.existsSync(path.join(dir, 'stl')),
    preview: fs.existsSync(path.join(dir, 'preview.png')),
  };
  return {
    ok: true, dir, files,
    state: (raw.workflow && raw.workflow.state) || 'draft',
    title: raw.title || path.basename(dir),
    blockers: v.blockers,
    designHash: (raw.workflow && raw.workflow.designHash) || null,
    verdict: design && design.checks ? (design.checks.canApprove ? 'ready' : 'blocked') : null,
    lastSolved: design ? design.solvedAt : null,
  };
}

function blenderInfo(config) {
  const found = cad.findBlender((config && config.blenderPath) || null);
  return { ok: Boolean(found), blender: found, checked: new Date().toISOString() };
}

module.exports = {
  defaultRoot, resolveRoot, createProject, listProjects, patchSpec, solve, review, build, status, blenderInfo,
  matchCells, readMatching,
  projectPath, readJson, writeJson, MATERIALS, BOLT_DATA,
};
