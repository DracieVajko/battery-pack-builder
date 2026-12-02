'use strict';
/**
 * Bill of materials, sheet cut list, printed-part volume and mass.
 *
 * The printed mass is computed as if parts were solid, then scaled by an infill
 * factor, because a slicer's real number depends on walls and infill that this
 * tool cannot know. That estimate is labelled as such.
 */

const { round, MATERIALS } = require('./spec.cjs');

const FLOW_MM3_S = 12; // a conservative average for a 0.4 mm nozzle
const INFILL_FACTOR = 0.62; // 100 % shell-scaled mass ≈ 62 % of solid at 3 perimeters / 40 % infill

function buildBom(spec, layout, wiring) {
  const cell = spec._resolvedCell;
  const n = spec._cellCount;
  const W = spec.envelope.width;
  const H = spec.envelope.height;
  const D = spec.envelope.depth;
  const mat = MATERIALS[spec.envelope.material] || MATERIALS.petg;
  const sheet = MATERIALS[spec.envelope.sheetMaterial] || MATERIALS.aluminium;
  const t = Number(spec.envelope.sheetThickness) || 2;
  const items = [];

  /* cells */
  items.push({
    group: 'cells', name: cell.label + ' (' + spec.cells.series + 'S' + spec.cells.parallel + 'P)',
    qty: n, unit: 'ks', massG: round(n * (Number(spec.cells.massG) || 0), 0),
    note: cell.verify ? 'Rozmery over proti datasheetu - sú len nominálne.' : null,
  });

  /* busbar */
  if (wiring && wiring.busbar) {
    items.push({
      group: 'electrical', name: 'Nikel pás ' + spec.busbar.thicknessMm + ' x ' + spec.busbar.widthMm + ' mm',
      qty: round(wiring.busbar.totalLengthMm / 1000, 2), unit: 'm',
      massG: round(wiring.busbar.totalLengthMm * spec.busbar.thicknessMm * spec.busbar.widthMm * 8.9e-3, 0),
      note: 'Sériové ' + round(wiring.busbar.seriesLengthMm / 1000, 2) + ' m + paralelné ' +
        round(wiring.busbar.parallelLengthMm / 1000, 2) + ' m; ~' + wiring.busbar.welds + ' bodov.',
    });
    items.push({ group: 'electrical', name: 'Bodové zvary', qty: wiring.busbar.welds, unit: 'bodov', massG: 0 });
  }

  /* wires */
  if (wiring && wiring.cables) {
    const c = wiring.cables;
    items.push({
      group: 'electrical', name: 'Silový vodič ' + c.mainAreaMm2 + ' mm²',
      qty: round(c.mainMs, 2), unit: 'm', massG: round(c.mainMs * c.mainAreaMm2 * 8.9, 0),
      note: 'B+ z poslednej skupiny a P- z BMS ku konektoru, vrátane rezervy.',
    });
    items.push({
      group: 'electrical', name: 'Balancný vodič ' + c.balanceAreaMm2 + ' mm²',
      qty: round(c.balanceMs, 2), unit: 'm', massG: round(c.balanceMs * c.balanceAreaMm2 * 8.9, 0),
      note: 'Jeden na skupinu (' + spec.cells.series + ' ks) + spoločný mínus.',
    });
  }

  /* printed holder */
  if (layout.holder && layout.holder.enabled) {
    const h = layout.holder;
    let volume = 0;
    for (const plate of h.plates) {
      const plateVol = plate.w * plate.h * plate.thickness;
      let holeVol = 0;
      for (const hole of plate.holes) {
        const depth = hole.kind === 'bolt'
          ? plate.thickness
          : plate.blind ? (plate.pocketDepth || plate.thickness * 0.8) : plate.thickness;
        holeVol += Math.PI * hole.d * hole.d / 4 * depth;
      }
      volume += plateVol - holeVol;
    }
    volume = Math.max(0, volume) / 1000; // cm3
    const mass = volume * mat.densityGcm3 * INFILL_FACTOR;
    items.push({
      group: 'printed', name: 'Držiaky článkov (' + h.plates.length + ' dosiek, ' + h.tiles.length + ' dielov)',
      qty: h.tiles.length, unit: 'dielov', massG: round(mass, 0),
      note: mat.label + ', ' + h.plateThickness + ' mm, ~' + round(volume * INFILL_FACTOR, 1) + ' cm³ tlače, ~' +
        round((volume * INFILL_FACTOR) / FLOW_MM3_S / 3600, 1) + ' h.',
    });
    for (const tile of h.tiles) {
      if (h.tiles.length === 1) break;
      items.push({
        group: 'printed', name: tile.plate + ' diel ' + (tile.tx + 1) + '/' + (tile.ty + 1),
        qty: 1, unit: 'ks', massG: null, note: round(tile.w, 1) + ' x ' + round(tile.h, 1) + ' x ' + tile.thickness + ' mm',
      });
    }
  }

  /* sheet panels */
  if (spec.envelope.construction !== 'printed_fully') {
    const panels = [
      { name: 'Dno', w: W + 2 * t, h: H + 2 * t },
      { name: 'Veko', w: W + 2 * t, h: H + 2 * t },
      { name: 'Predná stena', w: W, h: D },
      { name: 'Zadná stena', w: W, h: D },
      { name: 'Ľavá stena', w: H, h: D },
      { name: 'Pravá stena', w: H, h: D },
    ];
    let mass = 0;
    for (const p of panels) {
      mass += p.w * p.h * t * sheet.densityGcm3 / 1000;
      items.push({
        group: 'sheet', name: p.name + ' (' + sheet.label + ' ' + t + ' mm)',
        qty: 1, unit: 'ks', massG: round(p.w * p.h * t * sheet.densityGcm3 / 1000, 0),
        note: round(p.w, 1) + ' x ' + round(p.h, 1) + ' mm',
      });
    }
    items.push({
      group: 'sheet', name: 'Tesnenie veka (obvod)',
      qty: round(2 * ((W + 2 * t) + (H + 2 * t)) / 1000, 2), unit: 'm', massG: 0,
      note: 'EPDM 3 mm alebo penová gumička, ak má byť pack aspoň IP54.',
    });
  }

  /* prismatic clamp plates */
  if (spec.cells.format === 'prismatic' && spec.prismaticClamp.enabled && layout.plan.mode === 'stack') {
    const stacks = layout.plan.stacks || 1;
    const plates = stacks * 2;
    items.push({
      group: 'plate', name: 'Koncová doska zovretia ' + cell.w + ' x ' + cell.h + ' x ' + spec.prismaticClamp.endPlateMm + ' mm',
      qty: plates, unit: 'ks', massG: round(plates * cell.w * cell.h * spec.prismaticClamp.endPlateMm * 2.68 / 1000, 0),
      note: 'Hliník 6 mm alebo tlač 100 % infill. Sila ' + spec.prismaticClamp.forceN + ' N cez ' + spec.prismaticClamp.boltsPerStack + 'x ' + spec.prismaticClamp.bolt + ' na stoh.',
    });
    items.push({
      group: 'fasteners', name: 'Závitová tyč / skrutka ' + spec.prismaticClamp.bolt,
      qty: plates * spec.prismaticClamp.boltsPerStack, unit: 'ks', massG: null,
      note: 'Dĺžka ~' + round((layout.plan.totalT || 0) + 20, 0) + ' mm; matica a podložka na oboch stranách.',
    });
  }

  /* fasteners */
  if (layout.fasteners && layout.fasteners.count) {
    const boltLen = round(D + 2 * t + 6, 0);
    items.push({
      group: 'fasteners', name: 'Skrutka ' + layout.fasteners.bolt + ' x ' + boltLen + ' mm',
      qty: layout.fasteners.count, unit: 'ks', massG: null,
      note: 'Cez celú výšku packu + veko. Skontroluj dĺžku závitu vo svojom prevedení.',
    });
    items.push({ group: 'fasteners', name: 'Matica ' + layout.fasteners.bolt, qty: layout.fasteners.count, unit: 'ks', massG: null });
    items.push({ group: 'fasteners', name: 'Podložka ' + layout.fasteners.bolt, qty: layout.fasteners.count * 2, unit: 'ks', massG: null });
    if (spec.fasteners.insert === 'heat_set') {
      items.push({
        group: 'fasteners', name: 'Heat-set vložka ' + layout.fasteners.bolt,
        qty: layout.fasteners.count, unit: 'ks', massG: null,
        note: 'Do tlačených dielov, aby sa závit nevytrhol pri opakovanom rozoberaní.',
      });
    }
  }

  /* components from the spec */
  for (const c of layout.components) {
    items.push({
      group: 'components', name: c.label, qty: 1, unit: 'ks', massG: null,
      note: c.role + ' ' + c.w + ' x ' + c.d + ' x ' + c.h + ' mm' + (c.face === 'top' ? ', na článkoch' : ', ' + (c.region || 'voľná plocha')),
    });
  }

  /* vents and extras */
  if (layout.vents && layout.vents.enabled) {
    items.push({
      group: 'fasteners', name: layout.vents.membrane ? 'Priedušná membrána' : 'Odvetrávacie otvory Ø' + layout.vents.diameter,
      qty: layout.vents.membrane ? layout.vents.holes.length : layout.vents.holes.length, unit: 'ks', massG: null,
      note: round(layout.vents.providedArea, 0) + ' mm² spolu. V plechu veka ich treba vyrezať.',
    });
  }
  if (spec.safety.fuse) {
    items.push({ group: 'components', name: 'Poistka ' + spec.safety.fuse, qty: 1, unit: 'ks', massG: null, note: 'Držiak + poistka, na plusovej vetve pri konektore.' });
  }
  if (spec.thermal.heating && spec.thermal.heating.enabled) {
    items.push({
      group: 'thermal', name: 'Vyhrev ' + (spec.thermal.heating.powerW || '?') + ' W, ' + (spec.thermal.heating.voltage || 24) + ' V',
      qty: 1, unit: 'ks', massG: null, note: 'Silikónová fólia + termostat/tepelné relé, nie priamo na článku bez rozptylu.',
    });
  }

  const cellMass = n * (Number(spec.cells.massG) || 0);
  const byGroup = {};
  let total = 0;
  for (const it of items) {
    if (it.massG == null) continue;
    total += it.massG;
    byGroup[it.group] = round((byGroup[it.group] || 0) + it.massG, 0);
  }

  return {
    items,
    totals: {
      massG: round(total, 0),
      massKg: round(total / 1000, 2),
      byGroup,
      cellMassKg: round(cellMass / 1000, 2),
      massWithoutCellsKg: round((total - cellMass) / 1000, 2),
      note: 'Hmotnosti tlačených dielov sú odhad (solid × ' + INFILL_FACTOR + '), nie meranie zo sliceru.',
    },
    electrical: {
      series: spec.cells.series,
      parallel: spec.cells.parallel,
      packVoltage: round(spec.cells.series * (Number(spec.cells.nominalVoltage) || cell.v), 1),
      packCapacityAh: round(spec.cells.parallel * (Number(spec.cells.capacityAh) || cell.capAh), 1),
      energyWh: round(spec.cells.series * spec.cells.parallel * (Number(spec.cells.nominalVoltage) || cell.v) *
        (Number(spec.cells.capacityAh) || cell.capAh), 0),
      continuousA: spec.electrical.loadCurrentA || null,
    },
  };
}

module.exports = { buildBom };
