#!/usr/bin/env node
/**
 * Behavioural tests for battery-pack-builder.
 *
 * They drive the real worker over stdio, exactly as the host does, and assert on
 * geometry that a user would notice: every cell placed, every series group
 * present, the block inside the box, a well-formed draw.io file, and a build that
 * is refused until the same design was approved.
 *
 *   node tests/smoke.mjs            # full suite (no Blender run)
 *   BP_BUILD=1 node tests/smoke.mjs # also runs Blender if it is installed
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const pluginRoot = path.resolve(here, '..');
const engine = path.join(pluginRoot, 'node', 'engine');

let passed = 0;
const failures = [];

function ok(condition, label, detail) {
  if (condition) {
    passed++;
    console.log('  ok   ' + label);
  } else {
    failures.push(label + (detail ? ' — ' + detail : ''));
    console.log('  FAIL ' + label + (detail ? ' — ' + detail : ''));
  }
}

function eq(actual, expected, label) {
  ok(actual === expected, label, 'got ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected));
}

/* ------------------------------------------------------------------ */
/* worker plumbing                                                     */
/* ------------------------------------------------------------------ */

const projectDir = path.join(os.tmpdir(), 'bp-smoke-' + process.pid);
fs.rmSync(projectDir, { recursive: true, force: true });

const child = spawn(process.execPath, [path.join('node', 'worker.cjs')], {
  cwd: pluginRoot,
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buffer = '';
const pending = new Map();
let nextId = 1;

child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      failures.push('worker wrote a non-JSON line: ' + line.slice(0, 120));
      continue;
    }
    const entry = pending.get(message.id);
    if (!entry) continue;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  }
});

const stderr = [];
child.stderr.on('data', (chunk) => stderr.push(chunk.toString('utf8')));

function call(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error('timeout waiting for ' + method));
      }
    }, 120000);
  });
}

const config = { projectDir, blenderPath: '' };

/* ------------------------------------------------------------------ */
/* a very small XML well-formedness check                              */
/* ------------------------------------------------------------------ */

function xmlIsWellFormed(text) {
  const stack = [];
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    const gt = text.indexOf('>', lt);
    if (gt < 0) return { ok: false, reason: 'unterminated tag' };
    const raw = text.slice(lt + 1, gt);
    i = gt + 1;
    if (raw.startsWith('?') || raw.startsWith('!')) continue;
    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim();
      const open = stack.pop();
      if (open !== name) return { ok: false, reason: 'closed ' + name + ' while ' + open + ' was open' };
      continue;
    }
    if (raw.endsWith('/')) continue;
    const name = raw.split(/\s+/)[0];
    stack.push(name);
  }
  if (stack.length) return { ok: false, reason: 'unclosed ' + stack.join(',') };
  return { ok: true };
}

/* ------------------------------------------------------------------ */

const ebike = JSON.parse(fs.readFileSync(path.join(pluginRoot, '..', 'examples', 'ebike-13s4p-21700.json'), 'utf8'));

async function run() {
  console.log('worker');
  const ping = await call('ping', {});
  ok(ping.ok === true, 'worker answers ping');

  const doctor = await call('doctor', { config });
  ok(doctor.ok === true, 'doctor reports');
  eq(doctor.projectRoot, projectDir, 'doctor reports the configured project root');

  const catalogue = await call('cells', {});
  ok(catalogue.cylindrical.some((c) => c.preset === '21700'), 'catalogue has 21700');
  ok(catalogue.materials.length >= 8, 'catalogue has materials');

  console.log('questions');
  const empty = await call('questions', { spec: {}, config });
  ok(empty.open.length > 5, 'an empty spec produces questions', String(empty.open.length));
  ok(empty.open.some((q) => q.field === 'envelope.width' && q.critical), 'width is a blocking question');
  ok(empty.defaults.length > 0, 'defaults are offered instead of asked');
  ok(empty.open.some((q) => q.field === 'components'), 'the component list is asked for');
  ok(empty.open.some((q) => q.field === 'cells.orientation'), 'upright vs lying is asked for');
  ok(empty.open.concat(empty.defaults).some((q) => (q.field || q.path) === 'cells.packing'),
    'grid vs offset rows is offered');

  console.log('project + spec');
  const created = await call('project/create', { title: 'Smoke 13S4P', spec: ebike.spec, config });
  ok(created.ok === true, 'project created');
  const project = created.dir;
  ok(fs.existsSync(path.join(project, 'spec.json')), 'spec.json written');

  const solved = await call('solve', { project, config });
  ok(solved.ok === true, 'solve succeeds', solved.message || '');
  eq(solved.verdict, 'ready', 'solve verdict is ready');
  eq(solved.summary.cells, 52, 'all 52 cells placed');
  eq(solved.errors.length, 0, 'no blocking errors');

  const design = JSON.parse(fs.readFileSync(path.join(project, 'design.json'), 'utf8'));
  eq(design.layout.cells.length, 52, 'design.json holds 52 cells');
  eq(design.wiring.groups.length, 13, '13 series groups');
  eq(design.wiring.groups.reduce((a, g) => a + g.cells.length, 0), 52, 'every cell belongs to a group');
  const inGroup = new Set();
  for (const g of design.wiring.groups) for (const i of g.cells) inGroup.add(i);
  eq(inGroup.size, 52, 'no cell is in two groups');

  const W = design.spec.envelope.width;
  const H = design.spec.envelope.height;
  const outside = design.layout.cells.filter((c) => c.x < 0 || c.y < 0 || c.x > W || c.y > H);
  eq(outside.length, 0, 'no cell outside the envelope');

  ok(design.wiring.alternatives.length >= 4, 'several series orders were compared');
  ok(design.wiring.alternatives[0].totalMm <= design.wiring.alternatives[design.wiring.alternatives.length - 1].totalMm,
    'alternatives are sorted, best first');
  ok(design.checks.checks.some((c) => c.code === 'BLOCK_FITS'), 'fit was checked');

  const pb = design.layout.planBlock;
  const sideParts = design.layout.components.filter((c) => c.face === 'side');
  const clashing = sideParts.filter((c) => !(c.x + c.w <= pb.x || c.x >= pb.x + pb.w || c.y + c.d <= pb.y || c.y >= pb.y + pb.h));
  eq(clashing.length, 0, 'parts placed beside the cells stay clear of them');
  const outsideParts = sideParts.filter((c) => c.x < 0 || c.y < 0 || c.x + c.w > W || c.y + c.d > H);
  eq(outsideParts.length, 0, 'no component sticks out of the envelope');

  const pol = design.wiring.pattern;
  ok(pol === 'alternate' || pol === 'same', 'polarity pattern decided', pol);
  if (pol === 'alternate') {
    const first = design.wiring.groups[0].polarity;
    const second = design.wiring.groups[1].polarity;
    ok(first !== second, 'polarity alternates between neighbouring groups');
  }

  console.log('drawio');
  const drawioFile = path.join(project, 'layout.drawio');
  ok(fs.existsSync(drawioFile), 'layout.drawio written');
  const xml = fs.readFileSync(drawioFile, 'utf8');
  const wellFormed = xmlIsWellFormed(xml);
  ok(wellFormed.ok, 'drawio is well-formed XML', wellFormed.reason || '');
  ok(xml.startsWith('<?xml'), 'drawio starts with an XML declaration');
  eq((xml.match(/<diagram /g) || []).length, 3, 'three pages');
  ok(xml.includes('name="Layout"') && xml.includes('name="Zapojenie"'), 'pages are named');
  ok((xml.match(/vertex="1"/g) || []).length > 60, 'layout page has geometry');
  ok(!/&(?!(amp|lt|gt|quot|apos);)/.test(xml), 'no unescaped ampersand');

  const paste = fs.readFileSync(path.join(project, 'layout-paste.xml'), 'utf8');
  ok(paste.startsWith('<mxGraphModel'), 'paste file is a bare mxGraphModel');
  ok(xmlIsWellFormed(paste).ok, 'paste file is well-formed');

  const report = fs.readFileSync(path.join(project, 'report.md'), 'utf8');
  ok(report.includes('13S4P'), 'report names the configuration');
  ok(report.includes('```'), 'report embeds the ASCII plan');

  console.log('cell matching');
  // A realistic table: 52 cells, 2.8-3.12 Ah, 19-29 mOhm, as a charger would export.
  let rnd = 99;
  const nextRnd = () => { rnd = (rnd * 1103515245 + 12345) % 2147483648; return rnd / 2147483648; };
  const table = [];
  for (let i = 0; i < 52; i++) {
    table.push('C' + (i + 1) + ' ' + Math.round(2800 + nextRnd() * 320) + ' ' + (Math.round((19 + nextRnd() * 10) * 10) / 10).toFixed(1));
  }
  const matched = await call('match', { project, config, cells: table.join('\n'), save: false });
  ok(matched.ok === true && matched.assigned === true, 'matching assigns', matched.message || '');
  eq(matched.result.groups.length, 13, 'thirteen matched groups');
  ok(matched.result.improvement.capacityWorstAfterPct < matched.result.improvement.capacityWorstBeforePct,
    'matching improves the capacity spread');
  ok(matched.saved === undefined, 'nothing is written without save=true');

  const savedMatch = await call('match', { project, config, cells: table.join('\n'), save: true });
  ok(Boolean(savedMatch.saved) && fs.existsSync(savedMatch.saved), 'save=true writes matching.json');

  const afterMatch = await call('solve', { project, config });
  ok(afterMatch.ok === true, 'solve still works with matching saved');
  const designMatch = JSON.parse(fs.readFileSync(path.join(project, 'design.json'), 'utf8'));
  ok(designMatch.matching && designMatch.matching.groups.length === 13, 'design carries the matched groups');
  ok(designMatch.bom.electrical.measured && designMatch.bom.electrical.measured.capacityAh > 10,
    'the pack is described by the measured cells',
    JSON.stringify(designMatch.bom.electrical.measured || null));
  const reportMatch = fs.readFileSync(path.join(project, 'report.md'), 'utf8');
  ok(reportMatch.includes('Meranie a párovanie'), 'the report has a matching section');

  console.log('approval gate');
  const early = await call('build', { project, config, render: false });
  ok(early.ok === false && early.code === 'APPROVAL_REQUIRED', 'build is refused before approval');

  const badHash = await call('review', { project, config, decision: 'approve', designHash: 'deadbeefdeadbeef' });
  ok(badHash.ok === false && badHash.code === 'HASH_MISMATCH', 'a wrong design hash is refused');

  const approved = await call('review', { project, config, decision: 'approve', designHash: solved.designHash });
  ok(approved.ok === true && approved.state === 'approved', 'correct hash approves');

  const patched = await call('spec/patch', { project, config, patch: { cells: { series: 14 } } });
  ok(patched.ok === true, 'spec patch accepted');
  const stale = await call('build', { project, config, render: false });
  ok(stale.ok === false && (stale.code === 'APPROVAL_REQUIRED' || stale.code === 'DESIGN_CHANGED'),
    'changing the spec invalidates the approval', stale.code);

  console.log('rejection path');
  const solvedAgain = await call('solve', { project, config });
  ok(solvedAgain.ok === true, 're-solve after the patch');
  const rejected = await call('review', { project, config, decision: 'reject', note: 'too tight' });
  ok(rejected.ok === true && rejected.state === 'rejected', 'rejection is recorded');
  const afterReject = await call('build', { project, config, render: false });
  ok(afterReject.ok === false && afterReject.code === 'APPROVAL_REQUIRED', 'a rejected design cannot build');

  console.log('no-fit reporting');
  const tiny = await call('project/create', {
    title: 'Tiny', config,
    spec: Object.assign({}, ebike.spec, {
      envelope: Object.assign({}, ebike.spec.envelope, { width: 60, height: 40, depth: 95 }),
    }),
  });
  const tinySolve = await call('solve', { project: tiny.dir, config });
  ok(tinySolve.ok === false && tinySolve.code === 'NO_FIT', 'an impossible box is reported, not guessed', tinySolve.code);
  ok(typeof tinySolve.message === 'string' && tinySolve.message.length > 10, 'the refusal explains why');

  console.log('prismatic');
  const lfpSpec = JSON.parse(fs.readFileSync(path.join(pluginRoot, '..', 'examples', 'lfp-8s-280.json'), 'utf8')).spec;
  const lfp = await call('project/create', { title: 'LFP 8S', spec: lfpSpec, config });
  const lfpSolve = await call('solve', { project: lfp.dir, config });
  ok(lfpSolve.ok === true, 'prismatic pack solves', lfpSolve.message || '');
  const lfpDesign = JSON.parse(fs.readFileSync(path.join(lfp.dir, 'design.json'), 'utf8'));
  eq(lfpDesign.layout.cells.length, 8, 'eight prismatic cells placed');
  ok(lfpDesign.layout.plan.stackLen > 0, 'compression stack length computed');
  ok(lfpDesign.bom.electrical.energyWh > 7000, 'energy computed');

  console.log('engine units');
  const { capacity } = require(path.join(engine, 'packing.cjs'));
  const cap = capacity(300, 130, 21.4, 1.1);
  ok(cap.stagger > cap.rect, 'offset rows fit more cells than a grid',
    'grid ' + cap.rect + ' vs offset ' + cap.stagger);
  const gain = (cap.stagger - cap.rect) / cap.rect;
  ok(gain > 0.05, 'the offset gain is material', Math.round(gain * 100) + '%');

  console.log('render guards');
  const cadMod = require(path.join(engine, 'cad.cjs'));
  const noAsm = cadMod.runRender({ outDir: path.join(projectDir, 'nothing-here') });
  ok(noAsm.ok === false && (noAsm.code === 'NO_ASSEMBLY' || noAsm.code === 'NO_BLENDER'),
    'rendering without an assembly refuses instead of hanging', noAsm.code);
  ok(cadMod.findBlender('C:/definitely/not/blender.exe') !== 'C:/definitely/not/blender.exe',
    'a bogus Blender path falls through to the installed one');
  ok(typeof cadMod.buildJob === 'function' && typeof cadMod.runRender === 'function',
    'the render pass is a separate entry point from the parts pass');

  const { specHash, validate } = require(path.join(engine, 'spec.cjs'));
  const under = validate(Object.assign({}, ebike.spec, { envelope: { width: null, height: null, depth: null } }));
  ok(under.blockers.some((b) => b.code === 'MISSING_ENVELOPE'), 'missing envelope is a blocker');
  const h1 = specHash(ebike.spec);
  const h2 = specHash(Object.assign({}, ebike.spec, { cells: Object.assign({}, ebike.spec.cells, { gapMm: 2 }) }));
  ok(h1 !== h2, 'hash changes with the spec');

  console.log('patch hardening');
  const specMod = require(path.join(engine, 'spec.cjs'));
  // A patch is JSON from the agent; "__proto__" must never reach the prototype.
  const poisoned = JSON.parse('{"__proto__":{"polluted":"yes"},"cells":{"gapMm":2}}');
  const merged = specMod.merge({ cells: { gapMm: 1 } }, poisoned);
  ok({}.polluted === undefined, 'a __proto__ key in a patch does not pollute Object.prototype');
  ok(merged.cells.gapMm === 2, 'a normal key in the same patch still applies');
  let pathRejected = false;
  try { specMod.setPath({}, '__proto__.polluted', 'yes'); } catch { pathRejected = true; }
  ok(pathRejected && {}.polluted === undefined, 'setPath refuses a __proto__ path');

  if (process.env.BP_BUILD === '1') {
    console.log('blender build (prismatic)');
    const rebuilt = await call('review', { project: lfp.dir, config, decision: 'approve', designHash: lfpSolve.designHash });
    ok(rebuilt.ok === true, 'prismatic design can be approved', rebuilt.message);
    if (rebuilt.ok) {
      // A container has no reliable GL context, so CI skips the preview and asserts
      // that it was skipped instead of pretending it rendered.
      const wantRender = !process.env.BP_NO_RENDER;
      const built = await call('build', { project: lfp.dir, config, render: wantRender });
      if (built.ok) {
        ok(built.parts.length > 0, 'parts were exported', String(built.parts.length));
        ok(built.parts.every((p) => p.watertight), 'every part is watertight',
          built.parts.filter((p) => !p.watertight).map((p) => p.name).join(', '));
        if (wantRender) {
          ok(Boolean(built.render) && fs.existsSync(built.render), 'preview render exists');
        } else {
          ok(built.render === null, 'render skipped on request');
        }
        ok(fs.existsSync(path.join(lfp.dir, 'stl', 'assembly.stl')), 'assembly STL exists');
      } else if (built.code === 'NO_BLENDER') {
        ok(true, 'no Blender here, the manual command is returned instead', built.command ? 'with command' : 'no command');
      } else {
        ok(false, 'build failed', built.message);
      }
    }
  }
}

run()
  .catch((error) => {
    failures.push('threw: ' + (error && error.message ? error.message : error));
    console.log('  FAIL threw: ' + (error && error.stack ? error.stack.split('\n')[0] : error));
  })
  .finally(() => {
    child.stdin.end();
    child.kill();
    if (stderr.length) {
      const interesting = stderr.join('').split('\n').filter((l) => /chyba|uncaught|unhandled/.test(l));
      if (interesting.length) console.log('\nworker stderr:\n' + interesting.slice(0, 6).join('\n'));
    }
    fs.rmSync(projectDir, { recursive: true, force: true });
    console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
    if (failures.length) {
      for (const f of failures) console.log(' - ' + f);
      process.exitCode = 1;
    }
  });
