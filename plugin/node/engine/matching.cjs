'use strict';
/**
 * Cell matching: distribute measured cells into S series groups of P cells so the
 * pack behaves like one battery.
 *
 * Why it matters, in the order it bites:
 *
 * 1. In series, the string is only as good as its weakest group. The pack delivers
 *    min(group capacity) x S, so an uneven split throws away capacity you already
 *    paid for - and the BMS cuts off on the low group while the others still have
 *    charge.
 * 2. In parallel, current divides by conductance: I_i = I * (1/R_i) / sum(1/R_j).
 *    A group whose cells differ in IR by 10 % puts ~10 % more current through the
 *    low-IR cell, which heats it more, which raises its IR less than the others -
 *    so the imbalance grows over the pack's life.
 * 3. Capacity and IR together are a two-objective partition problem. It is
 *    NP-hard, so this does not search for a proof of optimality: it seeds with a
 *    snake deal and then improves by swaps, and it reports the numbers before and
 *    after so the gain is visible rather than asserted.
 *
 * What this cannot know: temperature, age, self-discharge, capacity at a different
 * C-rate, or how the IR was measured. A matched pack is only as good as the input.
 */

const { round } = require('./spec.cjs');

// Optional Rust search (matching_solver.wasm). It is an accelerator with the
// same algorithm as improve() below; when it is missing the JS search runs.
let rustSearch = null;
try { rustSearch = require('./matching-wasm.cjs'); } catch { rustSearch = null; }

/* ------------------------------------------------------------------ */
/* input                                                               */
/* ------------------------------------------------------------------ */

const CAPACITY_RANGE = [200, 60000]; // mAh
const IR_RANGE = [3, 2000]; // mOhm

/**
 * Parse a pasted table. Deliberately forgiving about separators, because the data
 * arrives as whatever the user's charger exported.
 *
 * Accepted per line: "capacity ir", "id capacity ir", with , ; tab or spaces as
 * separators and a decimal comma or dot. A header line is skipped. Anything that
 * does not yield two numbers in range is reported, not silently dropped.
 */
function parseCells(text) {
  const rows = [];
  const problems = [];
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  let headerSkipped = false;

  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return;

    // Values come from numeric tokens so that a decimal comma survives; the id comes
    // from the leading field, so "C12" keeps its letter even though it contains digits.
    const tokens = line.match(/-?\d+(?:[.,]\d+)?/g) || [];
    const firstField = line.split(/[\s,;	]+/)[0];
    const startsWithId = firstField && !/^-?\d+(?:[.,]\d+)?$/.test(firstField);

    if (tokens.length < 2) {
      const looksLikeHeader = /[a-z]/i.test(line) && !/\d/.test(line);
      if (looksLikeHeader && !headerSkipped && rows.length === 0) {
        headerSkipped = true;
        return;
      }
      problems.push({ line: index + 1, text: line, reason: 'menej ako dve čísla' });
      return;
    }

    const nums = tokens.map((t) => Number(t.replace(',', '.')));
    let id;
    let capacity;
    let ir;
    if (nums.length === 2) {
      [capacity, ir] = nums;
      id = 'cell-' + (rows.length + 1);
    } else {
      capacity = nums[nums.length - 2];
      ir = nums[nums.length - 1];
      id = startsWithId ? firstField.replace(/[,;]+$/, '') : tokens[0].replace(',', '.');
    }

    if (capacity < CAPACITY_RANGE[0] || capacity > CAPACITY_RANGE[1]) {
      problems.push({ line: index + 1, text: line, reason: 'kapacita ' + capacity + ' mAh je mimo ' + CAPACITY_RANGE.join('–') });
      return;
    }
    rows.push({ id: String(id), capacity, ir, line: index + 1, text: line });
  });

  // A table given in ohms is a common paste. This has to happen before the IR range
  // check, or every row is thrown away for being "under 3 mOhm".
  let converted = false;
  if (rows.length && rows.every((r) => r.ir > 0 && r.ir < 3)) {
    for (const r of rows) r.ir = round(r.ir * 1000, 2);
    converted = true;
  }

  const kept = [];
  for (const r of rows) {
    if (r.ir < IR_RANGE[0] || r.ir > IR_RANGE[1]) {
      problems.push({ line: r.line, text: r.text, reason: 'IR ' + r.ir + ' mΩ je mimo ' + IR_RANGE.join('–') });
      continue;
    }
    kept.push({ id: r.id, capacity: r.capacity, ir: r.ir });
  }

  return {
    cells: kept,
    problems,
    convertedFromOhm: converted,
    note: kept.length
      ? 'Prečítaných ' + kept.length + ' článkov.' + (converted ? ' IR bol zjavne v Ω, prepočítané na mΩ.' : '')
      : 'Nepodarilo sa prečítať ani jeden článok.',
  };
}

/* ------------------------------------------------------------------ */
/* statistics                                                          */
/* ------------------------------------------------------------------ */

function stats(values) {
  if (!values.length) return { n: 0, mean: 0, min: 0, max: 0, sd: 0, spread: 0, spreadPct: 0 };
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const min = Math.min.apply(null, values);
  const max = Math.max.apply(null, values);
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  return {
    n,
    mean: round(mean, 1),
    min: round(min, 1),
    max: round(max, 1),
    sd: round(sd, 1),
    spread: round(max - min, 1),
    spreadPct: mean ? round(((max - min) / mean) * 100, 2) : 0,
  };
}

/**
 * Descriptive pass plus the cells that should not go into a pack at all.
 * An outlier is a cell far outside the median: no arrangement fixes a cell that is
 * 30 % down on capacity, it just moves the loss around.
 */
function analyse(cells) {
  const capacities = cells.map((c) => c.capacity);
  const irs = cells.map((c) => c.ir);
  const capStats = stats(capacities);
  const irStats = stats(irs);

  const median = (arr) => {
    const s = arr.slice().sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const capMed = median(capacities);
  const irMed = median(irs);

  const outliers = [];
  for (const c of cells) {
    const capDelta = capMed ? (c.capacity - capMed) / capMed : 0;
    const irDelta = irMed ? (c.ir - irMed) / irMed : 0;
    if (capDelta < -0.15 || irDelta > 0.5) {
      outliers.push({
        id: c.id,
        capacity: c.capacity,
        ir: c.ir,
        why: [
          capDelta < -0.15 ? 'kapacita ' + round(capDelta * 100, 1) + ' % pod mediánom' : null,
          irDelta > 0.5 ? 'IR ' + round(irDelta * 100, 0) + ' % nad mediánom' : null,
        ].filter(Boolean).join(', '),
      });
    }
  }

  return {
    count: cells.length,
    capacity: capStats,
    ir: irStats,
    medianCapacity: round(capMed, 0),
    medianIr: round(irMed, 1),
    outliers,
    usable: cells.length - outliers.length,
  };
}

/* ------------------------------------------------------------------ */
/* assignment                                                          */
/* ------------------------------------------------------------------ */

/** Parallel resistance of a group: 1 / sum(1/R_i). */
function parallelIr(irs) {
  let inv = 0;
  for (const r of irs) inv += 1 / r;
  return inv > 0 ? 1 / inv : 0;
}

function groupOf(indices, cells) {
  const members = indices.map((i) => cells[i]);
  const capacity = members.reduce((a, c) => a + c.capacity, 0);
  const ir = parallelIr(members.map((c) => c.ir));
  return { members, capacity, ir };
}

/**
 * Objective: how far the worst group sits from the average, in each dimension.
 * Parallel groups are compared on summed capacity (that is what a series string
 * sees) and on their parallel IR (that is what the current divides against).
 */
function evaluate(groups, weights) {
  const caps = groups.map((g) => g.capacity);
  const irs = groups.map((g) => g.ir);
  const capMean = caps.reduce((a, b) => a + b, 0) / caps.length;
  const irMean = irs.reduce((a, b) => a + b, 0) / irs.length;
  let capWorst = 0;
  let irWorst = 0;
  for (const c of caps) capWorst = Math.max(capWorst, Math.abs(c - capMean) / capMean);
  for (const r of irs) irWorst = Math.max(irWorst, Math.abs(r - irMean) / irMean);
  const w = Object.assign({ capacity: 2, ir: 1, withinCapacity: 1, withinIr: 0.15 }, weights || {});
  let withinCapMax = 0;
  let withinIrMax = 0;
  // Within-group spread is reported from the same groups, so the number a user reads
  // is the number the search optimised.
  for (const g of groups) {
    const caps2 = g.members.map((c) => c.capacity);
    const irs2 = g.members.map((c) => c.ir);
    const capMean2 = caps2.reduce((a, b) => a + b, 0) / caps2.length;
    const irMean2 = irs2.reduce((a, b) => a + b, 0) / irs2.length;
    if (caps2.length > 1) {
      withinCapMax = Math.max(withinCapMax, (Math.max.apply(null, caps2) - Math.min.apply(null, caps2)) / capMean2);
      withinIrMax = Math.max(withinIrMax, (Math.max.apply(null, irs2) - Math.min.apply(null, irs2)) / irMean2);
    }
  }
  const score = w.capacity * capWorst + w.ir * irWorst +
    w.withinCapacity * withinCapMax + w.withinIr * withinIrMax;
  return {
    score: round(score, 6),
    capacityWorstPct: round(capWorst * 100, 3),
    irWorstPct: round(irWorst * 100, 3),
    capacityRangePct: round(((Math.max.apply(null, caps) - Math.min.apply(null, caps)) / capMean) * 100, 3),
    irRangePct: round(((Math.max.apply(null, irs) - Math.min.apply(null, irs)) / irMean) * 100, 3),
    withinCapacityPct: round(withinCapMax * 100, 2),
    withinIrPct: round(withinIrMax * 100, 2),
  };
}

/** Snake deal: sort one axis descending, hand out in alternating direction. */
function seed(slots, cells, key) {
  const order = cells.map((c, i) => i).sort((a, b) => cells[b][key] - cells[a][key]);
  for (let i = 0; i < order.length; i++) {
    const round_ = Math.floor(i / slots.length);
    const pos = i % slots.length;
    const slot = round_ % 2 === 0 ? pos : slots.length - 1 - pos;
    slots[slot].push(order[i]);
  }
}

/**
 * Improve by swapping two cells between two groups. Group sizes stay fixed, so only
 * swaps are allowed.
 *
 * The objective is recomputed in full for every candidate (see costOf below):
 * an earlier incremental version kept stale sums and silently stopped finding
 * improvements. Slower, but it agrees with the brute-force cross-check in
 * tests/matching.mjs.
 */
/** Spread of one group's own cells, as a fraction of its mean. */
function spreadOf(members, cells) {
  if (members.length < 2) return { cap: 0, ir: 0 };
  let capMin = Infinity;
  let capMax = -Infinity;
  let irMin = Infinity;
  let irMax = -Infinity;
  let capSum = 0;
  let irSum = 0;
  for (const k of members) {
    const c = cells[k];
    if (c.capacity < capMin) capMin = c.capacity;
    if (c.capacity > capMax) capMax = c.capacity;
    if (c.ir < irMin) irMin = c.ir;
    if (c.ir > irMax) irMax = c.ir;
    capSum += c.capacity;
    irSum += c.ir;
  }
  const capMean = capSum / members.length;
  const irMean = irSum / members.length;
  return {
    cap: capMean ? (capMax - capMin) / capMean : 0,
    ir: irMean ? (irMax - irMin) / irMean : 0,
  };
}

/**
 * Cost of a complete assignment. Pure function of `slots`: no accumulated sums, no
 * deltas, nothing carried between calls.
 *
 * This was rewritten three times because the fast versions kept a running total and
 * a scratch copy, and both went stale in ways that silently turned the search off
 * (it reported "no improving swap" while a brute force found one). A full recompute
 * per candidate costs a few hundred thousand float operations and cannot disagree
 * with the state that is actually applied.
 *
 * Four terms, because a pack fails in two ways:
 *   - groups differ from each other: the series string is limited by the worst group
 *   - a group's own cells differ: the low-IR cell takes more current, runs hotter,
 *     its IR falls further, and the imbalance feeds itself
 */
function costOf(slots, cells, w) {
  const S = slots.length;
  const caps = new Array(S);
  const irs = new Array(S);
  let capTotal = 0;
  let irTotal = 0;
  for (let g = 0; g < S; g++) {
    let cap = 0;
    let inv = 0;
    for (const k of slots[g]) {
      cap += cells[k].capacity;
      inv += 1 / cells[k].ir;
    }
    caps[g] = cap;
    irs[g] = inv > 0 ? 1 / inv : 0;
    capTotal += cap;
    irTotal += irs[g];
  }
  const capMean = capTotal / S;
  const irMean = irTotal / S;
  let capWorst = 0;
  let irWorst = 0;
  let capLo = Infinity;
  let capHi = -Infinity;
  for (let g = 0; g < S; g++) {
    const dc = Math.abs(caps[g] - capMean) / capMean;
    if (dc > capWorst) capWorst = dc;
    if (caps[g] < capLo) capLo = caps[g];
    if (caps[g] > capHi) capHi = caps[g];
    const di = Math.abs(irs[g] - irMean) / irMean;
    if (di > irWorst) irWorst = di;
  }
  let withinCap = 0;
  let withinIr = 0;
  for (let g = 0; g < S; g++) {
    const sp = spreadOf(slots[g], cells);
    if (sp.cap > withinCap) withinCap = sp.cap;
    if (sp.ir > withinIr) withinIr = sp.ir;
  }
  return {
    score: w.capacity * capWorst + w.ir * irWorst + w.withinCapacity * withinCap + w.withinIr * withinIr,
    capacityWorstPct: round(capWorst * 100, 3),
    irWorstPct: round(irWorst * 100, 3),
    capacityRangePct: round(((capHi - capLo) / capMean) * 100, 3),
    withinCapacityPct: round(withinCap * 100, 2),
    withinIrPct: round(withinIr * 100, 2),
  };
}

/**
 * Improve by swapping two cells between two groups; sizes stay fixed, so only swaps
 * are allowed. Each candidate is scored by recomputing the whole assignment, then the
 * best swap is applied and the round repeats until nothing improves.
 */
function improve(slots, cells, weights, maxRounds) {
  const w = Object.assign({ capacity: 2, ir: 1, withinCapacity: 1, withinIr: 0.15 }, weights || {});
  const rounds = maxRounds == null ? 60 : maxRounds;

  // Same search, computed in Rust/wasm when the artifact is present. The wasm
  // path writes the result back into slots and the JS cost below reports it,
  // so the numbers a user reads always come from one implementation.
  if (rustSearch) {
    const fast = rustSearch.improve(slots, cells, w, rounds);
    if (fast) {
      return { groups: slots.map((s) => groupOf(s, cells)), evaluation: costOf(slots, cells, w), swaps: fast.swaps };
    }
  }

  const S = slots.length;
  const cost = () => costOf(slots, cells, w);

  let best = cost();
  let swaps = 0;

  for (let r = 0; r < rounds; r++) {
    let pick = null;
    // Relative tolerance: an equal arrangement summed in a different order differs in
    // the last bits, and without a tolerance the search chases that noise forever.
    let pickScore = best.score - 1e-9 * (Math.abs(best.score) + 1e-12);

    for (let a = 0; a < S; a++) {
      for (let b = a + 1; b < S; b++) {
        for (let i = 0; i < slots[a].length; i++) {
          for (let j = 0; j < slots[b].length; j++) {
            const tmp = slots[a][i];
            slots[a][i] = slots[b][j];
            slots[b][j] = tmp;
            const ev = cost();
            slots[b][j] = slots[a][i];
            slots[a][i] = tmp;
            if (ev.score < pickScore) {
              pickScore = ev.score;
              pick = { a, b, i, j };
            }
          }
        }
      }
    }
    if (!pick) break;
    const tmp = slots[pick.a][pick.i];
    slots[pick.a][pick.i] = slots[pick.b][pick.j];
    slots[pick.b][pick.j] = tmp;
    best = cost();
    swaps++;
  }

  const groups = slots.map((s) => groupOf(s, cells));
  return { groups, evaluation: best, swaps };
}

/**
 * assign(cells, series, parallel, options)
 *
 * Returns the assignment plus the numbers that decide whether it is good:
 * pack capacity limited by the weakest group, wasted capacity, and the IR spread
 * that drives current imbalance.
 */
function assign(cells, series, parallel, options) {
  const opts = options || {};
  const S = Math.round(series);
  const P = Math.round(parallel);
  if (!cells.length) return { ok: false, code: 'NO_CELLS', message: 'Žiadne články na spárovanie.' };
  if (!S || !P || S * P !== cells.length) {
    return {
      ok: false,
      code: 'COUNT_MISMATCH',
      message: 'S×P = ' + S + '×' + P + ' = ' + S * P + ', ale článkov je ' + cells.length + '.',
      fits: suggestCounts(cells.length),
    };
  }

  const usable = cells.filter((c) => !opts.rejectIds || !opts.rejectIds.includes(c.id));
  if (usable.length !== cells.length) {
    return {
      ok: false,
      code: 'REJECTED_CELLS',
      message: 'Po vyradení ' + (cells.length - usable.length) + ' článkov zostáva ' + usable.length + ', čo nie je S×P.',
      fits: suggestCounts(usable.length),
    };
  }

  // Capacity leads by default: an uneven split costs range on every cycle, while a
  // small IR imbalance costs some heat and ageing. Both are exposed so the trade can
  // be flipped for a high-current pack where current sharing matters more.
  const weights = {
    capacity: opts.weights && opts.weights.capacity != null ? Number(opts.weights.capacity) : 2,
    ir: opts.weights && opts.weights.ir != null ? Number(opts.weights.ir) : 1,
    withinCapacity: opts.weights && opts.weights.withinCapacity != null ? Number(opts.weights.withinCapacity) : 1,
    withinIr: opts.weights && opts.weights.withinIr != null ? Number(opts.weights.withinIr) : 0.15,
  };

  // Two seeds: capacity-balanced and IR-balanced. The IR seed occasionally wins
  // when the cells are all the same age but come from different batches.
  const seeds = [];
  for (const key of ['capacity', 'ir']) {
    const slots = Array.from({ length: S }, () => []);
    seed(slots, usable, key);
    const seedScore = evaluate(slots.map((s) => groupOf(s, usable)), weights);
    const improved = improve(slots, usable, weights, opts.maxRounds);
    seeds.push(Object.assign({ seed: key, seedScore }, improved));
  }
  seeds.sort((a, b) => a.evaluation.score - b.evaluation.score);
  const pick = seeds[0];

  // Baseline: the first P cells to the first group, in the order they arrived.
  const naiveSlots = Array.from({ length: S }, () => []);
  usable.forEach((c, i) => naiveSlots[Math.floor(i / P)].push(i));
  const naive = evaluate(naiveSlots.map((s) => groupOf(s, usable)), weights);

  const groups = pick.groups.map((g, index) => {
    const irs = g.members.map((c) => c.ir);
    const caps = g.members.map((c) => c.capacity);
    return {
      index,
      label: 'S' + (index + 1),
      cells: g.members.map((c) => c.id),
      capacityAh: round(g.capacity / 1000, 3),
      capacityMah: round(g.capacity, 0),
      irMilliOhm: round(g.ir, 2),
      capacitySpreadPct: round(((Math.max.apply(null, caps) - Math.min.apply(null, caps)) / (g.capacity / caps.length)) * 100, 2),
      irSpreadPct: round(((Math.max.apply(null, irs) - Math.min.apply(null, irs)) / (irs.reduce((a, b) => a + b, 0) / irs.length)) * 100, 2),
    };
  });

  const caps = groups.map((g) => g.capacityMah);
  const capMean = caps.reduce((a, b) => a + b, 0) / caps.length;
  const capMin = Math.min.apply(null, caps);
  const irMean = groups.reduce((a, g) => a + g.irMilliOhm, 0) / groups.length;
  const capacityLimitedAh = round(capMin / 1000, 3);
  const capacityIdealAh = round(capMean / 1000, 3);

  return {
    ok: true,
    series: S,
    parallel: P,
    groups,
    evaluation: pick.evaluation,
    baseline: naive,
    seed: pick.seed,
    swaps: pick.swaps,
    pack: {
      capacityLimitedAh,
      capacityIdealAh,
      wastedPct: round((capMean ? (capMean - capMin) / capMean : 0) * 100, 2),
      irMeanMilliOhm: round(irMean, 2),
      stringIrMilliOhm: round(irMean * S, 2),
    },
    improvement: {
      seed: pick.seed,
      scoreSeed: round(pick.seedScore.score, 6),
      scoreBefore: naive.score,
      scoreAfter: pick.evaluation.score,
      capacityWorstBeforePct: naive.capacityWorstPct,
      capacityWorstAfterPct: pick.evaluation.capacityWorstPct,
      irWorstBeforePct: naive.irWorstPct,
      irWorstAfterPct: pick.evaluation.irWorstPct,
    },
    weights,
  };
}

/** Which S×P configurations the cell count actually allows. */
function suggestCounts(n) {
  const out = [];
  for (let p = 1; p <= 8; p++) {
    if (n % p !== 0) continue;
    const s = n / p;
    if (s < 2 || s > 32) continue;
    out.push({ series: s, parallel: p, cells: n });
  }
  return out.sort((a, b) => b.parallel - a.parallel).slice(0, 8);
}

module.exports = {
  parseCells, analyse, assign, evaluate, parallelIr, suggestCounts, stats,
  // exported for the tests: the search is the part that silently stops working
  improve, groupOf, seed,
};
