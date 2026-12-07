#!/usr/bin/env node
'use strict';
/**
 * End-to-end test for the MCP variant: speaks the protocol over stdio to a real
 * server process, which drives the real worker. No network, no Blender.
 *
 *   node variants/mcp/tests/test_mcp.cjs
 */

const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');

const SERVER = path.resolve(__dirname, '..', 'battery_mcp.cjs');
const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'battery-mcp-test-'));

const child = spawn(process.execPath, [SERVER], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: Object.assign({}, process.env, { BATTERY_PROJECT_DIR: projectDir }),
});

let buffer = '';
const pending = new Map();
const seen = [];
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    seen.push(message);
    const waiting = pending.get(message.id);
    if (waiting) {
      pending.delete(message.id);
      waiting(message);
    }
  }
});
child.stderr.on('data', () => {}); // worker logs are not part of the test

let nextId = 1;
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout: ' + method)), 60000);
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

async function main() {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'battery-pack-builder');

  const list = await rpc('tools/list', {});
  const names = list.result.tools.map((tool) => tool.name);
  for (const expected of ['battery_cells', 'battery_questions', 'battery_project', 'battery_spec',
    'battery_solve', 'battery_review', 'battery_build', 'battery_match', 'battery_doctor']) {
    assert.ok(names.includes(expected), 'missing tool ' + expected);
  }

  // Every tool in the manifest is exposed with an object schema.
  for (const tool of list.result.tools) {
    assert.equal(tool.inputSchema.type, 'object', tool.name + ' schema');
  }

  const cells = await rpc('tools/call', { name: 'battery_cells', arguments: {} });
  assert.equal(cells.result.isError, false);
  const cellsText = JSON.parse(cells.result.content[0].text);
  assert.ok(cellsText.cylindrical.length > 0);

  const created = await rpc('tools/call', {
    name: 'battery_project',
    arguments: { op: 'create', title: 'MCP test pack', spec: { cells: { preset: '21700', series: 13, parallel: 4 } } },
  });
  assert.equal(created.result.isError, false, created.result.content[0].text);
  const project = JSON.parse(created.result.content[0].text);
  assert.equal(project.ok, true);
  assert.ok(fs.existsSync(path.join(projectDir, project.project, 'spec.json')));

  const status = await rpc('tools/call', { name: 'battery_project', arguments: { op: 'status', project: project.project } });
  assert.equal(status.result.isError, false);

  const questions = await rpc('tools/call', {
    name: 'battery_questions', arguments: { project: project.project },
  });
  assert.equal(questions.result.isError, false);
  assert.ok(JSON.parse(questions.result.content[0].text).open.length >= 0);

  // A bad call is an MCP tool error, not a protocol error.
  const unknown = await rpc('tools/call', { name: 'battery_nope', arguments: {} });
  assert.equal(unknown.result.isError, true);

  const missing = await rpc('tools/call', { name: 'battery_spec', arguments: { op: 'get' } });
  assert.equal(missing.result.isError, true);
  assert.match(missing.result.content[0].text, /project/i);

  console.log('PASS: MCP handshake, tools/list and tool calls against the real worker');
}

main()
  .catch((error) => {
    console.error('FAIL:', error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    child.stdin.end();
    child.kill();
    fs.rmSync(projectDir, { recursive: true, force: true });
  });
