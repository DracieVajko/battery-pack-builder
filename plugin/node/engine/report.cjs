'use strict';
/**
 * Human-readable report: one Markdown file plus an ASCII plan view that fits in
 * a chat bubble. The chat answer is built from the same numbers, so the file and
 * the message can never disagree.
 */

const { round } = require('./spec.cjs');

function asciiMap(spec, layout, wiring) {
  if (!layout.cells || !layout.cells.length) return '';
  // Use the packing row/column indices, not positions: with staggered rows the
  // positions are offset by half a pitch and rounding them collapses rows.
  const maxRow = Math.max(...layout.cells.map((c) => c.row));
  const maxCol = Math.max(...layout.cells.map((c) => c.col));
  const grid = [];
  for (let r = 0; r <= maxRow; r++) grid.push(new Array((maxCol + 1) * 2).fill(' '));
  for (const c of layout.cells) {
    const g = c.group == null ? 0 : c.group;
    const shift = c.row % 2 === 1 ? 1 : 0;
    grid[c.row][c.col * 2 + shift] = String.fromCharCode(65 + (g % 26));
  }
  const lines = grid.reverse().map((r, i) => String(grid.length - i).padStart(2, ' ') + ' |' + r.join('') + '|');
  const header = '   +' + '-'.repeat(grid[0].length) + '+';
  return [header].concat(lines).concat([header]).join('\n');
}

function markdown(spec, layout, wiring, checks, bom, measured) {
  const cell = spec._resolvedCell;
  const L = [];
  const push = (s) => L.push(s);
  const nErr = checks.errors.length;
  const nWarn = checks.warnings.length;

  push('# ' + (spec.title || 'Battery pack') +
    (spec.title && spec.title.includes(spec.cells.series + 'S') ? '' : ' — ' + spec.cells.series + 'S' + spec.cells.parallel + 'P'));
  push('');
  push('| | |');
  push('|---|---|');
  push('| Článok | ' + cell.label + (cell.verify ? ' *(rozmery over proti datasheetu)*' : '') + ' |');
  push('| Konfigurácia | ' + spec.cells.series + 'S × ' + spec.cells.parallel + 'P = ' + spec._cellCount + ' ks |');
  push('| Pack | ' + bom.electrical.packVoltage + ' V · ' + bom.electrical.packCapacityAh + ' Ah · ' + bom.electrical.energyWh + ' Wh |');
  push('| Vnútorný priestor | ' + spec.envelope.width + ' × ' + spec.envelope.height + ' × ' + spec.envelope.depth + ' mm |');
  push('| Stav | ' + (nErr ? '❌ ' + nErr + ' chýb' : '✅ prešlo') + (nWarn ? ' · ⚠️ ' + nWarn + ' varovaní' : '') + ' |');
  push('');

  if (nErr || nWarn) {
    push('## Čo treba riešiť');
    push('');
    for (const c of checks.errors) push('- ❌ **' + c.code + '** — ' + c.message);
    for (const c of checks.warnings) push('- ⚠️ **' + c.code + '** — ' + c.message);
    push('');
  }

  push('## Rozmiestnenie');
  push('');
  push('- Orientácia: **' + layout.orientation.label + '** (' + (layout.orientation.axis === 'z' ? 'os článkov zvisle' : 'os článkov vodorovne') + ')');
  push('- Mriežka: **' + layout.plan.mode + '**, ' + layout.plan.rows + ' × ' + layout.plan.cols +
    (layout.plan.layers > 1 ? ', ' + layout.plan.layers + ' vrstiev' : '') +
    ', rozteč ' + round(layout.plan.pitch || 0, 2) + ' mm');
  push('- Blok článkov: ' + round(layout.planBlock.w, 1) + ' × ' + round(layout.planBlock.h, 1) + ' mm, zaplnenie ' +
    (layout.plan.fillPct || 0) + ' %');
  if (layout.capacity) {
    push('- Pri rovnakom priestore: mriežka unesie ' + layout.capacity.rect + ' článkov, striedavé rady ' +
      layout.capacity.stagger + ' článkov (rozdiel ' + (layout.capacity.stagger - layout.capacity.rect) + ').');
  }
  push('');
  push('```');
  push(asciiMap(spec, layout, wiring));
  push('```');
  push('');
  push('`A` = skupina 1, `B` = skupina 2 … (písmeno = séria, pozícia = miesto).');
  push('');

  if (layout.components.length) {
    push('## Komponenty');
    push('');
    push('| Komponent | Rozmer | Umiestnenie |');
    push('|---|---|---|');
    for (const c of layout.components) {
      push('| ' + c.label + ' | ' + c.w + ' × ' + c.d + ' × ' + c.h + ' mm | ' +
        (c.face === 'top' ? 'na článkoch, z=' + c.z : (c.region || 'voľná plocha')) + (c.noRoom ? ' **— nezmestil sa**' : '') + ' |');
    }
    push('');
  }

  if (wiring) {
    push('## Zapojenie');
    push('');
    push('- Poradie skupín: **' + wiring.ordering + '** (spomedzi ' + wiring.alternatives.length + ' variantov; najlepšie ' +
      wiring.alternatives[0].totalMm + ' mm, najhoršie ' + wiring.alternatives[wiring.alternatives.length - 1].totalMm + ' mm)');
    push('- Polarita: **' + (wiring.pattern === 'alternate' ? 'strieda sa po skupinách' : 'rovnaká pri všetkých') + '**');
    push('- Nikel spolu: **' + wiring.busbar.totalLengthMm + ' mm** (séria ' + wiring.busbar.seriesLengthMm +
      ' mm, paralelne ' + wiring.busbar.parallelLengthMm + ' mm), ~' + wiring.busbar.welds + ' zvarov');
    push('- Balancné vodiče: **' + wiring.cables.balanceMm + ' mm**; silové: **' + wiring.cables.mainMm + ' mm** (' +
      wiring.cables.mainAreaMm2 + ' mm²)');
    push('- Prierez pásu ' + wiring.busbar.sectionMm2 + ' mm² unesie ~' + wiring.busbar.ratingA + ' A');
    if (wiring.busbar.cuts && wiring.busbar.cuts.length) {
      push('');
      push('**Rezací plán pásov** (šírka ' + wiring.busbar.cuts[0].widthMm + ' mm, hrúbka ' + spec.busbar.thicknessMm + ' mm):');
      push('');
      push('| Kus | Skupina | Dĺžka | Počet | Poznámka |');
      push('|---|---|---|---|---|');
      const par = wiring.busbar.cuts.filter((c) => c.kind === 'parallel');
      for (const c of par.slice(0, 14)) {
        push('| paralelný | ' + c.group + ' | ' + c.lengthMm + ' mm | ' + c.qty + ' | ' + (c.note || '') + ' |');
      }
      if (par.length > 14) push('| paralelný | … | | | ďalších ' + (par.length - 14) + ' skupín rovnako |');
      const ser = wiring.busbar.cuts.filter((c) => c.kind === 'series');
      push('| sériový | — | sériové spoje podľa tabuľky nižšie | ' + ser.length + ' | kratšie, medzi skupinami |');
      push('');
    }
    if (wiring.alternatives.length > 1) {
      push('');
      push('| Poradie | Dĺžka spojov |');
      push('|---|---|');
      for (const a of wiring.alternatives) push('| ' + a.name + ' | ' + a.totalMm + ' mm |');
    }
    push('');
  }

  if (measured && measured.groups) {
    push('## Meranie a párovanie');
    push('');
    const a = measured.analysis || {};
    if (a.capacity) {
      push('- Kapacita: priemer **' + a.capacity.mean + ' mAh**, rozptyl ' + a.capacity.spread + ' mAh (' +
        a.capacity.spreadPct + ' %), medián ' + a.medianCapacity + ' mAh');
    }
    if (a.ir) {
      push('- IR: priemer **' + a.ir.mean + ' mΩ**, rozptyl ' + a.ir.spread + ' mΩ (' + a.ir.spreadPct + ' %), medián ' + a.medianIr + ' mΩ');
    }
    if (a.outliers && a.outliers.length) {
      push('- ⚠️ Vyradiť pred stavbou: ' + a.outliers.map((o) => o.id + ' (' + o.why + ')').join(', '));
    }
    if (measured.pack) {
      push('- Pack: **' + measured.pack.capacityLimitedAh + ' Ah** obmedzené najslabšou skupinou (ideál ' +
        measured.pack.capacityIdealAh + ' Ah, strata ' + measured.pack.wastedPct + ' %), IR série ' + measured.pack.stringIrMilliOhm + ' mΩ');
    }
    if (measured.improvement) {
      const im = measured.improvement;
      push('- Párovanie: najhoršia odchýlka kapacity ' + im.capacityWorstBeforePct + ' % → **' + im.capacityWorstAfterPct +
        ' %**, IR ' + im.irWorstBeforePct + ' % → **' + im.irWorstAfterPct + ' %** (' + (measured.improvement.seed ? 'seed ' + measured.improvement.seed : '') + ')');
    }
    push('');
    push('| Skupina | Články | Kapacita | IR | Rozptyl v skupine |');
    push('|---|---|---|---|---|');
    for (const g of measured.groups) {
      push('| ' + g.label + ' | ' + g.cells.join(', ') + ' | ' + g.capacityAh + ' Ah | ' + g.irMilliOhm + ' mΩ | ' +
        g.capacitySpreadPct + ' % kap. / ' + g.irSpreadPct + ' % IR |');
    }
    push('');
    push('Skupina `S1` sedí na písmeno `A` v pláne vyššie, `S2` na `B` atď. — články daj na tie pozície.');
    push('Párovanie berie namerané hodnoty ako pravdu; teplotu, vek ani samovybíjanie nepozná.');
    push('');
  }

  push('## Kusovník');
  push('');
  push('| Položka | Množstvo | Hmotnosť | Poznámka |');
  push('|---|---|---|---|');
  for (const it of bom.items) {
    push('| ' + it.name + ' | ' + it.qty + ' ' + it.unit + ' | ' + (it.massG ? it.massG + ' g' : '–') + ' | ' + (it.note || '') + ' |');
  }
  push('');
  push('Spolu **' + bom.totals.massKg + ' kg** (články ' + bom.totals.cellMassKg + ' kg + zvyšok ' + bom.totals.massWithoutCellsKg + ' kg).');
  push('');

  push('## Kontroly, ktoré prešli');
  push('');
  for (const c of checks.checks.filter((x) => x.severity === 'ok' || x.severity === 'info')) {
    push('- ' + (c.severity === 'ok' ? '✅' : 'ℹ️') + ' ' + c.message);
  }
  push('');

  push('## Čo tento výpočet nie je');
  push('');
  push('Geometrická a elektrická konzistencia, nie certifikácia. Neoveruje IEC 62133-2, UL 2054 ani EN 50604,');
  push('neráta skratové prúdy, teplotný únik pri ventovaní ani mechaniku pádu. Hmotnosti tlače sú odhad.');
  push('Pred stavbou: over rozmery článkov a BMS v datasheete, spočítaj poistku a pri prvom nabití meraj teplotu.');
  push('');

  return L.join('\n');
}

module.exports = { markdown, asciiMap };
