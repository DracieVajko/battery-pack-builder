'use strict';
/**
 * Loader for the optional Rust search in matching_solver.wasm.
 *
 * The Rust module is an accelerator, never a requirement: matching.cjs keeps
 * the JavaScript search as the fallback, so a machine without the wasm file
 * (or with BP_NO_WASM=1) behaves exactly as before. The ABI is documented in
 * rust/matching-solver/src/lib.rs; all values are f64 in linear memory.
 *
 * Why wasm: one small artifact runs on every device and OS the plugin supports,
 * with no per-platform build, no native addon and no install step.
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_CELLS = 2048;

let exportsCache = null;

function load() {
  if (exportsCache !== null) return exportsCache;
  exportsCache = false;
  if (process.env.BP_NO_WASM) return exportsCache;
  try {
    const bytes = fs.readFileSync(path.join(__dirname, 'matching_solver.wasm'));
    const module = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(module, {});
    const ex = instance.exports;
    if (typeof ex.solve !== 'function' || !ex.memory) return exportsCache;
    exportsCache = ex;
  } catch {
    exportsCache = false;
  }
  return exportsCache;
}

/**
 * Runs the same best-improvement search as improve() in matching.cjs.
 * Returns { swaps } after writing the result back into `slots`, or null when
 * the wasm is unavailable or the input is not supported - the caller then
 * falls back to the JavaScript search.
 */
function improve(slots, cells, weights, maxRounds) {
  const ex = load();
  if (!ex) return null;
  if (!Array.isArray(slots) || !slots.length) return null;
  const s = slots.length;
  const p = slots[0].length;
  const n = cells.length;
  if (!p || s * p !== n || n > MAX_CELLS) return null;
  for (let g = 0; g < s; g++) if (slots[g].length !== p) return null;

  try {
    const len = 8 + 3 * n;
    const inp = new Float64Array(ex.memory.buffer, ex.input_ptr(), len);
    inp[0] = n;
    inp[1] = s;
    inp[2] = p;
    inp[3] = maxRounds == null ? 60 : maxRounds;
    inp[4] = weights.capacity;
    inp[5] = weights.ir;
    inp[6] = weights.withinCapacity;
    inp[7] = weights.withinIr;
    for (let k = 0; k < n; k++) {
      inp[8 + 2 * k] = cells[k].capacity;
      inp[8 + 2 * k + 1] = cells[k].ir;
    }
    for (let g = 0; g < s; g++) {
      for (let i = 0; i < p; i++) inp[8 + 2 * n + g * p + i] = slots[g][i];
    }
    if (!ex.solve()) return null;
    // A fresh view: the solve may have grown the wasm memory.
    const out = new Float64Array(ex.memory.buffer, ex.output_ptr(), 2 + n);
    for (let g = 0; g < s; g++) {
      for (let i = 0; i < p; i++) slots[g][i] = out[2 + g * p + i];
    }
    return { swaps: out[1] };
  } catch {
    return null;
  }
}

module.exports = { improve, available: () => !!load() };
