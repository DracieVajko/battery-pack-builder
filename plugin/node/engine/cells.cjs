'use strict';
/**
 * Cell library and per-cell geometry.
 *
 * Two numbers matter per cell and they are not the same:
 *   nominal   - what the size class is called (18650 = 18 x 65)
 *   max       - what the datasheet guarantees a caliper will find, which is what a
 *               pocket, a holder pitch and a box have to clear
 * Designing a pocket from the nominal diameter is the classic way to end up with a
 * holder nothing fits into. Sources are recorded per entry; see docs/RESEARCH.md.
 *
 * All lengths are millimetres, mass in grams, capacity in Ah, voltage in V.
 */

/**
 * Generic size classes. Dimensions are the maximum a wrapped cell can measure,
 * not the size-class name: a Molicel P42A datasheet states 21.7 mm max diameter
 * and 70.2 mm max height for a "21700".
 */
const CYLINDRICAL = {
  '14500': { label: '14500 Li-ion', d: 14.4, dMax: 14.6, h: 50.5, hMax: 50.7, v: 3.6, capAh: 0.8, maxA: 3, massG: 21 },
  '18650': { label: '18650 Li-ion', d: 18.4, dMax: 18.6, h: 65.0, hMax: 65.2, v: 3.6, capAh: 3.0, maxA: 10, massG: 47 },
  '20700': { label: '20700 Li-ion', d: 20.4, dMax: 20.6, h: 70.2, hMax: 70.4, v: 3.6, capAh: 4.0, maxA: 15, massG: 60 },
  '21700': { label: '21700 Li-ion', d: 21.4, dMax: 21.7, h: 70.2, hMax: 70.4, v: 3.6, capAh: 5.0, maxA: 15, massG: 70 },
  '26650': { label: '26650 Li-ion / LFP', d: 26.5, dMax: 26.7, h: 65.4, hMax: 65.6, v: 3.6, capAh: 5.0, maxA: 15, massG: 92 },
  '32700': { label: '32700 LFP', d: 32.2, dMax: 32.5, h: 70.2, hMax: 70.5, v: 3.2, capAh: 6.0, maxA: 18, massG: 145 },
  '38120': { label: '38120 LFP (Headway style)', d: 38.3, dMax: 38.6, h: 121.0, hMax: 121.5, v: 3.2, capAh: 10.0, maxA: 30, massG: 210 },
  '4680': { label: '4680 Li-ion', d: 46.0, dMax: 46.3, h: 80.0, hMax: 80.3, v: 3.6, capAh: 26.0, maxA: 40, massG: 270 },
};

/**
 * Named cells with the numbers a datasheet actually publishes. Picking one of
 * these is better than picking a size class, because the continuous current and
 * the capacity of a specific cell are what the rest of the calculation needs.
 */
const MODELS = {
  'Molicel P42A': { size: '21700', d: 21.3, dMax: 21.7, h: 70.1, hMax: 70.2, v: 3.6, capAh: 4.0, maxA: 45, massG: 70, chemistry: 'NMC' },
  'Samsung 30Q': { size: '18650', d: 18.4, dMax: 18.6, h: 64.9, hMax: 65.1, v: 3.6, capAh: 3.0, maxA: 15, massG: 48, chemistry: 'NMC' },
  'Samsung 35E': { size: '18650', d: 18.4, dMax: 18.6, h: 64.9, hMax: 65.1, v: 3.6, capAh: 3.5, maxA: 8, massG: 48, chemistry: 'NMC' },
  'LG MJ1': { size: '18650', d: 18.4, dMax: 18.6, h: 64.9, hMax: 65.1, v: 3.6, capAh: 3.5, maxA: 10, massG: 47, chemistry: 'NMC' },
  'Sony VTC6': { size: '18650', d: 18.4, dMax: 18.6, h: 64.9, hMax: 65.1, v: 3.6, capAh: 3.0, maxA: 15, massG: 47, chemistry: 'NMC' },
  'ANR26650M1B': { size: '26650', d: 25.9, dMax: 26.3, h: 65.0, hMax: 65.3, v: 3.3, capAh: 2.5, maxA: 50, massG: 76, chemistry: 'LFP' },
};

/**
 * Prismatic presets. Thickness especially differs between revisions of the same
 * part number, so these are starting points, not measurements.
 */
const PRISMATIC = {
  'LFP-280': { label: 'EVE LF280K class LFP', w: 173.9, t: 71.7, h: 207.2, v: 3.2, capAh: 280, maxA: 280, massG: 5400 },
  'LFP-230': { label: '230 Ah prismatic LFP', w: 174.0, t: 54.0, h: 207.0, v: 3.2, capAh: 230, maxA: 230, massG: 4300 },
  'LFP-105': { label: 'EVE LF105 class LFP', w: 174.0, t: 36.5, h: 205.0, v: 3.2, capAh: 105, maxA: 105, massG: 2000 },
  'LFP-50': { label: '50 Ah prismatic LFP', w: 148.0, t: 27.0, h: 98.0, v: 3.2, capAh: 50, maxA: 50, massG: 1100 },
};

const POUCH = {
  'pouch-generic': { label: 'Pouch cell (enter dimensions)', w: 100, t: 10, h: 160, v: 3.7, capAh: 20, maxA: 60, massG: 400 },
};

function listFormats() {
  return [
    { format: 'cylindrical', presets: Object.keys(CYLINDRICAL) },
    { format: 'prismatic', presets: Object.keys(PRISMATIC) },
    { format: 'pouch', presets: Object.keys(POUCH) },
  ];
}

/**
 * Resolve the cell used by a spec into one canonical record.
 * Explicit dimensions in the spec always win over the preset, so a user who
 * measured their own cells is never silently overridden by the catalogue.
 *
 * `d` / `h` stay the nominal values used for naming and mass; `dMax` / `hMax` are
 * what pockets, pitches and envelopes are built from.
 */
function resolveCell(spec) {
  const c = (spec && spec.cells) || {};
  const format = c.format || 'cylindrical';
  const named = c.model || c.preset;
  const model = MODELS[named];

  if (model) {
    const cell = {
      format: 'cylindrical',
      label: named + ' (' + model.size + ')',
      preset: model.size,
      model: named,
      chemistry: model.chemistry,
      d: model.d, dMax: model.dMax, h: model.h, hMax: model.hMax,
      v: model.v, capAh: model.capAh, maxA: model.maxA, massG: model.massG,
      verify: false,
      overridden: false,
    };
    return applyOverrides(cell, c);
  }

  const table = format === 'prismatic' ? PRISMATIC : format === 'pouch' ? POUCH : CYLINDRICAL;
  const presetKey = c.preset || c.model || '';
  const preset = table[presetKey] || null;

  const base = preset
    ? Object.assign({}, preset)
    : format === 'cylindrical'
      ? { label: 'Custom cylindrical cell', d: 18.4, dMax: 18.6, h: 65.0, hMax: 65.2, v: 3.6, capAh: 3.0, maxA: 10, massG: 47 }
      : { label: 'Custom ' + format + ' cell', w: 100, t: 10, h: 160, v: 3.2, capAh: 50, maxA: 50, massG: 1000 };

  const cell = {
    format,
    label: c.label || base.label,
    preset: preset ? presetKey : null,
    model: null,
    chemistry: c.chemistry || null,
    // A generic size class has no published "max": use a small allowance on top.
    dMax: num(base.dMax, num(base.d, 18.4) + 0.2),
    hMax: num(base.hMax, num(base.h, 65) + 0.2),
    v: num(c.nominalVoltage, base.v),
    capAh: num(c.capacityAh, base.capAh),
    maxA: num(c.maxContinuousA, base.maxA),
    massG: num(c.massG, base.massG),
    verify: !preset,
  };

  if (format === 'cylindrical') {
    cell.d = num(base.d, 18.4);
    cell.h = num(base.h, 65);
  } else {
    cell.w = num(base.w, 100);
    cell.t = num(base.t, 10);
    cell.h = num(base.h, 160);
    cell.d = Math.min(cell.w, cell.t);
    cell.dMax = cell.d;
    cell.hMax = cell.h;
  }
  return applyOverrides(cell, c);
}

/** A measured value from the user replaces the catalogue and clears confidence. */
function applyOverrides(cell, c) {
  if (cell.format === 'cylindrical') {
    const d = num(c.diameter, num(c.d, null));
    const h = num(c.length, num(c.h, null));
    if (d != null) { cell.d = d; cell.dMax = Math.max(d, cell.dMax); cell.overridden = true; }
    if (h != null) { cell.h = h; cell.hMax = Math.max(h, cell.hMax); cell.overridden = true; }
  } else {
    const w = num(c.width, num(c.w, null));
    const t = num(c.thickness, num(c.t, null));
    const h = num(c.height, num(c.h, null));
    if (w != null) { cell.w = w; cell.overridden = true; }
    if (t != null) { cell.t = t; cell.overridden = true; }
    if (h != null) { cell.h = h; cell.hMax = h; cell.overridden = true; }
    if (cell.overridden) { cell.d = Math.min(cell.w, cell.t); cell.dMax = cell.d; }
  }
  if (cell.overridden) cell.verify = true;
  return cell;
}

function num(v, fallback) {
  const n = typeof v === 'string' ? Number(v.replace(',', '.')) : v;
  return typeof n === 'number' && isFinite(n) ? n : fallback;
}

module.exports = {
  CYLINDRICAL, MODELS, PRISMATIC, POUCH,
  listFormats, resolveCell, num,
};
