'use strict';
/**
 * Turns a spec into a placed 3-D layout: where every cell sits, where the BMS,
 * balancer, display, switch and connector go, how the holder plates are cut and
 * what is left over.
 *
 * Coordinate system (all millimetres, origin at the inner bottom-left-front
 * corner of the envelope):
 *   x -> envelope width, y -> envelope height, z -> envelope depth
 * Cell records carry their centre (x,y,z) plus the axis they stand along, so the
 * draw.io views and the STL builder never have to re-derive the orientation.
 */

const { round, MATERIALS } = require('./spec.cjs');
const { solveCylinders, solvePrismatic, capacity } = require('./packing.cjs');

const ROLE_ORDER = ['bms', 'balancer', 'dc-dc', 'fuse', 'connector', 'switch', 'display', 'heater', 'sensor', 'other'];

const BOLTS = {
  'M2.5': { d: 2.5, clr: 2.9, head: 5 },
  M3: { d: 3, clr: 3.4, head: 5.5 },
  M4: { d: 4, clr: 4.5, head: 7 },
  M5: { d: 5, clr: 5.5, head: 8.5 },
  M6: { d: 6, clr: 6.6, head: 10 },
  M8: { d: 8, clr: 9.0, head: 13 },
};

/** Ring of material around the cell block: it has to hold the through bolts. */
function holderBorder(s) {
  const bolt = BOLTS[(s.fasteners && s.fasteners.bolt) || 'M4'] || BOLTS.M4;
  return Math.max(3.5, bolt.clr / 2 + 1.8);
}

function buildLayout(spec) {
  const s = spec;
  const cell = s._resolvedCell;
  const count = s._cellCount;
  const W = s.envelope.width;
  const H = s.envelope.height;
  const D = s.envelope.depth;
  const tol = s.envelope.tolerance || 0;

  const usable = subtractReserved(W, H, s.envelope.reserved || []);

  // Pockets need a wall between them, so the air gap sets a floor on the pitch.
  // Asking for 0.6 mm between cans and 0.3 mm pocket clearance would leave a
  // zero-width web - which makes the boolean mesh non-manifold and the part
  // unprintable. Raise the pitch instead of silently shipping a broken holder.
  const pocketClip = cell.format === 'cylindrical' && s.holder.enabled ? (s.holder.pocketClearance || 0.3) : 0;
  const webMin = Math.max(0.8, Number(s.holder.columnGapMm) || 1.0);
  const requestedGap = Number(s.cells.gapMm) || 0;
  const gapEff = pocketClip > 0 ? Math.max(requestedGap, 2 * pocketClip + webMin) : requestedGap;
  const gapAdjusted = gapEff > requestedGap + 1e-9;
  // Pitches and pockets are built from the maximum the datasheet guarantees, not
  // from the size-class name: a 21700 can be 21.7 mm across.
  const foot = cell.dMax || cell.d;

  const orientation = pickOrientation(s, cell, count, usable, gapEff, foot);
  if (!orientation.ok) return { ok: false, error: orientation };
  const plan = orientation.plan;
  const axis = orientation.axis;

  const holderT = s.holder.enabled && cell.format === 'cylindrical' ? (s.holder.plateThickness || 3) : 0;
  const floorT = Math.max(0.5, Number(s.holder.floorMm) || 0.8);
  const pocketDepth = cell.format === 'cylindrical' ? Math.max(0.4, holderT - floorT) : 0;

  // Where the cell block sits inside the usable area. Reserved strips on a side
  // push the block to the opposite edge so that strip stays one usable piece.
  const align = alignmentFor(s.envelope.reserved || []);
  const blockW = plan.bbox.w;
  const blockH = plan.bbox.h;
  const blockX = align.right ? usable.x + usable.w - blockW : align.left ? usable.x : usable.x + (usable.w - blockW) / 2;
  const blockY = align.top ? usable.y + usable.h - blockH : align.bottom ? usable.y : usable.y + (usable.h - blockH) / 2;

  const cells = [];
  const axisPitch = (cell.hMax || cell.h) + gapEff;
  const sizeA = plan.sizeA != null ? plan.sizeA : cell.d;
  const sizeB = plan.sizeB != null ? plan.sizeB : cell.d;
  for (const p of plan.positions) {
    const a = p.a;
    const b = p.b;
    const layer = p.layer || 0;
    let x;
    let y;
    let z;
    if (axis === 'z') {
      x = blockX + a + sizeA / 2;
      y = blockY + b + sizeB / 2;
      z = holderT - pocketDepth + layer * axisPitch + cell.h / 2;
    } else {
      // axis 'x': the transverse plane is (y,z)
      y = blockX + a + sizeA / 2;
      z = blockY + b + sizeB / 2;
      x = holderT - pocketDepth + layer * axisPitch + (cell.hMax || cell.h) / 2;
    }
    cells.push({ i: p.i, x: round(x, 2), y: round(y, 2), z: round(z, 2), row: p.row, col: p.col, layer });
  }

  const block = axis === 'z'
    ? { x: blockX, y: blockY, w: blockW, h: blockH, z0: holderT - pocketDepth, z1: holderT - pocketDepth + (cell.hMax || cell.h) * plan.layers + gapEff * (plan.layers - 1) }
    : { x: holderT - pocketDepth, y: blockX, w: (cell.hMax || cell.h) * plan.layers + gapEff * (plan.layers - 1), h: blockH, z0: blockY, z1: blockY + blockW };

  // Plan-view rectangle of the cell block (x/y), used for component placement.
  const planBlock = axis === 'z'
    ? { x: blockX, y: blockY, w: blockW, h: blockH }
    : { x: block.x, y: blockY, w: block.w, h: blockW };

  const components = placeComponents(s, planBlock, usable, axis, block);
  s._cellsForBolts = cells;
  const fasteners = buildFasteners(s, planBlock, axis, gapEff);
  s._cellsForBolts = null;
  const holder = buildHolder(s, cell, plan, axis, planBlock, holderT, pocketDepth, tol, gapEff, fasteners);
  const vents = buildVents(s, count, planBlock);

  const freeArea = round(usable.w * usable.h - planBlock.w * planBlock.h -
    components.reduce((a, c) => a + (c.face === 'top' ? 0 : c.w * c.d), 0), 1);

  return {
    ok: true,
    orientation: { axis, label: axis === 'z' ? 'upright' : 'lying', chosen: orientation.chosen },
    plan,
    usable,
    block,
    planBlock,
    cells,
    components,
    holder,
    fasteners,
    vents,
    freeArea,
    gapEff,
    gapAdjusted,
    capacity: cell.format === 'cylindrical' ? capacity(usable.w, usable.h, foot, gapEff) : null,
    alternatives: orientation.alternatives || [],
  };
}

function subtractReserved(W, H, reserved) {
  let x0 = 0;
  let y0 = 0;
  let x1 = W;
  let y1 = H;
  for (const r of reserved) {
    if (!r || typeof r !== 'object') continue;
    const w = Number(r.width);
    if (!isFinite(w) || w <= 0) continue;
    if (r.side === 'left') x0 = Math.max(x0, w);
    else if (r.side === 'right') x1 = Math.min(x1, W - w);
    else if (r.side === 'bottom') y0 = Math.max(y0, w);
    else if (r.side === 'top') y1 = Math.min(y1, H - w);
  }
  return { x: round(x0, 2), y: round(y0, 2), w: round(Math.max(0, x1 - x0), 2), h: round(Math.max(0, y1 - y0), 2) };
}

function alignmentFor(reserved) {
  const out = { left: false, right: false, top: false, bottom: false };
  for (const r of reserved || []) {
    if (!r || !r.side) continue;
    if (r.side === 'left') out.left = true;
    if (r.side === 'right') out.right = true;
    if (r.side === 'top') out.top = true;
    if (r.side === 'bottom') out.bottom = true;
  }
  return out;
}

/**
 * Try upright and lying, keep every candidate that fits, and prefer upright:
 * it needs one holder pair instead of one pair per layer and keeps the busbars
 * on a single face.
 */
function pickOrientation(s, cell, count, usable, gapEff, foot) {
  if (!count || !usable.w || !usable.h) {
    return { ok: false, code: 'NO_AREA', message: 'Po odčítaní rezervovaných pásov nezostal žiadny priestor pre články.' };
  }
  const requested = s.cells.orientation || 'auto';
  const attempts = [];
  const order = requested === 'auto' ? ['upright', 'lying'] : [requested];
  const busbarSpace = Math.max(0, (s.busbar.thicknessMm || 0.2) + 1.2);

  for (const want of order) {
    const axis = want === 'upright' ? 'z' : 'x';
    let plan;
    let extras;
    if (cell.format === 'cylindrical') {
      const plate = s.holder.enabled ? (s.holder.plateThickness || 3) : 0;
      // The holder needs a border for the through bolts; cells get the rest.
      const border = holderBorder(s);
      extras = axis === 'z' ? 2 * plate + busbarSpace : 2 * plate;
      const transverseW = Math.max(1, usable.w - 2 * border);
      const transverseH = Math.max(1, usable.h - 2 * border);
      plan = axis === 'z'
        ? solveCylinders({
          cell, diameter: foot, count, transverseW, transverseH: transverseH,
          axisLength: s.envelope.depth, axisExtras: extras,
          gap: gapEff, mode: s.cells.packing || 'auto',
        })
        : solveCylinders({
          cell, diameter: foot, count, transverseW: transverseH, transverseH: s.envelope.depth,
          axisLength: transverseW, axisExtras: extras,
          gap: gapEff, mode: s.cells.packing || 'auto',
          maxLayers: 1,
        });
    } else {
      extras = 0;
      plan = solvePrismatic({
        cell, count, areaW: usable.w, areaH: usable.h,
        mode: axis === 'z' ? 'upright' : 'lying',
        gap: gapEff, padMm: s.prismaticClamp.padMm,
        swellingPct: s.prismaticClamp.swellingPct, endPlateMm: s.prismaticClamp.endPlateMm,
      });
      if (plan.ok && axis === 'z') {
        // Stack stands upright: depth must hold cell height + busbar + terminals.
        const need = cell.h + (s.busbar.thicknessMm || 0.2) + 2;
        if (need > s.envelope.depth) {
          plan = { ok: false, reason: 'depth', detail: 'Hĺbka ' + s.envelope.depth + ' mm je primalá pre ' + round(need, 1) + ' mm.' };
        }
      }
    }
    attempts.push({ axis, ok: plan.ok, plan, detail: plan.ok ? null : plan.detail });
    if (plan.ok) {
      return { ok: true, axis, plan, chosen: want, alternatives: attempts };
    }
  }
  return {
    ok: false,
    code: 'NO_FIT',
    message: attempts.map((a) => (a.detail || a.axis)).join(' / '),
    attempts,
  };
}

/* ------------------------------------------------------------------ */
/* Component placement                                                 */
/* ------------------------------------------------------------------ */

function placeComponents(s, block, usable, axis, block3d) {
  const list = (s.components || []).map((c, idx) => normalizeComponent(c, idx)).filter(Boolean);
  if (!list.length) return [];

  const keep = 1.5;
  const spaceAbove = axis === 'z' ? s.envelope.depth - block3d.z1 - (s.envelope.tolerance || 0) : s.envelope.depth - block3d.z1 - (s.envelope.tolerance || 0);
  list.sort((a, b) => {
    const ra = ROLE_ORDER.indexOf(a.role);
    const rb = ROLE_ORDER.indexOf(b.role);
    if (ra !== rb) return ra - rb;
    return (b.w * b.h) - (a.w * a.h);
  });

  // Candidate regions, best first: declared reserved strips, then the margins
  // around the cell block, then whatever is left of the usable area.
  const regions = [];
  for (const r of s.envelope.reserved || []) {
    if (!r || !r.side) continue;
    const width = Number(r.width);
    if (!isFinite(width) || width <= 0) continue;
    const rect = r.side === 'left' ? { x: 0, y: 0, w: width, h: s.envelope.height }
      : r.side === 'right' ? { x: s.envelope.width - width, y: 0, w: width, h: s.envelope.height }
        : r.side === 'bottom' ? { x: 0, y: 0, w: s.envelope.width, h: width }
          : { x: 0, y: s.envelope.height - width, w: s.envelope.width, h: width };
    regions.push(makeShelf(rect, r.label || 'reserved ' + r.side));
  }
  const margins = [
    { rect: { x: usable.x, y: usable.y + block.h, w: usable.w, h: usable.y + usable.h - (block.y + block.h) }, name: 'top margin' },
    { rect: { x: usable.x, y: usable.y, w: usable.w, h: block.y - usable.y }, name: 'bottom margin' },
    { rect: { x: usable.x, y: usable.y, w: block.x - usable.x, h: usable.h }, name: 'left margin' },
    { rect: { x: block.x + block.w, y: usable.y, w: usable.x + usable.w - (block.x + block.w), h: usable.h }, name: 'right margin' },
  ];
  for (const m of margins) if (m.rect.w > 1 && m.rect.h > 1) regions.push(makeShelf(m.rect, m.name));

  const placed = [];
  for (const c of list) {
    const record = Object.assign({}, c);

    if (c.placement === 'fixed') {
      record.face = c.face || 'side';
      record.x = c.x;
      record.y = c.y;
      record.z = c.z != null ? c.z : (record.face === 'top' ? block3d.z1 + keep : 0);
      placed.push(record);
      continue;
    }

    let face = c.face;
    if (!face || face === 'auto') {
      // Connectors, switches and displays have to be reachable from outside, so
      // they prefer the wall. Everything else prefers the space above the cells.
      const edgeRole = c.role === 'connector' || c.role === 'switch' || c.role === 'display';
      face = edgeRole ? 'side' : (spaceAbove >= c.h + keep ? 'top' : 'side');
    }
    record.face = face;

    if (face === 'top') {
      // Sits above the cells: position over the block, no plan collision.
      record.x = round(block.x + Math.max(0, (block.w - c.w) / 2), 2);
      record.y = round(block.y + Math.max(0, (block.h - c.d) / 2), 2);
      record.z = round(block3d.z1 + keep, 2);
      placed.push(record);
      continue;
    }

    // Try the part as given, then turned a quarter turn: a 60 x 25 connector fits
    // a 38 mm strip only one of those ways.
    let fit = null;
    let rotated = false;
    for (const region of regions) {
      fit = region.take(c.w + 2 * c.keepout, c.d + 2 * c.keepout, keep);
      if (fit) break;
      fit = region.take(c.d + 2 * c.keepout, c.w + 2 * c.keepout, keep);
      if (fit) { rotated = true; break; }
    }
    if (!fit) {
      // No room beside the cells. Before calling it impossible, try above them:
      // a connector that cannot reach a wall can still sit on the stack.
      const topZ = block3d.z1 + keep;
      if (topZ + c.h <= s.envelope.depth + 0.01) {
        record.face = 'top';
        record.x = round(block.x + Math.max(0, (block.w - c.w) / 2), 2);
        record.y = round(block.y + Math.max(0, (block.h - c.d) / 2), 2);
        record.z = round(topZ, 2);
        record.movedFromSide = true;
        placed.push(record);
        continue;
      }
      // Genuinely does not fit: report it rather than shrink the part.
      record.face = 'top';
      record.x = round(block.x, 2);
      record.y = round(block.y, 2);
      record.z = round(topZ, 2);
      record.noRoom = true;
      placed.push(record);
      continue;
    }
    record.rotated = rotated;
    if (rotated) {
      const swap = record.w;
      record.w = record.d;
      record.d = swap;
    }
    record.x = round(fit.x + c.keepout, 2);
    record.y = round(fit.y + c.keepout, 2);
    record.z = 0;
    record.region = fit.region;
    placed.push(record);
  }
  return placed;
}

function makeShelf(rect, name) {
  const shelf = {
    x: rect.x, y: rect.y, w: rect.w, h: rect.h,
    cursorX: rect.x, cursorY: rect.y, rowH: 0, name,
    take(w, h, keep) {
      if (w > this.w + 1e-6) return null;
      if (h > this.h + 1e-6) return null;
      // Next item on the current shelf row.
      if (this.cursorX + w <= this.x + this.w + 1e-6 && (this.rowH === 0 || h <= this.rowH + 1e-6)) {
        const slot = { x: this.cursorX, y: this.cursorY, w, h, region: this.name };
        this.cursorX += w;
        this.rowH = Math.max(this.rowH, h);
        return slot;
      }
      // New row.
      const nextY = this.cursorY + this.rowH;
      if (nextY + h <= this.y + this.h + 1e-6) {
        this.cursorY = nextY;
        this.cursorX = this.x + w;
        this.rowH = h;
        return { x: this.x, y: nextY, w, h, region: this.name };
      }
      return null;
    },
  };
  return shelf;
}

/**
 * Component dimensions are a box: w along x, d along y (into the pack) and h
 * upward. For a wall part that means w x h is the face the user sees and d is how
 * far it sticks into the pack, which is the pair of numbers people actually have.
 */
function normalizeComponent(c, idx) {
  if (!c || typeof c !== 'object') return null;
  const w = Number(c.w != null ? c.w : c.width);
  const d = Number(c.d != null ? c.d : c.depth);
  const h = Number(c.h != null ? c.h : c.height);
  if (!isFinite(w) || !isFinite(d) || w <= 0 || d <= 0) return null;
  return {
    id: String(c.id || (c.role || 'part') + '-' + (idx + 1)),
    role: ROLE_ORDER.includes(c.role) ? c.role : 'other',
    label: c.label || c.role || 'component',
    w: round(w, 2),
    d: round(d, 2),
    h: isFinite(h) && h > 0 ? round(h, 2) : 10,
    currentA: c.currentA != null ? Number(c.currentA) : null,
    keepout: Math.max(0, Number(c.keepoutMm != null ? c.keepoutMm : 1.5) || 0),
    placement: c.placement === 'fixed' ? 'fixed' : 'auto',
    face: c.face || 'auto',
    x: c.x != null ? Number(c.x) : null,
    y: c.y != null ? Number(c.y) : null,
    z: c.z != null ? Number(c.z) : null,
  };
}

/* ------------------------------------------------------------------ */
/* Holder plates, fasteners, vents                                     */
/* ------------------------------------------------------------------ */

/**
 * Split a plate so every tile fits the print bed, with the cut placed in the
 * widest gap between pockets. A cut through the middle of a pocket destroys it,
 * so the cut is optimised rather than taken at plateLength / tiles.
 *
 * A staggered grid has no such gap: the two row phases interleave, so any
 * straight line crosses pockets. That is reported instead of hidden, because the
 * honest options are a square grid, a bigger bed, or a glued seam through the
 * pockets.
 */
function bestCut(centers, ideal, pocketR, lo, hi) {
  let best = ideal;
  let bestClear = -Infinity;
  const steps = 160;
  for (let k = 0; k <= steps; k++) {
    const x = lo + ((hi - lo) * k) / steps;
    let minD = Infinity;
    for (const c of centers) {
      const d = Math.abs(x - c);
      if (d < minD) minD = d;
    }
    const clear = minD - pocketR;
    if (clear > bestClear + 1e-9 ||
      (Math.abs(clear - bestClear) <= 1e-9 && Math.abs(x - ideal) < Math.abs(best - ideal))) {
      bestClear = clear;
      best = x;
    }
  }
  return { x: best, clearance: bestClear };
}

/**
 * Evenly spaced cuts, each snapped to the widest gap between pockets within half
 * a tile of its ideal place. Even spacing keeps tiles similar; the snap keeps the
 * cut out of a pocket whenever the grid allows it.
 */
function planCuts(centers, plateSize, pocketR, bed) {
  const n = Math.max(1, Math.ceil((plateSize - 0.5) / bed));
  if (n === 1 || !centers.length) return { cuts: [0, plateSize], minClearance: null, n };
  const cuts = [0];
  let minClearance = null;
  for (let k = 1; k < n; k++) {
    const ideal = (plateSize * k) / n;
    const half = plateSize / (2 * n);
    const lo = Math.max(cuts[cuts.length - 1] + 5, ideal - half);
    const hi = Math.min(plateSize - 5, ideal + half);
    const found = bestCut(centers, ideal, pocketR, lo, hi);
    const x = Math.max(cuts[cuts.length - 1] + 5, Math.min(plateSize - 5, found.x));
    cuts.push(x);
    if (minClearance == null || found.clearance < minClearance) minClearance = found.clearance;
  }
  cuts.push(plateSize);
  return { cuts, minClearance, n };
}

function buildHolder(s, cell, plan, axis, block, plateT, pocketDepth, tol, gapEff, fasteners) {
  if (!s.holder.enabled || cell.format !== 'cylindrical' || plateT <= 0) {
    return { enabled: false, plates: [], tiles: [], plateThickness: 0 };
  }
  const clip = Number(s.holder.pocketClearance) || 0.3;
  const pocketD = (cell.dMax || cell.d) + 2 * clip;
  const pocketR = pocketD / 2;
  const border = holderBorder(s);
  const plateW = plan.bbox.w + 2 * border;
  const plateH = plan.bbox.h + 2 * border;
  const bedW = s.holder.bedWidth || 220;
  const bedH = s.holder.bedHeight || 220;

  const holes = plan.positions.map((p) => ({
    x: round(border + p.a + (plan.sizeA != null ? plan.sizeA : cell.d) / 2, 2),
    y: round(border + p.b + (plan.sizeB != null ? plan.sizeB : cell.d) / 2, 2),
    d: round(pocketD, 2),
    kind: 'pocket',
    cell: p.i,
    layer: p.layer || 0,
  }));

  // Through bolts pass through this plate too, so the plate owns those holes. Keep
  // them here rather than re-deriving them in the CAD step: one list, one truth.
  for (const b of (fasteners && fasteners.positions) || []) {
    holes.push({
      x: round(b.x - block.x + border, 2),
      y: round(b.y - block.y + border, 2),
      d: round(fasteners.holeDiameter, 2),
      kind: 'bolt',
      cell: null,
      layer: 0,
    });
  }

  const xs = [...new Set(holes.map((h) => h.x))].sort((a, b) => a - b);
  const ys = [...new Set(holes.map((h) => h.y))].sort((a, b) => a - b);
  const xPlan = planCuts(xs, plateW, pocketR, bedW);
  const yPlan = planCuts(ys, plateH, pocketR, bedH);
  const xCuts = xPlan.cuts;
  const yCuts = yPlan.cuts;
  const tilesX = xCuts.length - 1;
  const tilesY = yCuts.length - 1;
  const cleanSplit = (xPlan.minClearance == null || xPlan.minClearance >= -1e-6) &&
    (yPlan.minClearance == null || yPlan.minClearance >= -1e-6);
  const minClearance = Math.min(
    xPlan.minClearance == null ? Infinity : xPlan.minClearance,
    yPlan.minClearance == null ? Infinity : yPlan.minClearance,
  );

  const plates = [];
  for (let layer = 0; layer < plan.layers; layer++) {
    const layerHoles = holes.filter((h) => h.layer === layer);
    plates.push({
      id: 'holder-bottom-' + (layer + 1),
      kind: layer === 0 ? 'bottom' : 'intermediate',
      z: 0,
      thickness: plateT,
      blind: layer === 0,
      pocketDepth: layer === 0 ? round(pocketDepth, 2) : null,
      w: round(plateW, 2),
      h: round(plateH, 2),
      holes: layerHoles.map((h) => ({ x: h.x, y: h.y, d: h.d, cell: h.cell, kind: h.kind })),
    });
    plates.push({
      id: 'holder-top-' + (layer + 1),
      kind: 'top',
      z: round((cell.hMax || cell.h) * (layer + 1) + gapEff * layer - (layer === plan.layers - 1 ? 0 : plateT), 2),
      thickness: plateT,
      blind: false,
      w: round(plateW, 2),
      h: round(plateH, 2),
      holes: layerHoles.map((h) => ({ x: h.x, y: h.y, d: h.d, cell: h.cell, kind: h.kind })),
    });
  }

  const tiles = [];
  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      const x0 = xCuts[tx];
      const y0 = yCuts[ty];
      const x1 = xCuts[tx + 1];
      const y1 = yCuts[ty + 1];
      for (const plate of plates) {
        tiles.push({
          plate: plate.id,
          tx, ty,
          x0: round(x0, 2),
          y0: round(y0, 2),
          w: round(x1 - x0, 2),
          h: round(y1 - y0, 2),
          thickness: plateT,
          holes: plate.holes.filter((h) => h.x > x0 - 0.01 && h.x < x1 + 0.01 && h.y > y0 - 0.01 && h.y < y1 + 0.01)
            .map((h) => ({ x: round(h.x - x0, 2), y: round(h.y - y0, 2), d: h.d, cell: h.cell, kind: h.kind })),
        });
      }
    }
  }
  const tileW = Math.max.apply(null, tiles.map((t) => t.w));
  const tileH = Math.max.apply(null, tiles.map((t) => t.h));

  return {
    enabled: true,
    axis,
    plateThickness: plateT,
    pocketClearance: clip,
    pocketD: round(pocketD, 2),
    pocketR: round(pocketR, 2),
    plateW: round(plateW, 2),
    plateH: round(plateH, 2),
    tilesX, tilesY,
    tileW: round(tileW, 2),
    tileH: round(tileH, 2),
    xCuts: xCuts.map((c) => round(c, 2)),
    yCuts: yCuts.map((c) => round(c, 2)),
    cleanSplit,
    minCutClearance: minClearance === Infinity ? null : round(minClearance, 2),
    splittable: tilesX === 1 && tilesY === 1,
    plates,
    tiles,
    borderMm: border,
    floorMm: round(plateT - pocketDepth, 2),
  };
}

function buildFasteners(s, block, axis, gapEff) {
  const bolt = s.fasteners.bolt || 'M4';
  const b = BOLTS[bolt] || BOLTS.M4;
  const border = s.holder.enabled ? holderBorder(s) : 2.0;
  const cellD = s._resolvedCell.d;
  const keep = cellD / 2 + b.clr / 2 + 1.0;
  const pitch = cellD + (Number(gapEff) || 0);

  // Candidate holes: the four corners of the cell block, then the gaps between
  // columns and rows along the edges. Anything that would cut a cell pocket is
  // dropped rather than silently moved, so the count is always honest.
  const corners = [
    { x: block.x, y: block.y }, { x: block.x + block.w, y: block.y },
    { x: block.x, y: block.y + block.h }, { x: block.x + block.w, y: block.y + block.h },
  ];
  const edge = [];
  for (let k = 1; k * pitch < block.w - 1; k++) {
    edge.push({ x: block.x + k * pitch, y: block.y });
    edge.push({ x: block.x + k * pitch, y: block.y + block.h });
  }
  for (let k = 1; k * pitch < block.h - 1; k++) {
    edge.push({ x: block.x, y: block.y + k * pitch });
    edge.push({ x: block.x + block.w, y: block.y + k * pitch });
  }

  const cells = s._cellsForBolts || [];
  const clear = (p) => cells.every((c) => Math.hypot(p.x - c.x, p.y - c.y) >= keep);
  const positions = [];
  for (const p of corners) {
    if (clear(p)) positions.push({ x: round(p.x, 2), y: round(p.y, 2) });
  }
  for (const p of edge) {
    if (positions.length >= 12) break;
    if (clear(p)) positions.push({ x: round(p.x, 2), y: round(p.y, 2) });
  }

  return {
    bolt,
    holeDiameter: b.clr,
    boltDiameter: b.d,
    headDiameter: b.head,
    count: positions.length,
    positions,
    holderInset: round(border, 2),
    rejected: corners.length + edge.length - positions.length,
  };
}

function buildVents(s, count, block) {
  if (!s.vents || !s.vents.enabled) return { enabled: false, holes: [], requiredArea: 0, providedArea: 0 };
  const perCell = s.vents.areaPerCellMm2 || 60;
  const required = round(count * perCell, 0);
  const dia = 6;
  const holeArea = Math.PI * dia * dia / 4;
  const countNeeded = Math.ceil(required / holeArea);
  // Spread the holes over the top face in a grid inside the side walls.
  const inset = 12;
  const usableW = Math.max(10, s.envelope.width - 2 * inset);
  const usableH = Math.max(10, s.envelope.height - 2 * inset);
  const spacing = dia + 6;
  const cols = Math.max(1, Math.min(countNeeded, Math.floor(usableW / spacing) + 1));
  const rows = Math.max(1, Math.ceil(countNeeded / cols));
  const dx = cols > 1 ? (usableW - dia) / (cols - 1) : 0;
  const dy = rows > 1 ? (usableH - dia) / (rows - 1) : 0;
  const holes = [];
  let made = 0;
  for (let r = 0; r < rows && made < countNeeded; r++) {
    for (let c = 0; c < cols && made < countNeeded; c++) {
      holes.push({ x: round(inset + dia / 2 + c * dx, 2), y: round(inset + dia / 2 + r * dy, 2), d: dia });
      made++;
    }
  }
  return {
    enabled: true,
    membrane: Boolean(s.vents.membrane),
    requiredArea: required,
    providedArea: round(made * holeArea, 0),
    holes,
    diameter: dia,
  };
}

module.exports = { buildLayout, ROLE_ORDER };
