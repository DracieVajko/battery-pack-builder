'use strict';
/**
 * Series/parallel grouping, polarity, busbar lengths and cable runs.
 *
 * Two things matter here and both are easy to get wrong on paper:
 *
 * 1. A group is `parallel` cells joined on BOTH faces (one strip on the + face,
 *    one on the - face). A series link joins the + of group g to the - of group
 *    g+1. With every cell the same way up, both ends of that link are on
 *    opposite faces, so the strip has to wrap around the block. Alternating the
 *    cell polarity group by group puts + and - next to each other on one face,
 *    which is why most cylindrical packs do that.
 *
 * 2. The order in which cells are walked decides how long the series chain is.
 *    A row-snake is usually close to optimal, but not always - so several
 *    traversals are evaluated and the shortest one is kept.
 */

const { round } = require('./spec.cjs');

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, (a.z || 0) - (b.z || 0));
}

/** Cost of a chain over the given cell order, chunked into groups. */
function evaluateOrder(order, cells, P, S) {
  const groups = [];
  let i = 0;
  for (let g = 0; g < S; g++) {
    const take = Math.min(P, order.length - i);
    if (take <= 0) break;
    groups.push(order.slice(i, i + take));
    i += take;
  }
  let withinTotal = 0;
  const within = [];
  for (const g of groups) {
    const len = mstLength(g);
    within.push(round(len, 1));
    withinTotal += len;
  }
  let seriesTotal = 0;
  const series = [];
  for (let g = 0; g + 1 < groups.length; g++) {
    const link = nearestPair(groups[g], groups[g + 1]);
    series.push(link);
    seriesTotal += link.length;
  }
  return { groups, within, withinTotal, series, seriesTotal, total: withinTotal + seriesTotal };
}

function mstLength(nodes) {
  if (nodes.length < 2) return 0;
  const used = [nodes[0]];
  const rest = nodes.slice(1);
  let total = 0;
  while (rest.length) {
    let best = null;
    for (let r = 0; r < rest.length; r++) {
      for (const u of used) {
        const d = dist(rest[r], u);
        if (!best || d < best.d) best = { d, r };
      }
    }
    total += best.d;
    used.push(rest[best.r]);
    rest.splice(best.r, 1);
  }
  return total;
}

function nearestPair(a, b) {
  let best = null;
  for (const p of a) {
    for (const q of b) {
      const d = dist(p, q);
      if (!best || d < best.length) best = { length: d, from: p.i, to: q.i };
    }
  }
  return best || { length: 0, from: null, to: null };
}

/** Candidate traversals of the placed cells. */
function candidateOrders(cells) {
  const rows = [...new Set(cells.map((c) => c.row))].sort((a, b) => a - b);
  const cols = [...new Set(cells.map((c) => c.col))].sort((a, b) => a - b);
  const by = new Map(cells.map((c) => [c.row + ':' + c.col + ':' + (c.layer || 0), c]));
  const at = (r, c, l) => by.get(r + ':' + c + ':' + (l || 0));
  const layers = [...new Set(cells.map((c) => c.layer || 0))].sort((a, b) => a - b);
  const orders = [];

  const rowSnake = [];
  for (const l of layers) {
    rows.forEach((r, idx) => {
      const seq = idx % 2 === 0 ? cols : cols.slice().reverse();
      for (const c of seq) { const cell = at(r, c, l); if (cell) rowSnake.push(cell); }
    });
  }
  orders.push({ name: 'row-snake', cells: rowSnake });

  const colSnake = [];
  for (const l of layers) {
    cols.forEach((c, idx) => {
      const seq = idx % 2 === 0 ? rows : rows.slice().reverse();
      for (const r of seq) { const cell = at(r, c, l); if (cell) colSnake.push(cell); }
    });
  }
  orders.push({ name: 'column-snake', cells: colSnake });

  const rowMajor = [];
  const colMajor = [];
  for (const l of layers) {
    for (const r of rows) for (const c of cols) { const cell = at(r, c, l); if (cell) rowMajor.push(cell); }
    for (const c of cols) for (const r of rows) { const cell = at(r, c, l); if (cell) colMajor.push(cell); }
  }
  orders.push({ name: 'row-major', cells: rowMajor });
  orders.push({ name: 'column-major', cells: colMajor });

  return orders.filter((o) => o.cells.length === cells.length);
}

function solveWiring(spec, layout) {
  const S = Math.round(spec.cells.series);
  const P = Math.round(spec.cells.parallel);
  const cells = layout.cells;
  const pattern = spec._resolvedCell.format !== 'cylindrical'
    ? 'both-terminals-on-top'
    : (spec.cells.polarityPattern === 'same' ? 'same' : 'alternate');

  const orders = candidateOrders(cells);
  const scored = orders.map((o) => {
    const ev = evaluateOrder(o.cells, cells, P, S);
    return Object.assign({ name: o.name, order: o.cells }, ev);
  }).sort((a, b) => a.total - b.total);

  const best = scored[0];
  if (!best) return { ok: false, message: 'Nepodarilo sa zoradiť články do skupín.' };

  const groups = best.groups.map((members, g) => {
    const polarity = pattern === 'alternate' ? (g % 2 === 0 ? 'up+' : 'up-')
      : pattern === 'same' ? 'up+'
        : 'top';
    const cx = members.reduce((a, c) => a + c.x, 0) / members.length;
    const cy = members.reduce((a, c) => a + c.y, 0) / members.length;
    return {
      index: g,
      label: 'S' + (g + 1),
      polarity,
      cells: members.map((c) => c.i),
      center: { x: round(cx, 2), y: round(cy, 2) },
      spanMm: round(spanOf(members), 1),
      busbarMm: round(mstLength(members) + 8, 1),
    };
  });

  // Stamp group index and polarity back onto the cells for the renderers.
  const byIndex = new Map(cells.map((c) => [c.i, c]));
  for (const g of groups) {
    for (const i of g.cells) {
      const c = byIndex.get(i);
      if (c) { c.group = g.index; c.polarity = g.polarity; }
    }
  }

  const I = Number(spec.electrical.loadCurrentA) || 0;
  const strip = { t: Number(spec.busbar.thicknessMm) || 0.2, w: Number(spec.busbar.widthMm) || 8, n: Math.max(1, Number(spec.busbar.layers) || 1) };
  const stripArea = strip.t * strip.w * strip.n;
  const stripA = stripArea * (Number(spec.busbar.currentDensityAPerMm2) || 5);

  const parallelLength = groups.reduce((a, g) => a + g.busbarMm * (pattern === 'alternate' ? 1 : 1), 0);
  const seriesLength = best.series.reduce((a, l) => a + l.length, 0);
  // With same-polarity cells every series link has to bridge the block edge.
  const wrapExtra = pattern === 'same' ? 2 * (layout.block.z1 - layout.block.z0) : 0;
  const seriesLengthTotal = seriesLength + best.series.length * wrapExtra;

  const leadLength = balanceLeads(spec, layout, groups);
  const mainLength = mainCableLength(spec, layout, groups);

  const busbarCheck = checkStrip(stripArea, stripA, I);

  return {
    ok: true,
    pattern,
    ordering: best.name,
    alternatives: scored.map((o) => ({ name: o.name, totalMm: round(o.total, 1) })),
    groups,
    series: best.series.map((l) => ({ from: l.from, to: l.to, lengthMm: round(l.length + wrapExtra, 1) })),
    parallel: groups.map((g) => ({ group: g.index, lengthMm: g.busbarMm })),
    busbar: {
      cuts: stripCuts(groups, best.series, spec),
      material: spec.busbar.material,
      sectionMm2: round(stripArea, 3),
      layers: strip.n,
      ratingA: round(stripA, 1),
      parallelLengthMm: round(parallelLength, 1),
      seriesLengthMm: round(seriesLengthTotal, 1),
      totalLengthMm: round(parallelLength + seriesLengthTotal, 0),
      wrapExtraPerLinkMm: round(wrapExtra, 1),
      welds: cells.length * 2 * 3,
    },
    cables: {
      balanceMm: round(leadLength, 0),
      mainMm: round(mainLength, 0),
      balanceMs: round(leadLength / 1000, 2),
      mainMs: round(mainLength / 1000, 2),
      balanceAreaMm2: Number(spec.electrical.balanceWireMm2) || 0.22,
      mainAreaMm2: Number(spec.electrical.mainWireMm2) || round(Math.max(0.75, I / 6), 2),
      currentA: I,
      busbarCheck,
    },
  };
}

/**
 * Cut list for the strips: every parallel group needs one strip per face, every
 * series link one short bridge. Lengths include the cell radius at each end so the
 * strip actually reaches the weld surface; a fitter trims the rest.
 */
function stripCuts(groups, series, spec) {
  const cell = spec._resolvedCell;
  const pocket = (cell.dMax || cell.d) + 2 * (Number(spec.holder && spec.holder.pocketClearance) || 0.3);
  const byIndex = new Map();
  for (const g of groups) byIndex.set(g.index, g);
  const cuts = [];
  for (const g of groups) {
    // The strip follows the shortest path that touches every cell in the group,
    // plus a radius at each end so it actually lands on the weld surface.
    cuts.push({
      kind: 'parallel', group: g.label,
      lengthMm: round(g.busbarMm - 8 + pocket + 4, 0),
      widthMm: Number(spec.busbar.widthMm) || 8,
      qty: 2,
      note: 'jedna na + strane, jedna na - strane',
    });
  }
  for (const link of series) {
    cuts.push({
      kind: 'series', group: link.from + '→' + link.to,
      lengthMm: round(link.length + pocket + 2, 0),
      widthMm: Number(spec.busbar.widthMm) || 8,
      qty: 1,
      note: null,
    });
  }
  return cuts;
}

function spanOf(members) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const m of members) {
    minX = Math.min(minX, m.x); maxX = Math.max(maxX, m.x);
    minY = Math.min(minY, m.y); maxY = Math.max(maxY, m.y);
  }
  const w = maxX - minX;
  const h = maxY - minY;
  return Math.max(w, h, Math.min(w, h) * 1.6);
}

/** One balance lead per series group, run from the BMS to the group centre. */
function balanceLeads(spec, layout, groups) {
  const bms = (layout.components || []).find((c) => c.role === 'bms');
  if (!bms || !groups.length) {
    // No BMS placed yet: estimate from the block corner, still a real number.
    const anchor = { x: layout.block.x, y: layout.block.y };
    return groups.reduce((a, g) => a + manhattan(anchor, g.center) * 1.25, 0);
  }
  const anchor = { x: bms.x + bms.w / 2, y: bms.y + bms.h / 2 };
  return groups.reduce((a, g) => a + manhattan(anchor, g.center) * 1.25, 0);
}

function mainCableLength(spec, layout, groups) {
  const bms = (layout.components || []).find((c) => c.role === 'bms');
  const conn = (layout.components || []).find((c) => c.role === 'connector');
  const first = groups[0];
  const last = groups[groups.length - 1];
  if (!first || !last) return 0;
  const bmsPt = bms ? { x: bms.x + bms.w / 2, y: bms.y + bms.h / 2 } : { x: layout.block.x, y: layout.block.y };
  const connPt = conn ? { x: conn.x + conn.w / 2, y: conn.y + conn.h / 2 } : { x: 0, y: 0 };
  // B+ from the last group to the connector, P- from the BMS to the connector.
  const plus = manhattan(last.center, connPt) * 1.35;
  const minus = manhattan(bmsPt, connPt) * 1.25;
  return plus + minus + 150; // ~150 mm of slack and fuse holder routing
}

function manhattan(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function checkStrip(sectionMm2, ratingA, loadA) {
  if (!loadA) return { ok: true, note: 'Odber nie je zadaný, prierez sa nekontroloval.' };
  if (ratingA >= loadA) {
    return { ok: true, note: 'Prierez ' + round(sectionMm2, 2) + ' mm² unesie ~' + round(ratingA, 1) + ' A, odber ' + loadA + ' A.' };
  }
  return {
    ok: false,
    neededMm2: round(loadA / 5, 2),
    note: 'Prierez ' + round(sectionMm2, 2) + ' mm² unesie ~' + round(ratingA, 1) + ' A, ale odber je ' + loadA +
      ' A. Treba ' + round(loadA / 5, 2) + ' mm²: širší/hrubší pás, dve vrstvy (busbar.layers) alebo meď.',
  };
}

module.exports = { solveWiring, mstLength, evaluateOrder, candidateOrders, manhattan };
