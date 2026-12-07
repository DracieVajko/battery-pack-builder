#!/usr/bin/env node
'use strict';
/**
 * MCP stdio server for Battery Pack Builder.
 *
 * Newline-delimited JSON-RPC 2.0 on stdin/stdout, no dependencies. It is a thin
 * bridge: the tools are read from plugin/ghost.json and every call is forwarded
 * to plugin/node/worker.cjs, which owns the geometry, files and Blender. Nothing
 * is reimplemented here, so the MCP variant cannot drift from the Cindy plugin.
 *
 * Configuration (environment variables, both optional):
 *   BATTERY_PROJECT_DIR  where pack projects are written (default Documents/CindyBattery)
 *   BLENDER_PATH         Blender executable (default: searched in Program Files)
 *
 * Usage:
 *   node battery_mcp.cjs            speak MCP on stdio
 *   node battery_mcp.cjs --list     print the tools and worker methods
 *   node battery_mcp.cjs --version
 */

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const GHOST = path.join(ROOT, 'plugin', 'ghost.json');
const WORKER = path.join(ROOT, 'plugin', 'node', 'worker.cjs');
const SERVER_NAME = 'battery-pack-builder';
const SERVER_VERSION = '0.1.0';
const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];
const DEFAULT_TIMEOUT_MS = 120000;
const BUILD_TIMEOUT_MS = 600000;

function log(...args) {
  // stdout belongs to the protocol; diagnostics go to stderr.
  process.stderr.write('[battery-mcp] ' + args.map(String).join(' ') + '\n');
}

function loadManifest() {
  const manifest = JSON.parse(fs.readFileSync(GHOST, 'utf8'));
  if (!Array.isArray(manifest.tools)) throw new Error('ghost.json has no tools array');
  return manifest;
}

function workerConfig(env = process.env) {
  return {
    projectDir: typeof env.BATTERY_PROJECT_DIR === 'string' ? env.BATTERY_PROJECT_DIR : '',
    blenderPath: typeof env.BLENDER_PATH === 'string' ? env.BLENDER_PATH : '',
  };
}

/* ------------------------------------------------------------------ */
/* worker bridge                                                       */
/* ------------------------------------------------------------------ */

/**
 * One long-lived worker process. Requests are queued so two tool calls never
 * interleave on the same stdio pipe, and each pending request gets a timeout.
 */
function createWorker({ env = process.env } = {}) {
  const config = workerConfig(env);
  const pending = new Map();
  let nextId = 1;
  let child = null;
  let buffer = '';
  let queue = Promise.resolve();

  function ensure() {
    if (child && !child.killed) return child;
    child = spawn(process.execPath, [WORKER], { stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          log('unreadable worker line:', line.slice(0, 120));
          continue;
        }
        const waiting = pending.get(message.id);
        if (!waiting) continue;
        pending.delete(message.id);
        clearTimeout(waiting.timer);
        if (message.error) waiting.reject(new Error(message.error.message || 'worker error'));
        else waiting.resolve(message.result);
      }
    });
    child.on('exit', (code, signal) => {
      child = null;
      for (const [, waiting] of pending) {
        clearTimeout(waiting.timer);
        waiting.reject(new Error('worker exited (' + (signal || code) + ')'));
      }
      pending.clear();
    });
    child.on('error', (error) => log('worker error:', error.message));
    return child;
  }

  function request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const run = () => new Promise((resolve, reject) => {
      const proc = ensure();
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('worker did not answer ' + method + ' within ' + timeoutMs + ' ms'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      const line = JSON.stringify({
        jsonrpc: '2.0', id, method,
        params: Object.assign({}, params || {}, { config }),
      });
      proc.stdin.write(line + '\n');
    });
    queue = queue.then(run, run);
    return queue;
  }

  function close() {
    if (child && !child.killed) child.kill();
    child = null;
  }

  return { request, close, config };
}

/* ------------------------------------------------------------------ */
/* tool dispatch (mirrors plugin/main.js, which cannot be imported)     */
/* ------------------------------------------------------------------ */

function createDispatcher(worker) {
  function requireProject(args) {
    const project = args && (args.project || args.dir || args.name);
    if (!project) {
      throw new Error('Missing "project". Use battery_project op="list" to pick one, or op="create".');
    }
    return String(project);
  }

  const handlers = {
    battery_cells: () => worker.request('cells', {}),

    battery_questions: async (args) => {
      let spec = (args && args.spec) || null;
      if (!spec && args && (args.project || args.dir)) {
        const got = await worker.request('project/get', { project: String(args.project || args.dir) });
        if (got && got.ok) spec = got.spec;
        else if (got && got.code === 'NO_SPEC') spec = {};
      }
      return worker.request('questions', { spec: spec || {} });
    },

    battery_project: async (args) => {
      const op = (args && args.op) || 'list';
      if (op === 'create') {
        return worker.request('project/create', {
          title: args.title, name: args.name, spec: args.spec || {},
        });
      }
      if (op === 'list') return worker.request('project/list', {});
      if (op === 'status') return worker.request('project/status', { project: requireProject(args) });
      if (op === 'get') return worker.request('project/get', { project: requireProject(args) });
      throw new Error('op must be create, list, status or get.');
    },

    battery_spec: async (args) => {
      const op = (args && args.op) || 'get';
      const project = requireProject(args);
      if (op === 'get') return worker.request('project/get', { project });
      if (op === 'patch') {
        if (!args.patch || typeof args.patch !== 'object') {
          throw new Error('Missing "patch" - the fields to change, e.g. {"cells":{"series":13}}.');
        }
        return worker.request('spec/patch', { project, patch: args.patch });
      }
      throw new Error('op must be get or patch.');
    },

    battery_solve: (args) => worker.request('solve', { project: requireProject(args) }),

    battery_review: async (args) => {
      const project = requireProject(args);
      const decision = args && args.decision;
      if (decision !== 'approve' && decision !== 'reject') {
        throw new Error('decision must be "approve" or "reject". Never approve on the user\'s behalf.');
      }
      return worker.request('review', {
        project, decision,
        designHash: (args && args.designHash) || null,
        note: (args && args.note) || '',
      });
    },

    battery_build: (args) => worker.request('build', {
      project: requireProject(args),
      render: !(args && args.render === false),
    }, BUILD_TIMEOUT_MS),

    battery_match: (args) => {
      if (!args || !args.cells || !String(args.cells).trim()) {
        throw new Error('Missing "cells" - one measured cell per line: capacity in mAh and IR in mOhm.');
      }
      const project = args.project || args.dir ? String(args.project || args.dir) : null;
      return worker.request('match', {
        project,
        cells: String(args.cells),
        series: args.series,
        parallel: args.parallel,
        weights: args.weights,
        rejectIds: args.rejectIds,
        save: args.save === true,
        maxRounds: args.maxRounds,
      });
    },

    battery_doctor: () => worker.request('doctor', {}),
  };

  async function call(name, args) {
    const handler = handlers[name];
    if (!handler) throw new Error('Unknown tool: ' + name);
    return handler(args || {});
  }

  return { call, handlers };
}

/* ------------------------------------------------------------------ */
/* MCP protocol                                                        */
/* ------------------------------------------------------------------ */

function createMcpServer({ stdin = process.stdin, stdout = process.stdout, env = process.env } = {}) {
  const manifest = loadManifest();
  const worker = createWorker({ env });
  const dispatcher = createDispatcher(worker);
  const send = (message) => stdout.write(JSON.stringify(message) + '\n');

  function toolsList() {
    return manifest.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters || { type: 'object', properties: {} },
    }));
  }

  async function handle(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
    }
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;

    try {
      if (method === 'initialize') {
        const asked = params && params.protocolVersion;
        const protocolVersion = PROTOCOL_VERSIONS.includes(asked)
          ? asked
          : PROTOCOL_VERSIONS[PROTOCOL_VERSIONS.length - 1];
        return {
          jsonrpc: '2.0', id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        };
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: toolsList() } };
      if (method === 'tools/call') {
        const name = params && params.name;
        const args = (params && params.arguments) || {};
        let result;
        try {
          result = await dispatcher.call(name, args);
        } catch (error) {
          return {
            jsonrpc: '2.0', id,
            result: {
              content: [{ type: 'text', text: error.message }],
              isError: true,
            },
          };
        }
        const failed = result && result.ok === false;
        const text = failed && result.message ? String(result.message) : JSON.stringify(result);
        return {
          jsonrpc: '2.0', id,
          result: {
            content: [{ type: 'text', text }],
            isError: Boolean(failed),
          },
        };
      }
      // Notifications (initialized, cancelled, ...) need no answer.
      if (isNotification) return null;
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
    } catch (error) {
      if (isNotification) return null;
      return { jsonrpc: '2.0', id, error: { code: -32603, message: error.message } };
    }
  }

  let buffer = '';
  stdin.setEncoding('utf8');
  stdin.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error: ' + error.message } });
        continue;
      }
      handle(message)
        .then((response) => { if (response) send(response); })
        .catch((error) => log('handler failed:', error.message));
    }
  });

  function close() {
    worker.close();
  }

  return { close, config: worker.config };
}

/* ------------------------------------------------------------------ */

module.exports = { createMcpServer, createWorker, createDispatcher, workerConfig };

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--version')) {
    process.stdout.write(SERVER_VERSION + '\n');
    process.exit(0);
  }
  if (argv.includes('--list')) {
    const manifest = loadManifest();
    for (const tool of manifest.tools) process.stdout.write(tool.name + '\n');
    process.exit(0);
  }
  const server = createMcpServer();
  log('ready; project dir:', server.config.projectDir || '(default)');
  process.stdin.on('end', () => {
    server.close();
    process.exit(0);
  });
  process.on('SIGINT', () => { server.close(); process.exit(0); });
}
