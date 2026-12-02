#!/usr/bin/env node
/**
 * Tests for cell matching.
 *
 * The search in matching.cjs was rewritten three times because incremental
 * bookkeeping kept going stale and silently turned it off: it reported "no improving
 * swap" while a brute force found one. So the central test here does not trust the
 * search at all - it recomputes the objective with an independent implementation and
 * asserts the search reached at least as good a state as the best single swap it
 * could have taken.
 *
 *   node tests/matching.mjs
 */

import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const M = require(path.join(path.resolve(here, '..'), 'node', 'engine', 'matching.cjs'));

let passed = 0;
const failures = [];
function ok(cond, label, detail) {
  if (cond) { passed++; console.log('  ok   ' + label); }
  else { failures.push(label + (detail ? ' — ' + detail : '')); console.log('  FAIL ' + label + (detail ? ' — ' + detail : '')); }
}
function eq(a, b, label) {
  ok(a === b, label, 'got ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b));
}

/* deterministic pseudo-random so a failure is reproducible */
function makeRandom(seedValue) {
  let s = seedValue;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

function makeCells(n, seedValue, sorted) {
  const rnd = makeRandom(seedValue);
  const cells = [];
  for (let i = 0; i < n; i++) {
    cells.push({
      id: 'C' + (i + 1),
      capacity: Math.round(2800 + rnd() * 320),
      ir: Math.round((19 + rnd() * 10) * 10) / 10,
    });
  }
  if (sorted) cells.sort((a, b) => b.capacity - a.capacity);
  return cells;
}

/* ------------------------------------------------------------------ */
/* an independent objective, written from the definition               */
/* ------------------------------------------------------------------ */

const W = { capacity: 2, ir: 1, withinCapacity: 1, withinIr: 0.15 };

function independentCost(slots, cells) {
  const caps = slots.map((g) => g.reduce((a, k) => a + cells[k].capacity, 0));
  const irs = slots.map((g) => 1 / g.reduce((a, k) => a + 1 / cells[k].ir, 0));
  const capMean = caps.reduce((a, b) => a + b, 0) / caps.length;
  const irMean = irs.reduce((a, b) => a + b, 0) / irs.length;
  const capWorst = Math.max(...caps.map((c) => Math.abs(c - capMean) / capMean));
  const irWorst = Math.max(...irs.map((r) => Math.abs(r - irMean) / irMean));
  let withinCap = 0;
  let withinIr = 0;
  for (const g of slots) {
    const C = g.map((k) => cells[k].capacity);
    const I = g.map((k) => cells[k].ir);
    const cMean = C.reduce((a, b) => a + b, 0) / C.length;
    const iMean = I.reduce((a, b) => a + b, 0) / I.length;
    withinCap = Math.max(withinCap, (Math.max(...C) - Math.min(...C)) / cMean);
    withinIr = Math.max(withinIr, (Math.max(...I) - Math.min(...I)) / iMean);
  }
  return W.capacity * capWorst + W.ir * irWorst + W.withinCapacity * withinCap + W.withinIr * withinIr;
}

function bestSingleSwap(slots, cells) {
  let best = independentCost(slots, cells);
  let pick = null;
  for (let a = 0; a < slots.length; a++) {
    for (let b = a + 1; b < slots.length; b++) {
      for (let i = 0; i < slots[a].length; i++) {
        for (let j = 0; j < slots[b].length; j++) {
          const t = slots.map((s) => s.slice());
          const tmp = t[a][i];
          t[a][i] = t[b][j];
          t[b][j] = tmp;
          const c = independentCost(t, cells);
          if (c < best - 1e-12) { best = c; pick = { a, b, i, j }; }
        }
      }
    }
  }
  return { cost: best, pick };
}

/* ------------------------------------------------------------------ */

console.log('parser');
{
  const r1 = M.parseCells('2950, 22.4\n2870, 23.1');
  eq(r1.cells.length, 2, 'comma separated lines are read');
  eq(r1.cells[0].capacity, 2950, 'capacity read');
  eq(r1.cells[0].ir, 22.4, 'IR read');

  const r2 = M.parseCells('C12\t2950\t22,4\nC13;2870;23,1');
  eq(r2.cells.length, 2, 'tab and semicolon separated lines are read');
  eq(r2.cells[0].id, 'C12', 'id kept when the line starts with a name');
  eq(r2.cells[0].ir, 22.4, 'decimal comma is understood');

  const r3 = M.parseCells('cell capacity mah ir mohm\n2950 22.4\n2870 23.1');
  eq(r3.cells.length, 2, 'a header line is skipped, spaces are a separator');

  const r4 = M.parseCells('2950 22.4\n2870 23.1\n3000 24.0');
  eq(r4.cells[0].id, 'cell-1', 'ids are generated when missing');

  const ohms = M.parseCells('2950 0.0224\n2870 0.0231');
  ok(ohms.convertedFromOhm === true, 'a table in ohms is detected');
  eq(Math.round(ohms.cells[0].ir * 10) / 10, 22.4, 'ohms converted to milliohms');

  // 120000 mAh is beyond any cell; 12000 is a legal big prismatic, so the boundary
  // is tested from both sides.
  const bad = M.parseCells('2950 22.4\nnot a cell line at all\n120000 22.4\n2950 5000');
  const big = M.parseCells('12000 22.4');
  eq(big.cells.length, 1, 'a 12 Ah prismatic is inside the accepted range');
  eq(bad.cells.length, 1, 'out-of-range rows are dropped');
  eq(bad.problems.length, 3, 'every dropped row is explained', String(bad.problems.length));
}

console.log('analysis');
{
  const cells = makeCells(20, 11).map((c) => Object.assign({}, c));
  cells[3].capacity = Math.round(cells[3].capacity * 0.7); // clearly weak
  cells[9].ir = Math.round(cells[9].ir * 2 * 10) / 10; // clearly hot
  const a = M.analyse(cells);
  eq(a.count, 20, 'count reported');
  ok(a.outliers.length >= 2, 'weak and high-IR cells are flagged', String(a.outliers.length));
  ok(a.outliers.some((o) => o.id === cells[3].id), 'the weak cell is one of them');
  ok(a.outliers.some((o) => o.id === cells[9].id), 'the high-IR cell is one of them');
  ok(a.capacity.spreadPct > 0 && a.ir.spreadPct > 0, 'spreads reported');
}

console.log('assignment');
{
  const cells = makeCells(52, 7);
  const r = M.assign(cells, 13, 4);
  ok(r.ok === true, 'assignment succeeds');
  eq(r.groups.length, 13, '13 groups');
  eq(new Set(r.groups.map((g) => g.cells.length)).size, 1, 'every group has the same size');
  eq(r.groups[0].cells.length, 4, 'P cells per group');
  const used = r.groups.flatMap((g) => g.cells);
  eq(used.length, 52, 'every cell is placed');
  eq(new Set(used).size, 52, 'no cell is placed twice');

  const again = M.assign(cells, 13, 4);
  eq(JSON.stringify(again.groups), JSON.stringify(r.groups), 'the result is deterministic');

  ok(r.improvement.capacityWorstAfterPct < r.improvement.capacityWorstBeforePct,
    'group capacity spread improves', r.improvement.capacityWorstBeforePct + ' → ' + r.improvement.capacityWorstAfterPct);
  ok(r.improvement.irWorstAfterPct < r.improvement.irWorstBeforePct,
    'group IR spread improves', r.improvement.irWorstBeforePct + ' → ' + r.improvement.irWorstAfterPct);

  const caps = r.groups.map((g) => g.capacityMah);
  eq(r.pack.capacityLimitedAh, Math.round(Math.min(...caps)) / 1000, 'pack capacity is the weakest group');
  ok(r.pack.wastedPct >= 0 && r.pack.wastedPct < 10, 'waste is a small percentage', String(r.pack.wastedPct));
}

console.log('the search is verified against an independent brute force');
{
  const cells = makeCells(52, 7);
  const r = M.assign(cells, 13, 4);
  const index = new Map(cells.map((c, i) => [c.id, i]));
  const slots = r.groups.map((g) => g.cells.map((id) => index.get(id)));

  const mine = independentCost(slots, cells);
  const theirs = r.evaluation.score;
  ok(Math.abs(mine - theirs) < 1e-9, 'the search and the reference agree on the final cost',
    mine.toFixed(9) + ' vs ' + theirs.toFixed(9));

  // The seed is whichever snake deal won; the search must not be worse than one swap
  // from that seed, which is exactly what the broken versions failed.
  let seedSlots = null;
  for (const key of ['capacity', 'ir']) {
    const s = Array.from({ length: 13 }, () => []);
    M.seed(s, cells, key);
    if (!seedSlots || independentCost(s, cells) < independentCost(seedSlots, cells)) seedSlots = s;
  }
  const oneSwap = bestSingleSwap(seedSlots, cells);
  ok(mine <= oneSwap.cost + 1e-9,
    'the result is at least as good as the best single swap from the seed',
    'result ' + mine.toFixed(6) + ' vs one swap ' + oneSwap.cost.toFixed(6));
}

console.log('sorted input, the realistic worst case');
{
  // A charger exports in measurement order, so neighbours are similar and dealing
  // them out consecutively puts the strong cells together.
  const cells = makeCells(52, 21, true);
  const r = M.assign(cells, 13, 4);
  ok(r.improvement.capacityWorstBeforePct > 4, 'the naive split is genuinely bad here',
    r.improvement.capacityWorstBeforePct + '%');
  ok(r.improvement.capacityWorstAfterPct < 2, 'matching fixes it',
    r.improvement.capacityWorstAfterPct + '%');
}

console.log('weights and edge cases');
{
  const cells = makeCells(52, 33);
  const irHeavy = M.assign(cells, 13, 4, { weights: { capacity: 1, ir: 4, withinCapacity: 1, withinIr: 0.15 } });
  const capHeavy = M.assign(cells, 13, 4, { weights: { capacity: 4, ir: 1, withinCapacity: 1, withinIr: 0.15 } });
  ok(irHeavy.evaluation.irWorstPct <= capHeavy.evaluation.irWorstPct,
    'weighting IR lowers the IR spread', irHeavy.evaluation.irWorstPct + ' vs ' + capHeavy.evaluation.irWorstPct);

  const wrong = M.assign(cells, 12, 4);
  ok(wrong.ok === false && wrong.code === 'COUNT_MISMATCH', 'a count that does not fit is refused');
  ok(Array.isArray(wrong.fits) && wrong.fits.length > 0, 'and the configurations that do fit are offered',
    JSON.stringify(wrong.fits && wrong.fits.map((f) => f.series + 'S' + f.parallel + 'P')));

  const none = M.assign([], 4, 2);
  ok(none.ok === false && none.code === 'NO_CELLS', 'no cells is an error, not an empty pack');

  const one = M.assign([{ id: 'a', capacity: 3000, ir: 22 }], 1, 1);
  ok(one.ok === true && one.groups.length === 1, 'a single cell still works');

  const many = M.assign(makeCells(8, 5), 4, 2);
  eq(many.groups.length, 4, 'small pack: 4 groups');
}

console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
if (failures.length) {
  for (const f of failures) console.log(' - ' + f);
  process.exitCode = 1;
}
