/* battery-pack-builder — sandbox brain.
 *
 * This file is browser-style ES2020 with no Node APIs: it can reach the network
 * only through cindy.* and it cannot touch the file system. The actual work -
 * geometry, files, Blender - happens in node/worker.cjs, which the host starts on
 * demand and which is reachable only through cindy.node.request.
 *
 * Every tool result re-states what was written to disk, because the caller (an
 * agent, or the user reading along) has no other way to see the files.
 */

const PLUGIN_ID = 'battery-pack-builder';
const WORKER_TIMEOUT_MS = 120000;
const WORKER_TOTAL_MS = 900000;

const TOOL_METHOD = {
  battery_cells: 'cells',
  battery_questions: 'questions',
  battery_spec: 'spec/patch',
  battery_solve: 'solve',
  battery_review: 'review',
  battery_build: 'build',
  battery_doctor: 'doctor',
  battery_match: 'match',
};

/* ------------------------------------------------------------------ */
/* host plumbing                                                       */
/* ------------------------------------------------------------------ */

function fail(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra) error.extra = extra;
  return error;
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function readKv() {
  try {
    const response = await fetch('/kv');
    if (!response.ok) return {};
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  } catch (_) {
    return {};
  }
}

async function workerConfig() {
  const kv = await readKv();
  return {
    projectDir: typeof kv.projectDir === 'string' ? kv.projectDir : '',
    blenderPath: typeof kv.blenderPath === 'string' ? kv.blenderPath : '',
  };
}

/**
 * One worker call with a start-up retry. The first call of a session wakes the
 * process, and a wake that is still starting answers with a transient error.
 */
async function rpc(method, params, options) {
  const config = await workerConfig();
  const opts = options || {};
  let last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await cindy.node.request({
      method: method,
      params: Object.assign({}, params || {}, { config: config }),
      timeoutMs: opts.timeoutMs || WORKER_TIMEOUT_MS,
      maxTotalMs: opts.maxTotalMs || WORKER_TOTAL_MS,
    });
    if (response && response.ok) return response.result;
    last = response || {};
    const message = String(last.message || '');
    if (/start|wake|not ready|busy/i.test(message) && attempt < 2) {
      await sleep(500 * (attempt + 1));
      continue;
    }
    break;
  }
  throw fail(
    last && last.code ? String(last.code) : 'WORKER_FAILED',
    'Lokálny worker neodpovedal: ' + (last && last.message ? last.message : 'neznáma chyba'),
  );
}

/* ------------------------------------------------------------------ */
/* tool handlers                                                       */
/* ------------------------------------------------------------------ */

async function requireProject(args) {
  const project = args && (args.project || args.dir || args.name);
  if (!project) {
    throw fail('PROJECT_REQUIRED', 'Chýba "project". Použi battery_project op="list" a vyber existujúci, alebo op="create".');
  }
  return String(project);
}

async function toolCells() {
  const out = await rpc('cells', {});
  return {
    ok: true,
    note: out.note,
    formats: out.formats,
    cylindrical: out.cylindrical,
    prismatic: out.prismatic,
    materials: out.materials.map(function (m) { return m.id + ' (' + m.label + ', min ' + m.minWall + ' mm)'; }),
    bolts: out.bolts,
    roles: out.roles,
  };
}

async function toolQuestions(args) {
  let spec = (args && args.spec) || null;
  if (!spec && args && (args.project || args.dir)) {
    const got = await rpc('project/get', { project: String(args.project || args.dir) });
    if (got && got.ok) spec = got.spec;
    else if (got && got.code === 'NO_SPEC') spec = {};
  }
  const out = await rpc('questions', { spec: spec || {} });
  return {
    ok: true,
    cell: out.cell,
    cellCount: out.cellCount,
    open: out.open,
    defaults: out.defaults,
    blockers: out.blockers,
    how_to_ask: out.rule,
  };
}

async function toolProject(args) {
  const op = (args && args.op) || 'list';
  if (op === 'create') {
    const out = await rpc('project/create', {
      title: args.title, name: args.name, spec: args.spec || {},
    });
    return out;
  }
  if (op === 'list') return rpc('project/list', {});
  if (op === 'status') return rpc('project/status', { project: await requireProject(args) });
  if (op === 'get') return rpc('project/get', { project: await requireProject(args) });
  throw fail('BAD_OP', 'op musí byť create, list, status alebo get.');
}

async function toolSpec(args) {
  const op = (args && args.op) || 'get';
  const project = await requireProject(args);
  if (op === 'get') return rpc('project/get', { project: project });
  if (op === 'patch') {
    if (!args.patch || typeof args.patch !== 'object') {
      throw fail('PATCH_REQUIRED', 'Chýba "patch" - objekt polí, ktoré sa majú zmeniť (napr. {"cells":{"series":13}}).');
    }
    return rpc('spec/patch', { project: project, patch: args.patch });
  }
  throw fail('BAD_OP', 'op musí byť get alebo patch.');
}

async function toolSolve(args) {
  const project = await requireProject(args);
  const out = await rpc('solve', { project: project }, { timeoutMs: 120000 });
  if (out && out.ok) {
    out.note = 'Layout je v ' + out.files.drawio + ' (otvor v draw.io alebo vlož layout-paste.xml cez Extras > Edit Diagram).' +
      ' Nič sa netlačí, kým používateľ dizajn neschváli.';
  }
  return out;
}

async function toolReview(args) {
  const project = await requireProject(args);
  const decision = args && args.decision;
  if (decision !== 'approve' && decision !== 'reject') {
    throw fail('BAD_DECISION', 'decision musí byť "approve" alebo "reject". Nikdy nepredstieraj schválenie za používateľa.');
  }
  return rpc('review', {
    project: project, decision: decision,
    designHash: (args && args.designHash) || null,
    note: (args && args.note) || '',
  });
}

async function toolBuild(args) {
  const project = await requireProject(args);
  const out = await rpc('build', {
    project: project,
    render: !(args && args.render === false),
  }, { timeoutMs: 120000, maxTotalMs: WORKER_TOTAL_MS });
  if (out && out.ok) {
    out.note = 'STL sú v ' + out.stlDir + '. Náhľad: ' + (out.render || 'nevznikol') +
      '. Všetky diely sú priechodne uzavreté: ' + (out.warnings && out.warnings.length ? 'nie, pozri warnings' : 'áno');
  }
  return out;
}

async function toolMatch(args) {
  if (!args || !args.cells || !String(args.cells).trim()) {
    throw fail('CELLS_REQUIRED',
      'Chýba "cells" - vlož tabuľku meraní, jeden článok na riadok: kapacita v mAh a IR v mΩ (alebo id, kapacita, IR).');
  }
  const project = (args && (args.project || args.dir)) ? String(args.project || args.dir) : null;
  const out = await rpc('match', {
    project,
    cells: String(args.cells),
    series: args.series,
    parallel: args.parallel,
    weights: args.weights,
    rejectIds: args.rejectIds,
    save: args.save === true,
    maxRounds: args.maxRounds,
  }, { timeoutMs: 120000 });
  if (out && out.ok && out.result) {
    out.note = out.saved
      ? 'Párovanie uložené. battery_solve teraz počíta s nameranými hodnotami.'
      : 'Nič sa neuložilo. Ak sedí, spusti znova s save=true.';
  }
  return out;
}

async function toolDoctor() {
  const out = await rpc('doctor', {});
  out.how_to_change = 'Cesty sa menia v nastaveniach pluginu (projectDir, blenderPath).';
  return out;
}

/* ------------------------------------------------------------------ */
/* dispatch                                                            */
/* ------------------------------------------------------------------ */

async function handleTool(msg) {
  const args = msg.args || {};
  switch (msg.tool) {
    case 'battery_cells': return toolCells(args);
    case 'battery_questions': return toolQuestions(args);
    case 'battery_project': return toolProject(args);
    case 'battery_spec': return toolSpec(args);
    case 'battery_solve': return toolSolve(args);
    case 'battery_review': return toolReview(args);
    case 'battery_build': return toolBuild(args);
    case 'battery_doctor': return toolDoctor(args);
    case 'battery_match': return toolMatch(args);
    default:
      throw fail('UNKNOWN_TOOL', 'Neznámy nástroj: ' + msg.tool);
  }
}

/* ------------------------------------------------------------------ */
/* panel bridge                                                        */
/* ------------------------------------------------------------------ */

const CHANNEL = 'battery-pack-builder';
const panelChannel = new BroadcastChannel(CHANNEL);
const seenRequests = new Set();

/**
 * Pages cannot reach the worker themselves. They post here and the page re-sends
 * the same reqId until it hears back, so a request is answered exactly once.
 */
async function handlePanelRequest(msg) {
  if (!msg || typeof msg.reqId !== 'string') return;
  if (seenRequests.has(msg.reqId)) return;
  seenRequests.add(msg.reqId);
  if (seenRequests.size > 200) seenRequests.clear();

  const reply = function (payload) {
    panelChannel.postMessage(Object.assign({ type: 'panel-response', reqId: msg.reqId }, payload));
  };
  try {
    if (msg.action === 'doctor') {
      reply({ ok: true, result: await toolDoctor() });
    } else if (msg.action === 'projects') {
      reply({ ok: true, result: await rpc('project/list', {}) });
    } else {
      reply({ ok: false, message: 'Neznáma akcia: ' + msg.action });
    }
  } catch (error) {
    reply({ ok: false, message: (error && error.message) || 'Chyba.' });
  }
}

panelChannel.onmessage = function (event) {
  handlePanelRequest(event.data).catch(function () { /* the reply was already attempted */ });
};

/* ------------------------------------------------------------------ */
/* host wiring                                                         */
/* ------------------------------------------------------------------ */

cindy.onHostMessage(async function (msg) {
  if (!msg || msg.type !== 'tool-call') return;
  let result;
  try {
    result = await handleTool(msg);
  } catch (error) {
    cindy.send({
      type: 'tool-result',
      callId: msg.callId,
      ok: false,
      errorCode: (error && error.code) || 'FAILED',
      message: (error && error.message) || 'Neznáma chyba.',
    });
    return;
  }
  if (result && result.ok === false) {
    cindy.send({
      type: 'tool-result',
      callId: msg.callId,
      ok: false,
      errorCode: result.code || 'FAILED',
      message: result.message || 'Nepodarilo sa.',
      result: result,
    });
    return;
  }
  cindy.send({ type: 'tool-result', callId: msg.callId, ok: true, result: result });
});
