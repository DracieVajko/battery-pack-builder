/* Battery Pack Builder — settings page.
 *
 * Only two optional paths live here. Nothing secret: the worker reads and writes
 * inside the project folder and nowhere else, and no credential is involved.
 */

const $ = (id) => document.getElementById(id);
const CHANNEL = 'battery-pack-builder';
const channel = new BroadcastChannel(CHANNEL);

function setStatus(text, kind) {
  const el = $('status');
  el.textContent = text;
  el.className = 'status' + (kind ? ' ' + kind : '');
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

let queue = Promise.resolve();
function patchKv(patch) {
  const run = async () => {
    const current = await readKv();
    const next = Object.assign({}, current, patch);
    const response = await fetch('/kv', { method: 'PUT', body: JSON.stringify(next) });
    if (!response.ok) throw new Error('Nastavenia sa nepodarilo uložiť (' + response.status + ').');
    return next;
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

/** Ask the brain over BroadcastChannel; it wakes on demand, so retry briefly. */
function ask(action, timeoutMs) {
  return new Promise((resolve) => {
    const reqId = 'settings-' + Math.random().toString(36).slice(2);
    let done = false;
    let timer = null;
    let deadline = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      clearTimeout(deadline);
      channel.removeEventListener('message', onMessage);
      resolve(value);
    };
    const onMessage = (event) => {
      const msg = event.data;
      if (msg && msg.type === 'panel-response' && msg.reqId === reqId) finish(msg);
    };
    channel.addEventListener('message', onMessage);
    timer = setInterval(() => channel.postMessage({ type: 'panel-request', reqId, action }), 500);
    deadline = setTimeout(() => finish(null), timeoutMs || 30000);
    // Best effort: the brain may not be woken yet; the retry below covers it.
    Promise.resolve().then(() => fetch('cindy-ghost://battery-pack-builder/wake')).catch(() => {});
    channel.postMessage({ type: 'panel-request', reqId, action });
  });
}

async function load() {
  const kv = await readKv();
  $('projectDir').value = typeof kv.projectDir === 'string' ? kv.projectDir : '';
  $('blenderPath').value = typeof kv.blenderPath === 'string' ? kv.blenderPath : '';
}

$('save').onclick = async () => {
  $('save').disabled = true;
  try {
    await patchKv({ projectDir: $('projectDir').value.trim() });
    setStatus('Project folder saved.', 'ok');
  } catch (error) {
    setStatus(error.message, 'bad');
  } finally {
    $('save').disabled = false;
  }
};

$('saveBlender').onclick = async () => {
  $('saveBlender').disabled = true;
  try {
    await patchKv({ blenderPath: $('blenderPath').value.trim() });
    setStatus('Blender path saved.', 'ok');
  } catch (error) {
    setStatus(error.message, 'bad');
  } finally {
    $('saveBlender').disabled = false;
  }
};

$('check').onclick = async () => {
  $('check').disabled = true;
  setStatus('Checking…');
  const reply = await ask('doctor', 40000);
  $('check').disabled = false;
  if (!reply || !reply.ok) {
    setStatus((reply && reply.message) || 'The local worker did not answer. Reload Cindy and try again.', 'bad');
    return;
  }
  const d = reply.result;
  const lines = [
    'Projects: ' + d.projectRoot + (d.writable ? ' (writable)' : ' (NOT writable)'),
    d.blenderOk ? 'Blender: ' + d.blender : 'Blender: not found',
    'Node: ' + d.node + ' on ' + d.platform,
  ];
  setStatus(lines.join('\n'), d.writable && d.blenderOk ? 'ok' : d.writable ? '' : 'bad');
};

load();
