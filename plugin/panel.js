/* Battery packs panel — read-only.
 *
 * The panel cannot reach the file system or the network. It broadcasts a request,
 * wakes the brain with the cindy-ghost:// protocol, and retries until it answers.
 */

const CHANNEL = 'battery-pack-builder';
const channel = new BroadcastChannel(CHANNEL);
const $ = (id) => document.getElementById(id);

function ask(action, timeoutMs) {
  return new Promise((resolve) => {
    const reqId = 'panel-' + Math.random().toString(36).slice(2);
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
    const send = () => channel.postMessage({ type: 'panel-request', reqId, action });
    timer = setInterval(send, 500);
    deadline = setTimeout(() => finish(null), timeoutMs || 15000);
    // Best effort: the brain may not be woken yet; the retry below covers it.
    Promise.resolve().then(() => fetch('cindy-ghost://battery-pack-builder/wake')).catch(() => {});
    send();
  });
}

function stateClass(state) {
  const known = ['draft', 'solved', 'needs-fix', 'approved', 'built', 'rejected'];
  return known.includes(state) ? state : 'draft';
}

function render(result) {
  $('error').hidden = true;
  $('path').textContent = result.root || '';
  const list = $('list');
  list.textContent = '';
  const projects = result.projects || [];
  $('empty').hidden = projects.length > 0;
  for (const p of projects) {
    const card = document.createElement('div');
    card.className = 'card';

    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = p.title || p.name;

    const meta = document.createElement('div');
    meta.className = 'meta';
    const badge = document.createElement('span');
    badge.className = 'badge ' + stateClass(p.state);
    badge.textContent = p.state;
    meta.appendChild(badge);

    const config = document.createElement('span');
    config.textContent = p.config;
    meta.appendChild(config);

    if (p.updated) {
      const when = document.createElement('span');
      when.textContent = 'solved ' + String(p.updated).slice(0, 16).replace('T', ' ');
      meta.appendChild(when);
    }
    if (p.hasStl) {
      const stl = document.createElement('span');
      stl.textContent = 'STL ready';
      meta.appendChild(stl);
    }

    card.appendChild(name);
    card.appendChild(meta);
    card.title = p.dir;
    list.appendChild(card);
  }
}

async function refresh() {
  $('refresh').disabled = true;
  const reply = await ask('projects', 20000);
  $('refresh').disabled = false;
  if (!reply || !reply.ok) {
    $('error').hidden = false;
    $('error').textContent = (reply && reply.message) || 'The local worker did not answer. Reload Cindy and try again.';
    return;
  }
  render(reply.result || {});
}

$('refresh').onclick = refresh;
refresh();
