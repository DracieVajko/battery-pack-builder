'use strict';
/**
 * Two-dimensional packing of cell footprints plus the prismatic compression
 * stack solver.
 *
 * Model: a cell has one long axis. Along that axis the pitch is (long axis + gap);
 * the plane perpendicular to it holds circles of diameter d (cylindrical) or
 * rectangles w x t (prismatic). So one solver covers upright cells (axis Z),
 * lying cells (axis X) and stacks of layers along the axis.
 *
 * Packing modes:
 *   rect    - square grid, simple busbars, every row aligned
 *   stagger - offset rows (hex packing). Circle packing fraction 90.69 % vs
 *             78.54 % for a square grid, i.e. ~15.5 % more cells in the same
 *             area, at the cost of offset busbars.
 */

const { round } = require('./spec.cjs');

const SQRT3_2 = Math.sqrt(3) / 2;

/** Distribute n cells over `rows` rows as evenly as possible. */
function rowLengths(n, rows) {
  const base = Math.floor(n / rows);
  const rem = n % rows;
  const out = [];
  for (let i = 0; i < rows; i++) out.push(base + (i < rem ? 1 : 0));
  return out;
}

/**
 * Lay out n circles in an areaW x areaH rectangle.
 * Returns null when it cannot fit, otherwise the geometry with centres relative
 * to the block's own origin (min corner at 0,0).
 */
function fitCircles(n, d, gap, areaW, areaH, mode) {
  const p = d + gap;
  let best = null;
  const modes = mode === 'auto' ? ['stagger', 'rect'] : [mode];

  for (const m of modes) {
    const q = m === 'stagger' ? p * SQRT3_2 : p;
    // Rows from 1..n; more rows than cells is pointless.
    for (let rows = 1; rows <= Math.min(n, 64); rows++) {
      const lengths = rowLengths(n, rows);
      const maxLen = lengths[0];
      const pts = [];
      let maxA = 0;
      let maxB = 0;
      for (let r = 0; r < rows; r++) {
        const offset = m === 'stagger' && r % 2 === 1 ? p / 2 : 0;
        for (let c = 0; c < lengths[r]; c++) {
          const a = offset + c * p;
          const b = r * q;
          pts.push({ a, b, row: r, col: c });
          if (a > maxA) maxA = a;
          if (b > maxB) maxB = b;
        }
      }
      const bw = maxA + d;
      const bh = maxB + d;
      for (const swap of [false, true]) {
        const w = swap ? bh : bw;
        const h = swap ? bw : bh;
        if (w <= areaW + 1e-6 && h <= areaH + 1e-6) {
          const eff = (n * Math.PI * d * d) / 4 / (bw * bh);
          const cand = { mode: m, rows, cols: maxLen, swap, bw, bh, eff, pts, gap: p - d };
          // Prefer the smallest block, then higher circle coverage, then fewer rows.
          if (!best || cand.bw * cand.bh < best.bw * best.bh - 1e-6 ||
            (Math.abs(cand.bw * cand.bh - best.bw * best.bh) <= 1e-6 && cand.eff > best.eff + 1e-9)) {
            best = cand;
          }
        }
      }
    }
  }
  return best;
}

/**
 * Cylindrical / pouch cells.
 * opts: { cell, count, transverseW, transverseH, axisLength, axisExtras,
 *         gap, gapAxis, mode, maxLayers }
 */
function solveCylinders(opts) {
  // `diameter` lets the caller pass the maximum cell diameter: pockets and pitches
  // are built from what the cell can measure, not from its size class.
  const d = opts.diameter || opts.cell.d;
  const h = opts.cell.h;
  const gap = Math.max(0, opts.gap == null ? 0.6 : opts.gap);
  const gapAxis = Math.max(0, opts.gapAxis == null ? gap : opts.gapAxis);
  const extras = Math.max(0, opts.axisExtras == null ? 0 : opts.axisExtras);
  const n = opts.count;

  const axisPitch = h + gapAxis;
  const usableAxis = opts.axisLength - extras;
  let maxLayers = usableAxis >= h ? Math.floor((usableAxis - h) / axisPitch + 1e-6) + 1 : 0;
  if (opts.maxLayers && opts.maxLayers > 0) maxLayers = Math.min(maxLayers, opts.maxLayers);
  if (maxLayers < 1) {
    return {
      ok: false,
      reason: 'axis',
      detail: 'Hĺbka ' + round(opts.axisLength, 1) + ' mm je primalá pre článok ' + round(h, 1) +
        ' mm + ' + round(extras, 2) + ' mm na držiaky/busbar.',
      layersTried: 0,
    };
  }

  let best = null;
  for (let layers = 1; layers <= maxLayers; layers++) {
    const perLayer = Math.ceil(n / layers);
    if (perLayer < Math.ceil(n / maxLayers)) break; // uneven splits only waste space
    const fit = fitCircles(perLayer, d, gap, opts.transverseW, opts.transverseH, opts.mode || 'auto');
    if (!fit) continue;
    const areaUsed = fit.bw * fit.bh;
    const cand = { layers, perLayer, fit, areaUsed };
    if (!best || areaUsed < best.areaUsed - 1e-6 || (Math.abs(areaUsed - best.areaUsed) <= 1e-6 && layers < best.layers)) {
      best = cand;
    }
  }
  if (!best) {
    return {
      ok: false,
      reason: 'transverse',
      detail: 'Do ' + round(opts.transverseW, 1) + ' x ' + round(opts.transverseH, 1) +
        ' mm sa nezmestí ' + n + ' článkov s priemerom ' + round(d, 2) + ' mm a medzerou ' + round(gap, 2) + ' mm.',
      layersTried: maxLayers,
    };
  }

  const fit = best.fit;
  const positions = [];
  let i = 0;
  for (let layer = 0; layer < best.layers; layer++) {
    const remaining = n - i;
    const inThisLayer = Math.min(best.perLayer, remaining);
    // Recompute a per-layer fit when the last layer is smaller, so the block
    // stays compact instead of reserving empty rows for cells that do not exist.
    const layerFit = inThisLayer === best.perLayer ? fit : fitCircles(inThisLayer, d, gap, opts.transverseW, opts.transverseH, fit.mode) || fit;
    for (let k = 0; k < inThisLayer; k++) {
      const p = layerFit.pts[k] || fit.pts[k];
      positions.push({ i: i + k, a: p.a, b: p.b, row: p.row, col: p.col, layer });
    }
    i += inThisLayer;
  }

  // The candidate may only fit with the block turned a quarter turn. Transposing
  // here keeps every consumer (layout, drawio, STL) in one coordinate convention:
  // a is always x, b is always y.
  const transposed = positions.map((p) => (fit.swap
    ? { i: p.i, a: p.b, b: p.a, row: p.col, col: p.row, layer: p.layer }
    : p));

  return {
    ok: true,
    mode: fit.mode,
    rows: fit.swap ? fit.cols : fit.rows,
    cols: fit.swap ? fit.rows : fit.cols,
    layers: best.layers,
    perLayer: best.perLayer,
    sizeA: d,
    sizeB: d,
    pitch: d + gap,
    rowPitch: fit.mode === 'stagger' ? (d + gap) * SQRT3_2 : d + gap,
    bbox: { w: fit.swap ? fit.bh : fit.bw, h: fit.swap ? fit.bw : fit.bh, axis: h * best.layers + gapAxis * (best.layers - 1) },
    fillPct: round((n * Math.PI * d * d / 4) / (fit.bw * fit.bh) * 100, 1),
    cellArea: Math.PI * d * d / 4,
    positions: transposed,
    swapped: fit.swap,
  };
}

/**
 * Prismatic cells: they are clamped along their thickness, so the stack is a
 * 1-D problem along t. `perStack` cells share two end plates and through bolts.
 *
 * opts: { cell, count, areaW, areaH, mode:'upright'|'lying', gap,
 *         padMm, swellingPct, endPlateMm }
 */
function solvePrismatic(opts) {
  const c = opts.cell;
  const n = opts.count;
  const gap = opts.gap == null ? 1.0 : opts.gap;
  const pad = opts.padMm == null ? 1.0 : opts.padMm;
  const swell = (opts.swellingPct == null ? 2 : opts.swellingPct) / 100;
  const endPlate = opts.endPlateMm == null ? 6 : opts.endPlateMm;

  // Along the compression axis each cell takes its thickness plus pad plus its
  // own swelling allowance; the last cell does not get a pad.
  const pitchT = c.t * (1 + swell) + pad;
  const upright = opts.mode !== 'lying';
  // Footprint of one cell in plan view: upright -> w x t, lying -> w x h
  const faceW = c.w;
  const faceD = upright ? c.t : c.h;
  const stackAxisMax = upright ? opts.areaW : opts.areaH;

  const candidates = [];
  for (let perStack = 1; perStack <= n; perStack++) {
    const rows = Math.ceil(n / perStack);
    const stackLen = perStack * pitchT - pad;
    const totalT = stackLen + 2 * endPlate;
    const totalR = rows * (faceW + gap) - gap;
    for (const swap of [false, true]) {
      const w = swap ? totalR : totalT;
      const h = swap ? totalT : totalR;
      if (w <= opts.areaW + 1e-6 && h <= opts.areaH + 1e-6) {
        candidates.push({ perStack, rows, stackLen, totalT, totalR, swap, w, h });
      }
    }
  }
  if (!candidates.length) {
    // Report the closest miss so the user knows how much room is missing.
    const perStack = Math.min(n, Math.max(1, Math.floor((opts.areaW - 2 * endPlate + pad) / pitchT)));
    const rows = Math.ceil(n / Math.max(1, perStack));
    return {
      ok: false,
      reason: 'transverse',
      detail: 'Prismatic stack sa nezmestí: pri ' + perStack + ' článkoch v stohu treba ' +
        round(perStack * pitchT - pad + 2 * endPlate, 1) + ' mm v smere hrúbky a ' +
        round(rows * (faceW + gap) - gap, 1) + ' mm v smere šírky.',
      nearest: { perStack, rows },
    };
  }
  // Fewer stacks = fewer end plates and fewer bolts; take the smallest total block.
  candidates.sort((a, b) => (a.w * a.h) - (b.w * b.h) || b.perStack - a.perStack);
  const pick = candidates[0];

  const positions = [];
  let i = 0;
  for (let r = 0; r < pick.rows; r++) {
    const inRow = Math.min(pick.perStack, n - i);
    for (let k = 0; k < inRow; k++) {
      const alongT = endPlate + k * pitchT;
      const alongW = r * (faceW + gap);
      positions.push({
        i: i + k,
        a: pick.swap ? alongW : alongT,
        b: pick.swap ? alongT : alongW,
        row: r,
        col: k,
        layer: 0,
      });
    }
    i += inRow;
  }

  return {
    ok: true,
    mode: 'stack',
    rows: pick.swap ? pick.perStack : pick.rows,
    cols: pick.swap ? pick.rows : pick.perStack,
    stacks: pick.rows,
    perStack: pick.perStack,
    layers: 1,
    sizeA: pick.swap ? faceW : faceD,
    sizeB: pick.swap ? faceD : faceW,
    pitch: pitchT,
    pitchW: faceW + gap,
    bbox: { w: pick.w, h: pick.h, axis: upright ? c.h : c.t },
    fillPct: round((n * c.w * c.t) / (pick.w * pick.h) * 100, 1),
    stackLen: pick.stackLen,
    totalT: pick.totalT,
    endPlate,
    positions,
    swapped: pick.swap,
    faceD,
  };
}

/** Capacity comparison for the report: how many cells fit in the same area. */
function capacity(areaW, areaH, d, gap) {
  const p = d + gap;
  const rect = Math.floor((areaW + gap) / p) * Math.floor((areaH + gap) / p);
  const q = p * SQRT3_2;
  // Staggered: columns are packed at p, rows at q, every second row shifted by p/2.
  const colsPerRow = Math.floor((areaW - p / 2 + gap) / p);
  const rows = Math.floor((areaH - d) / q) + 1;
  let stag = 0;
  for (let r = 0; r < rows; r++) {
    stag += Math.floor((areaW + gap - (r % 2 ? p / 2 : 0)) / p);
  }
  return { rect, stagger: stag, colsPerRow, rows };
}

module.exports = { fitCircles, solveCylinders, solvePrismatic, capacity, rowLengths };
