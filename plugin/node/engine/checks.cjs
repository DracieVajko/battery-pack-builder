'use strict';
/**
 * Engineering checks over the solved layout.
 *
 * These are design heuristics, not a certification. They catch the mistakes that
 * actually get printed: a pocket outside the bed, a bolt through a cell, a vent
 * area that cannot relieve a cell, a nickel strip rated for a quarter of the
 * load. Anything that claims a standard is deliberately not asserted here.
 */

const { round } = require('./spec.cjs');

const SPECIFIC_HEAT_LIION = 900; // J/(kg*K), used only for heat-up time

function runChecks(spec, layout, wiring, measured) {
  const out = [];
  const add = (severity, code, message, data) => out.push({ severity, code, message, data: data || null });
  const W = spec.envelope.width;
  const H = spec.envelope.height;
  const D = spec.envelope.depth;
  const eps = 0.05;

  /* ---- geometry inside the envelope ---- */
  const block = layout.block;
  const px = layout.planBlock;
  if (px.x < -eps || px.y < -eps || px.x + px.w > W + eps || px.y + px.h > H + eps) {
    add('error', 'BLOCK_OUTSIDE', 'Blok článkov presahuje vnútorný priestor: ' +
      round(px.w, 1) + ' x ' + round(px.h, 1) + ' mm sa nezmestí do ' + W + ' x ' + H + ' mm.');
  } else {
    add('ok', 'BLOCK_FITS', 'Blok článkov ' + round(px.w, 1) + ' x ' + round(px.h, 1) +
      ' mm sedí do ' + W + ' x ' + H + ' mm (vôľa ' + round(W - px.w, 1) + ' x ' + round(H - px.h, 1) + ' mm).');
  }

  const busbarH = (spec.busbar.thicknessMm || 0.2) + 1.0;
  const stack = layout.orientation.axis === 'z'
    ? block.z1 + busbarH
    : block.z1;
  if (stack > D + eps) {
    add('error', 'DEPTH_OVERFLOW', 'Výška stavby ' + round(stack, 1) + ' mm presahuje hĺbku ' + D + ' mm o ' + round(stack - D, 1) + ' mm.');
  } else if (layout.orientation.axis === 'z') {
    add('ok', 'DEPTH_FITS', 'Články + busbar sedia do hĺbky: ' + round(stack, 1) + ' / ' + D + ' mm.');
  }

  /* ---- holder plates ---- */
  if (layout.holder.enabled) {
    const h = layout.holder;
    const overX = h.plateW > W + eps;
    const overY = h.plateH > H + eps;
    if (overX || overY) {
      add('error', 'HOLDER_OUTSIDE', 'Držiak ' + h.plateW + ' x ' + h.plateH + ' mm je väčší než vnútro ' + W + ' x ' + H + ' mm.');
    } else {
      add('ok', 'HOLDER_FITS', 'Držiak ' + h.plateW + ' x ' + h.plateH + ' mm sedí dovnútra.');
    }
    if (!h.splittable) {
      if (h.cleanSplit) {
        add('warn', 'HOLDER_SPLIT', 'Držiak sa delí na ' + h.tilesX + ' x ' + h.tilesY + ' dielov (' +
          round(h.tileW, 1) + ' x ' + round(h.tileH, 1) + ' mm), lebo je väčší než print bed. Rez ide medzi kapsami (' +
          (h.minCutClearance == null ? 'bez rezu' : h.minCutClearance + ' mm od kapsy') + '), diely zlep alebo spoj skrutkami.');
      } else {
        add('warn', 'CUT_THROUGH_POCKET', 'Rez na rozdelenie držiaka prechádza kapsou (' +
          round(h.minCutClearance || 0, 2) + ' mm od stredu kapsy, treba ' + round(h.pocketR || 0, 2) +
          ' mm). Pri striedavých radoch nie je medzi kapsami súvislá medzera: daj cells.packing="rect", väčší print bed, alebo počítaj so zlepeným švom cez kapsy.');
      }
    }
    if (h.pocketD && spec._resolvedCell.dMax && h.pocketD - spec._resolvedCell.dMax < 0.2) {
      add('warn', 'POCKET_TIGHT', 'Kapsa Ø' + h.pocketD + ' mm je len ' + round(h.pocketD - spec._resolvedCell.dMax, 2) +
        ' mm nad maximálnym priemerom článku. Nad 0.4 mm (0.2 na stranu) je bezpečné, inak treba tlačiť presne.');
    }
    if (spec.envelope.construction === 'printed_holders_sheet_walls' && spec.envelope.lid === 'sheet' && spec.vents.enabled) {
      add('info', 'VENT_IN_LID', 'Odvetranie pôjde do veka (' + layout.vents.holes.length + ' dier Ø' + layout.vents.diameter + ' mm) - v plechu ich treba vyrezať/vŕtať.');
    }
  }

  /* ---- cell spacing vs cooling ---- */
  const gap = layout.gapEff != null ? layout.gapEff : (Number(spec.cells.gapMm) || 0);
  if (layout.gapAdjusted) {
    add('info', 'GAP_RAISED', 'Rozteč zvýšená z ' + spec.cells.gapMm + ' na ' + round(gap, 2) +
      ' mm: pri voľi kapsy ' + spec.holder.pocketClearance + ' mm musí medzi kapsami zostať stena, inak držiak nevznikne.');
  }
  if (spec.thermal.cooling === 'air' && gap < 2) {
    add('warn', 'GAP_TOO_SMALL_AIR', 'Medzera ' + gap + ' mm je pri nútenom vzduchu primalá (odporúčane 2-3 mm). Klesne prietok a pack sa bude hriať nerovnomerne.');
  } else if (spec.thermal.cooling === 'passive' && gap < 0.4) {
    add('warn', 'GAP_TOO_SMALL', 'Medzera ' + gap + ' mm nedáva rezervu na zmršťovanie a presnosť výroby; 0.5-0.8 mm je bezpečné.');
  } else {
    add('ok', 'GAP_OK', 'Rozteč ' + round(gap, 2) + ' mm sedí pre ' + spec.thermal.cooling + ' chladenie.');
  }

  /* ---- vents ---- */
  if (layout.vents && layout.vents.enabled) {
    if (layout.vents.providedArea < layout.vents.requiredArea) {
      add('error', 'VENT_AREA_LOW', 'Odvetranie dáva ' + layout.vents.providedArea + ' mm², ale pre ' +
        spec._cellCount + ' článkov treba ' + layout.vents.requiredArea + ' mm².');
    } else {
      add('ok', 'VENT_AREA_OK', 'Odvetranie ' + layout.vents.providedArea + ' mm² > ' + layout.vents.requiredArea + ' mm².');
    }
    if (wiring && wiring.pattern === 'alternate' && spec._resolvedCell.format === 'cylindrical') {
      add('warn', 'VENT_BOTH_FACES', 'Polovica článkov je otočená (- hore), takže ventuje opačným smerom. Otvory treba aj v spodku, alebo to smerovanie zdôvodni.');
    }
  }

  /* ---- components ---- */
  for (const c of layout.components) {
    if (c.noRoom) {
      add('error', 'COMPONENT_NO_ROOM', c.label + ' sa nezmestil do pôdorysu a musel ísť na články. Uvolni miesto alebo zmenši ' + c.label + '.');
    }
    if (c.face === 'top') {
      const top = layout.block.z1 + 1.5 + c.h;
      if (top > D + eps) {
        add('error', 'COMPONENT_TOO_TALL', c.label + ' na vrchu potrebuje do ' + round(top, 1) + ' mm, ale hĺbka je ' + D + ' mm.');
      }
      if (c.movedFromSide) {
      add('warn', 'COMPONENT_MOVED_UP', c.label + ' sa nezmestil k stene, tak leží na článkoch. Skontroluj, či sa k nemu dá dostať a či ho netreba presunúť inam.');
    }
    if (c.role === 'display' || c.role === 'switch') {
        add('warn', 'ACCESS_BURIED', c.label + ' je položený na článkoch; skontroluj, či sa naň dá dostať cez veko a či ho netreba presunúť k stene.');
      }
    }
    if (c.role === 'bms' && c.currentA && spec.electrical.loadCurrentA && spec.electrical.loadCurrentA > c.currentA) {
      add('error', 'BMS_UNDERSIZED', 'BMS ' + c.label + ' je na ' + c.currentA + ' A, ale odber je ' + spec.electrical.loadCurrentA + ' A.');
    }
  }
  const sameFace = layout.components.filter((c) => c.face !== 'top');
  for (let i = 0; i < sameFace.length; i++) {
    for (let j = i + 1; j < sameFace.length; j++) {
      const a = sameFace[i];
      const b = sameFace[j];
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.d && b.y < a.y + a.d) {
        add('error', 'COMPONENT_OVERLAP', a.label + ' a ' + b.label + ' sa v pôdoryse prekrývajú.');
      }
    }
  }
  if (!layout.components.some((c) => c.role === 'connector')) {
    add('info', 'NO_CONNECTOR', 'Konektor nie je zadaný - v CAD sa nevyreže otvor. Doplň ho, ak chceš dieru vo stene.');
  }

  /* ---- fasteners vs cells ---- */
  if (layout.fasteners && layout.fasteners.count) {
    const r = layout.fasteners.holeDiameter / 2 + 1.0;
    const cellR = spec._resolvedCell.format === 'cylindrical'
      ? spec._resolvedCell.d / 2
      : Math.max(spec._resolvedCell.w, spec._resolvedCell.t) / 2;
    for (const p of layout.fasteners.positions) {
      for (const c of layout.cells) {
        const d = Math.hypot(p.x - c.x, p.y - c.y);
        if (d < cellR + r) {
          add('error', 'BOLT_HITS_CELL', 'Skrutka na ' + round(p.x, 1) + ',' + round(p.y, 1) +
            ' je ' + round(d, 1) + ' mm od stredu článku - diera by prerezala kapsu.');
          break;
        }
      }
    }
  }

  /* ---- centre of gravity ---- */
  const totalMass = spec._cellCount * (Number(spec.cells.massG) || 0);
  if (layout.cells.length) {
    const cx = layout.cells.reduce((a, c) => a + c.x, 0) / layout.cells.length;
    const cy = layout.cells.reduce((a, c) => a + c.y, 0) / layout.cells.length;
    const offX = Math.abs(cx - W / 2);
    const offY = Math.abs(cy - H / 2);
    if (Math.max(offX, offY) > Math.max(W, H) * 0.08) {
      add('warn', 'CG_OFFSET', 'Ťažisko článkov je ' + round(offX, 1) + ' / ' + round(offY, 1) +
        ' mm od stredu pôdorysu. Pri prenášaní packu to bude cítiť; zváž presun alebo vyváženie.');
    }
  }

  /* ---- heater sizing ---- */
  if (spec.thermal.heating && spec.thermal.heating.enabled) {
    const P = Number(spec.thermal.heating.powerW) || 0;
    const m = (totalMass + 800) / 1000;
    if (P <= 0) {
      add('warn', 'HEATER_NO_POWER', 'Vyhrev je zapnutý, ale bez výkonu. Doplň watty, inak sa nedá overiť, či pack vôbec zohreje.');
    } else {
      const dT = Math.max(0, (spec.thermal.targetC || 25) - (spec.thermal.ambientMinC == null ? -10 : spec.thermal.ambientMinC));
      const seconds = (m * SPECIFIC_HEAT_LIION * dT) / P;
      const wPerCell = P / Math.max(1, spec._cellCount);
      add(seconds / 60 > 90 ? 'warn' : 'ok', 'HEATER_TIME', 'Pri ' + P + ' W sa pack ' + m.toFixed(2) +
        ' kg zohreje o ' + dT + ' K za ~' + round(seconds / 60, 0) + ' min (' + round(wPerCell, 1) + ' W na článok).');
      if (wPerCell > 6) {
        add('warn', 'HEATER_CONCENTRATED', round(wPerCell, 1) + ' W na článok je veľa na jedno miesto - hrozí lokálne prehriatie. Rozdeľ vyhrev na viac zón.');
      }
    }
  }

  /* ---- electrical ---- */
  if (wiring && wiring.cables && wiring.cables.busbarCheck && !wiring.cables.busbarCheck.ok) {
    add('error', 'BUSBAR_UNDERSIZED', wiring.cables.busbarCheck.note);
  }
  if (spec.electrical.loadCurrentA && !spec.safety.fuse) {
    add('warn', 'NO_FUSE', 'Nie je zadaná hlavná poistka. Pri ' + spec.electrical.loadCurrentA + ' A treba poistku aspoň o 25 % nad odberom.');
  }
  if (wiring && wiring.groups && wiring.groups.length !== spec.cells.series) {
    add('error', 'GROUP_MISMATCH', 'Vzniklo ' + wiring.groups.length + ' skupín, ale séria má ' + spec.cells.series + '.');
  }
  if (wiring && wiring.pattern === 'same') {
    add('warn', 'BUSBAR_WRAP', 'Všetky články sú rovnako otočené, takže každý sériový spoj musí obísť hranu bloku (+' +
      wiring.busbar.wrapExtraPerLinkMm + ' mm na spoj). Striedanie polarity to odstráni.');
  }

  /* ---- prismatic compression ---- */
  if (spec.cells.format === 'prismatic' && spec.prismaticClamp.enabled) {
    const cell = spec._resolvedCell;
    const face = cell.w * cell.h / 1e6; // m²
    const F = Number(spec.prismaticClamp.forceN) || 0;
    const MPa = (F / 1e6) / (face || 1);
    add(MPa > 0.4 ? 'warn' : 'info', 'CLAMP_PRESSURE',
      'Sila ' + F + ' N na plochu ' + round(cell.w * cell.h / 100, 1) + ' cm² je ' + round(MPa * 1000, 0) +
      ' kPa. Porovnaj s datasheetom - príliš veľký tlak rozdrví separator, príliš malý dovolí cyklické dýchanie.');
    const bolt = spec.prismaticClamp.bolt;
    const n = spec.prismaticClamp.boltsPerStack || 4;
    add('info', 'CLAMP_TORQUE', 'Pri ' + n + 'x ' + bolt + ' je orientačný moment ' +
      round(F / n / (0.2 * Number(String(bolt).replace('M', '')) * 1000) * 1000, 2) + ' N·m (suchý spoj, K=0.2).');
  }

  /* ---- measured cells vs the plan ---- */
  if (measured && measured.pack && measured.pack.capacityLimitedAh && spec.cells.parallel && spec.cells.capacityAh) {
    const planned = spec.cells.parallel * Number(spec.cells.capacityAh);
    const actual = measured.pack.capacityLimitedAh;
    const delta = planned ? (actual - planned) / planned : 0;
    if (Math.abs(delta) > 0.15) {
      add('warn', 'MEASURED_VS_PLAN', 'Namerané články dajú ' + round(actual, 2) + ' Ah, ale plán rátal s ' +
        round(planned, 2) + ' Ah (' + (delta < 0 ? '−' : '+') + round(Math.abs(delta) * 100, 0) +
        ' %). Dojazd aj energia packu budú podľa nameraného, nie podľa katalógu.');
    }
    add('info', 'MEASURED_PACK', 'Pack podľa merania: ' + round(actual, 2) + ' Ah, strata na nevyváženosti ' +
      (measured.pack.wastedPct != null ? measured.pack.wastedPct : '?') + ' %, IR série ' + measured.pack.stringIrMilliOhm + ' mΩ.');
  }

  /* ---- totals ---- */
  add('info', 'MASS', 'Články ' + round(totalMass / 1000, 2) + ' kg pre ' + spec._cellCount + ' ks.');

  const errors = out.filter((c) => c.severity === 'error');
  const warns = out.filter((c) => c.severity === 'warn');
  return {
    checks: out,
    errors,
    warnings: warns,
    canApprove: errors.length === 0,
  };
}

module.exports = { runChecks };
