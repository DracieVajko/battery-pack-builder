'use strict';
/**
 * Node worker for battery-pack-builder.
 *
 * Protocol: one JSON-RPC 2.0 object per line on stdout, logs on stderr only.
 * The browser sandbox (main.js) owns the tools; this process owns files, geometry
 * and Blender. Everything it writes lives under the project folder the user
 * configured - it never touches anything else.
 */

const readline = require('node:readline');
const path = require('node:path');
const fs = require('node:fs');

const P = require('./engine/project.cjs');
const spec_ = require('./engine/spec.cjs');
const cells_ = require('./engine/cells.cjs');
const cad = require('./engine/cad.cjs');

function log(...args) {
  process.stderr.write('[battery] ' + args.map(String).join(' ') + '\n');
}

function reply(msg) {
  const line = JSON.stringify(msg);
  if (Buffer.byteLength(line) > 1024 * 1024) {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      error: { code: -32000, message: 'Odpoveď je príliš veľká (' + Buffer.byteLength(line) + ' B). Otvor súbor priamo.' },
    }) + '\n');
    return;
  }
  process.stdout.write(line + '\n');
}

function config(params) {
  const c = (params && params.config) || {};
  return {
    projectDir: typeof c.projectDir === 'string' && c.projectDir.trim() ? c.projectDir.trim() : null,
    blenderPath: typeof c.blenderPath === 'string' && c.blenderPath.trim() ? c.blenderPath.trim() : null,
  };
}

/* ------------------------------------------------------------------ */

const HANDLERS = {
  ping: () => ({ ok: true, version: '1.0.0', node: process.version, platform: process.platform }),

  doctor: (params) => {
    const cfg = config(params);
    const blender = cad.findBlender(cfg.blenderPath);
    const root = P.resolveRoot(cfg);
    let writable = false;
    try {
      fs.mkdirSync(root, { recursive: true });
      const probe = path.join(root, '.write-probe');
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      writable = true;
    } catch (e) {
      writable = false;
    }
    return {
      ok: true,
      node: process.version,
      platform: process.platform,
      projectRoot: root,
      writable,
      blender: blender || null,
      blenderOk: Boolean(blender),
      note: blender
        ? 'Blender nájdený, STL sa dajú postaviť.'
        : 'Blender sa nenašiel - všetko okrem STL funguje, build vypíše presný príkaz na ručné spustenie.',
    };
  },

  cells: () => {
    const formats = cells_.listFormats();
    return {
      ok: true,
      formats,
      cylindrical: Object.keys(cells_.CYLINDRICAL).map((k) => Object.assign({ preset: k }, cells_.CYLINDRICAL[k])),
      prismatic: Object.keys(cells_.PRISMATIC).map((k) => Object.assign({ preset: k }, cells_.PRISMATIC[k])),
      pouch: Object.keys(cells_.POUCH).map((k) => Object.assign({ preset: k }, cells_.POUCH[k])),
      materials: Object.keys(spec_.MATERIALS).map((k) => Object.assign({ id: k }, spec_.MATERIALS[k])),
      bolts: Object.keys(spec_.BOLT_DATA),
      roles: spec_.COMPONENT_ROLES,
      note: 'Rozmery sú nominálne z katalógu. Vždy ich over proti datasheetu konkrétneho článku - 0.5 mm v priemere rozhoduje o tom, či kapsa sadne.',
    };
  },

  questions: (params) => {
    const spec = spec_.normalize((params && params.spec) || {});
    const q = spec_.openQuestions(spec);
    const v = spec_.validate(spec);
    return {
      ok: true,
      open: q.open.map(publicQuestion),
      defaults: q.defaulted.map((d) => ({
        path: d.path, ask: d.ask, effective: d.effective,
        why: d.why, unit: d.unit || null,
      })),
      blockers: v.blockers,
      cell: spec._resolvedCell,
      cellCount: spec._cellCount,
      rule: 'Kritické otázky polož naraz a v používateľovom jazyku. Ostatné len zhrň s defaultmi a ponúkni "nechaj tak".',
    };
  },

  'project/create': (params) => {
    const cfg = config(params);
    const created = P.createProject(cfg, {
      title: (params && params.title) || undefined,
      name: (params && params.name) || undefined,
      spec: (params && params.spec) || {},
    });
    const q = spec_.openQuestions(spec_.normalize(created.spec.spec));
    return {
      ok: true,
      dir: created.dir,
      project: path.basename(created.dir),
      cell: created.spec.cell,
      cellCount: created.spec.cellCount,
      openQuestions: q.open.map(publicQuestion),
      next: q.open.length
        ? 'Polož používateľovi otvorené otázky (najprv kritické), potom battery_spec op="patch".'
        : 'Údaje sú kompletné - spusti battery_solve.',
    };
  },

  'project/list': (params) => P.listProjects(config(params)),

  'project/status': (params) => P.status(config(params), (params && params.project) || ''),

  'project/get': (params) => {
    const cfg = config(params);
    const dir = P.projectPath(cfg, (params && params.project) || '');
    const specFile = path.join(dir, 'spec.json');
    const raw = P.readJson(specFile);
    if (!raw) return { ok: false, code: 'NO_SPEC', message: 'Chýba spec.json.' };
    const spec = spec_.normalize(raw);
    const v = spec_.validate(spec);
    const q = spec_.openQuestions(spec);
    return {
      ok: true,
      dir,
      spec: raw,
      cell: spec._resolvedCell,
      openQuestions: q.open.map(publicQuestion),
      blockers: v.blockers,
      warnings: v.warnings,
      state: (raw.workflow && raw.workflow.state) || 'draft',
      designHash: (raw.workflow && raw.workflow.designHash) || null,
    };
  },

  'spec/patch': (params) => {
    const res = P.patchSpec(config(params), (params && params.project) || '', (params && params.patch) || {});
    if (res.ok) {
      res.questionCount = res.criticalOpen;
      res.next = res.blockers && res.blockers.length
        ? 'Ešte chýbajú údaje: ' + res.blockers.map((b) => b.message).join(' ')
        : 'Spusti battery_solve.';
    }
    return res;
  },

  solve: (params) => P.solve(config(params), (params && params.project) || '', {}),

  // Cell matching: parse a pasted measurement table, describe it, distribute into
  // S groups of P, and optionally save it so solve() reports the measured pack.
  match: (params) => {
    const out = P.matchCells(config(params), (params && params.project) || null, params || {});
    if (out.ok && out.result) {
      // Group tables get long: keep the reply readable for a 20S pack.
      out.result.groups = out.result.groups.map((g) => Object.assign({}, g));
    }
    return out;
  },

  review: (params) => P.review(config(params), (params && params.project) || '', {
    decision: params && params.decision,
    designHash: params && params.designHash,
    note: params && params.note,
  }),

  build: (params) => {
    const r = P.build(config(params), (params && params.project) || '', {
      render: !(params && params.render === false),
      timeoutMs: (params && params.timeoutMs) || 420000,
    });
    // Never flood the model with a full part table on a big pack.
    if (r.ok && Array.isArray(r.parts)) {
      r.partCount = r.parts.length;
      r.parts = r.parts.slice(0, 24);
    }
    return r;
  },
};

function publicQuestion(q) {
  return {
    field: q.path,
    ask: q.ask,
    why: q.why,
    unit: q.unit || null,
    type: q.type || 'number',
    options: q.options || null,
    shape: q.shape || null,
    critical: Boolean(q.critical),
    group: q.group || 'other',
  };
}

/* ------------------------------------------------------------------ */

const rl = readline.createInterface({ input: process.stdin });

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch (e) {
    log('nečitateľný riadok:', line.slice(0, 120));
    return;
  }
  const method = String(request.method || '');
  const handler = HANDLERS[method];
  if (!handler) {
    reply({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found: ' + method } });
    return;
  }
  try {
    const result = await handler(request.params || {});
    reply({ jsonrpc: '2.0', id: request.id, result });
  } catch (e) {
    log('chyba v ' + method + ': ' + (e && e.stack ? e.stack.split('\n')[0] : e));
    reply({
      jsonrpc: '2.0', id: request.id,
      error: { code: -32000, message: String((e && e.message) || e) },
    });
  }
});

process.on('uncaughtException', (e) => log('uncaught:', e && e.stack ? e.stack : e));
process.on('unhandledRejection', (e) => log('unhandled:', e && e.stack ? e.stack : e));
