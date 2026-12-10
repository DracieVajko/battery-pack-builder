'use strict';
/**
 * Pack specification: defaults, dot-path access, the question table, validation
 * and a stable design hash used to gate CAD behind the user's explicit approval.
 *
 * The spec is the single source of truth. Everything else (layout, wiring, BOM,
 * draw.io, STL) is derived, so re-solving with a changed spec invalidates any
 * earlier approval — that is what specHash() is for.
 */

const crypto = require('node:crypto');
const { resolveCell } = require('./cells.cjs');

const MATERIALS = {
  petg: { label: 'PETG (printed)', minWall: 2.0, densityGcm3: 1.27, maxServiceC: 65, printable: true },
  abs: { label: 'ABS (printed)', minWall: 2.0, densityGcm3: 1.04, maxServiceC: 85, printable: true },
  asa: { label: 'ASA (printed)', minWall: 2.0, densityGcm3: 1.07, maxServiceC: 90, printable: true },
  pla: { label: 'PLA (printed)', minWall: 2.0, densityGcm3: 1.24, maxServiceC: 50, printable: true },
  pa12: { label: 'PA12 / nylon (printed)', minWall: 1.6, densityGcm3: 1.01, maxServiceC: 90, printable: true },
  tpu: { label: 'TPU (printed, gasket)', minWall: 1.2, densityGcm3: 1.21, maxServiceC: 60, printable: true },
  aluminium: { label: 'Aluminium sheet 5052/5754', minWall: 1.5, densityGcm3: 2.68, maxServiceC: 150, printable: false },
  steel: { label: 'Steel sheet', minWall: 1.0, densityGcm3: 7.85, maxServiceC: 200, printable: false },
  acrylic: { label: 'Acrylic (PMMA)', minWall: 3.0, densityGcm3: 1.19, maxServiceC: 60, printable: false },
  fr4: { label: 'FR4 / G10 board', minWall: 1.6, densityGcm3: 1.85, maxServiceC: 130, printable: false },
  ply: { label: 'Plywood / birch', minWall: 4.0, densityGcm3: 0.68, maxServiceC: 80, printable: false },
  pc: { label: 'Polycarbonate', minWall: 2.5, densityGcm3: 1.2, maxServiceC: 100, printable: false },
};

function createDefault() {
  return {
    schema: 1,
    project: null,
    title: '',
    envelope: {
      width: null,
      height: null,
      depth: null,
      material: 'petg',
      wallThickness: 2.4,
      construction: 'printed_holders_sheet_walls',
      sheetMaterial: 'aluminium',
      sheetThickness: 2.0,
      lid: 'sheet',
      bottom: 'sheet',
      tolerance: 0.35,
      reserved: [],
      mountHoles: { enabled: false, diameterMm: 4.5, count: 4, insetMm: 12 },
    },
    cells: {
      format: 'cylindrical',
      preset: '21700',
      series: null,
      parallel: null,
      orientation: null,
      packing: 'auto',
      polarityPattern: 'alternate',
      gapMm: 1.0,
      nominalVoltage: null,
      capacityAh: null,
      maxContinuousA: null,
      massG: null,
      diameter: null,
      length: null,
      width: null,
      thickness: null,
      height: null,
    },
    holder: {
      enabled: true,
      plateThickness: 3.0,
      // Radial clearance around the cell: the delivered bore is dMax + 2x this.
      // 0.3 mm is the common commercial figure; below 0.2 the print has to be perfect.
      pocketClearance: 0.3,
      // Material left between two pockets. Under 1 mm a printed web snaps when a
      // cell is pressed in, so the pitch is raised to keep this.
      columnGapMm: 1.0,
      // Flat floor under a cell pocket. Thinner holds the cell lower and prints
      // fine down to about 0.6 mm.
      floorMm: 0.8,
      bedWidth: 220,
      bedHeight: 220,
      bedHeightZ: 250,
      splitJoints: 'dovetail',
    },
    busbar: {
      material: 'nickel',
      thicknessMm: 0.2,
      widthMm: 8,
      layers: 1,
      currentDensityAPerMm2: 5.0,
      seriesStyle: 'strip',
    },
    electrical: {
      loadCurrentA: null,
      mainWireMm2: null,
      balanceWireMm2: 0.22,
    },
    components: [],
    thermal: {
      cooling: 'passive',
      heating: { enabled: false, powerW: null, voltage: 24 },
      targetC: 25,
      ambientMinC: -10,
      ambientMaxC: 40,
    },
    prismaticClamp: {
      enabled: true,
      padMm: 1.0,
      swellingPct: 2.0,
      endPlateMm: 6.0,
      bolt: 'M6',
      boltsPerStack: 4,
      forceN: 4000,
    },
    fasteners: { bolt: 'M4', insert: 'heat_set', count: null },
    vents: { enabled: true, areaPerCellMm2: 60, membrane: false },
    safety: { fuse: '', notes: '' },
    workflow: { state: 'draft', designHash: null, approvedAt: null, approvalNote: '', rejectedAt: null },
  };
}

const ROMAN = /^[a-zA-Z0-9_.]+$/;
// A dotted path or a patch key must never reach the prototype chain. The
// character class above already rejects brackets; these three names pass it,
// so they are checked separately (JSON.parse can create an own "__proto__").
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
function assertSafeKey(key) {
  if (FORBIDDEN_KEYS.has(key)) throw new Error('bad path: ' + key);
}
function getPath(obj, path) {
  if (!ROMAN.test(path)) throw new Error('bad path: ' + path);
  let cur = obj;
  for (const key of path.split('.')) {
    assertSafeKey(key);
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}
function setPath(obj, path, value) {
  if (!ROMAN.test(path)) throw new Error('bad path: ' + path);
  const keys = path.split('.');
  for (const key of keys) assertSafeKey(key);
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
  return obj;
}
function isSet(v) {
  return v !== undefined && v !== null && v !== '' && !(typeof v === 'number' && !isFinite(v)) && !(Array.isArray(v) && v.length === 0);
}

/**
 * Deep-merge a patch into a base spec. Arrays of objects (components) replace
 * wholesale; scalars overwrite. This keeps patches predictable for the agent.
 */
function merge(base, patch) {
  if (patch == null) return base;
  if (typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const key of Object.keys(patch)) {
    // A patch arrives as JSON from the agent; "__proto__" must stay data, not
    // reach the prototype setter. Dropping the key is safer than merging it.
    if (FORBIDDEN_KEYS.has(key)) continue;
    const pv = patch[key];
    const bv = out[key];
    if (pv && typeof pv === 'object' && !Array.isArray(pv) && bv && typeof bv === 'object' && !Array.isArray(bv)) {
      out[key] = merge(bv, pv);
    } else {
      out[key] = pv;
    }
  }
  return out;
}

/** Fill unknown-but-derivable values. Never invents an envelope dimension. */
function normalize(spec) {
  const s = merge(createDefault(), spec || {});
  const cell = resolveCell(s);
  s.cells.format = cell.format;
  if (!isSet(s.cells.series) && isSet(s.cells.seriesCount)) s.cells.series = s.cells.seriesCount;
  if (!isSet(s.cells.parallel) && isSet(s.cells.parallelCount)) s.cells.parallel = s.cells.parallelCount;

  const n = cellCount(s);
  // A count plus one of series/parallel resolves the other. Both unknown stays unknown.
  if (isSet(s.cells.cellCount) && !isSet(s.cells.series) && isSet(s.cells.parallel)) {
    s.cells.series = Math.round(s.cells.cellCount / s.cells.parallel);
  }
  if (isSet(s.cells.cellCount) && isSet(s.cells.series) && !isSet(s.cells.parallel)) {
    s.cells.parallel = Math.round(s.cells.cellCount / s.cells.series);
  }

  if (!isSet(s.cells.nominalVoltage)) s.cells.nominalVoltage = cell.v;
  if (!isSet(s.cells.capacityAh)) s.cells.capacityAh = cell.capAh;
  if (!isSet(s.cells.maxContinuousA)) s.cells.maxContinuousA = cell.maxA;
  if (!isSet(s.cells.massG)) s.cells.massG = cell.massG;

  if (!isSet(s.electrical.loadCurrentA) && isSet(s.cells.maxContinuousA) && isSet(s.cells.parallel)) {
    s.electrical.loadCurrentA = round(s.cells.maxContinuousA * s.cells.parallel * 0.9, 1);
    s.electrical.loadCurrentDerived = true;
  }
  s.components = Array.isArray(s.components) ? s.components : [];
  s.envelope.reserved = Array.isArray(s.envelope.reserved) ? s.envelope.reserved : [];
  s._resolvedCell = cell;
  s._cellCount = n;
  return s;
}

function cellCount(spec) {
  if (isSet(spec.cells.series) && isSet(spec.cells.parallel)) return Math.round(spec.cells.series * spec.cells.parallel);
  if (isSet(spec.cells.cellCount)) return Math.round(spec.cells.cellCount);
  return null;
}

function round(v, d) {
  const f = Math.pow(10, d == null ? 2 : d);
  return Math.round(v * f) / f;
}

/* ------------------------------------------------------------------ */
/* Question table: what the agent has to ask before anything is built. */
/* ------------------------------------------------------------------ */

const QUESTIONS = [
  {
    path: 'envelope.width', ask: 'Aky sirok (vnutorne) je volny priestor pre pack?',
    why: 'Sirka rozhoduje, kolko clankov sa zmesti do radu a ci sa pack vobec zmesti.',
    unit: 'mm', critical: true, group: 'envelope',
  },
  {
    path: 'envelope.height', ask: 'Aky vysok (vnutorne) je volny priestor?',
    why: 'Druha os podlahoveho priestoru; spolu so sirkou urcuje, kolko clankov sa zmesti.',
    unit: 'mm', critical: true, group: 'envelope',
  },
  {
    path: 'envelope.depth', ask: 'Aka je hlbka priestoru (v smere osi clankov pri upright)?',
    why: 'Hlbka musi pojmout dlzku clanku + drziak + BMS, ak ide na vrch.',
    unit: 'mm', critical: true, group: 'envelope',
  },
  {
    path: 'envelope.material', ask: 'Z akeho materialu bude casing?',
    why: 'Material urcuje minimalnu hrubku steny a maximalnu prevadzkovu teplotu.',
    type: 'enum', options: Object.keys(MATERIALS), default: 'petg', group: 'envelope',
  },
  {
    path: 'envelope.wallThickness', ask: 'Aka hrubka steny?',
    why: 'Pod minimalnu hrubku pre dany material pack nedrzi tvar a praskne pri skrutkach.',
    unit: 'mm', default: 2.4, group: 'envelope',
  },
  {
    path: 'envelope.sheetMaterial', ask: 'Z akeho plechu budu steny/veko?',
    why: 'Plech drzi tuhost; akryl praska v rohoch, hlinik treba izolovat od clankov.',
    type: 'enum', options: ['aluminium', 'steel', 'acrylic', 'pc', 'fr4', 'ply', 'petg'], default: 'aluminium', group: 'envelope',
  },
  {
    path: 'envelope.sheetThickness', ask: 'Hrubka plechu?',
    why: 'Ovplyvnuje reznu list, hmotnost a dlzku skrutiek.',
    unit: 'mm', default: 2.0, group: 'envelope',
  },
  {
    path: 'envelope.tolerance', ask: 'Aka je tvoja realna tlaciarenska tolerancia (fit)?',
    why: 'Do kazdej kapsy a otvoru sa pridava; 0.2 pre ladeny printer, 0.4 pre bezny.',
    unit: 'mm', default: 0.35, group: 'envelope',
  },
  {
    path: 'cells.format', ask: 'Ake clanky: cylindrical, prismatic alebo pouch?',
    why: 'Format meni cely algoritmus rozmiestnenia aj konstrukciu drziakov.',
    type: 'enum', options: ['cylindrical', 'prismatic', 'pouch'], default: 'cylindrical', critical: true, group: 'cells',
  },
  {
    path: 'cells.preset', ask: 'Konkretny typ clanku (18650, 21700, 26650, 32700, 4680, LFP-280 ...)?',
    why: 'Z typu sa berie priemer, dlzka, napatie a hmotnost; alebo zadaj vlastne rozmery.',
    type: 'text', default: '21700', critical: true, group: 'cells',
  },
  {
    path: 'cells.series', ask: 'Kolko clankov v serii (S)?',
    why: 'S urcuje napatie packu a pocet seriovych prepojov.',
    type: 'number', critical: true, group: 'cells',
  },
  {
    path: 'cells.parallel', ask: 'Kolko paralelne (P)?',
    why: 'P urcuje kapacitu, prud a pocet clankov na jednu seriovu skupinu.',
    type: 'number', critical: true, group: 'cells',
  },
  {
    path: 'cells.orientation', ask: 'Majú clanky stat na stojato (os zvisle) alebo lezat?',
    why: 'Stojato = nizsi podorys a vyssia stavba; lezato = nizsi pack, ale treba viacej vrstiev a iny drziak.',
    type: 'enum', options: ['upright', 'lying', 'auto'], default: 'auto', group: 'cells',
  },
  {
    path: 'cells.packing', ask: 'Rozmiestnenie: presna mriezka alebo striedave (hex) rady?',
    why: 'Hex/striedave rady zmestia o ~15.5 % viac clankov na rovnaku plochu, ale kazdy druhy rad je posunuty a busbar je kratsi len pri spravnom poradi skupin.',
    type: 'enum', options: ['auto', 'rect', 'stagger'], default: 'auto', group: 'cells',
  },
  {
    path: 'cells.gapMm', ask: 'Aka medzera medzi plaste clankov?',
    why: 'Medzi kapsami drziaka musi ostat stena: 2x vole kapsy + 0.6 mm. Pod 1 mm to s tlacenym drziakom nedrzi, 2-3 mm treba na chladenie vzdusim.',
    unit: 'mm', default: 1.0, group: 'cells',
  },
  {
    path: 'holder.enabled', ask: 'Chces 3D tlacene drziaky clankov (horny + dolny), alebo len plechove steny?',
    why: 'Drziaky drzia roztec, chrania buzirku a urcuju, ci pack prezije otras.',
    type: 'bool', default: true, group: 'holder',
  },
  {
    path: 'holder.columnGapMm', ask: 'Kolko materialu ma ostat medzi dvoma kapsami?',
    why: 'Pod 1 mm sa stena medzi kapsami pri zatlacani clanku zlomi; 1.5 mm je bezne u komercnych drziakov a zvacsi roztec.',
    unit: 'mm', default: 1.0, group: 'holder',
  },
  {
    path: 'holder.plateThickness', ask: 'Hrubka drziacej dosky?',
    why: 'Pod 2 mm sa kapsa deformuje pri zatlacani clanku; 3 mm je bezpecny kompromis.',
    unit: 'mm', default: 3.0, group: 'holder',
  },
  {
    path: 'holder.bedWidth', ask: 'Aky siroky a aky hlboky mas print bed?',
    why: 'Doska drziaka vacsia nez bed sa musi rozdelit na diely - inak sa neda vytlacit.',
    unit: 'mm', default: 220, group: 'holder',
  },
  {
    path: 'busbar.material', ask: 'Cim spajas clanky: nikel pas, meď alebo kable?',
    why: 'Nikel 5 A/mm2, meď 8-10 A/mm2; pri vacsich prudoch rozhoduje prierez, nie sirka pasu.',
    type: 'enum', options: ['nickel', 'copper', 'wire'], default: 'nickel', group: 'electrical',
  },
  {
    path: 'busbar.thicknessMm', ask: 'Hrubka nikloveho pasu?',
    why: '0.15 mm sa zvaria lahko, 0.3 mm unesie viac prudu ale horsie sa boduje.',
    unit: 'mm', default: 0.2, group: 'electrical',
  },
  {
    path: 'busbar.widthMm', ask: 'Sirka pasu?',
    why: 'Sirka x hrubka = prierez, z ktoreho sa pocita prenos prudu a teplo.',
    unit: 'mm', default: 8, group: 'electrical',
  },
  {
    path: 'electrical.loadCurrentA', ask: 'Aky trvaly odber rataš?',
    why: 'Z neho sa pocita prierez privodov, poistka a ci pas nie je poddimenzovany.',
    unit: 'A', critical: true, group: 'electrical',
  },
  {
    path: 'thermal.cooling', ask: 'Chladenie: pasivne, vzduchom alebo kvapalinou?',
    why: 'Chladenie urcuje minimalnu medzeru medzi clankami a ci treba vent holes.',
    type: 'enum', options: ['passive', 'air', 'liquid'], default: 'passive', group: 'thermal',
  },
  {
    path: 'thermal.heating.enabled', ask: 'Ma pack mat vyhrev (napr. pre zimu)?',
    why: 'Vyhrev potrebuje miesto, napajanie a teplotny snimac; meni rozlozenie komponentov.',
    type: 'bool', default: false, group: 'thermal',
  },
  {
    path: 'thermal.heating.powerW', ask: 'Aky vykon vyhrevu?',
    why: 'Z hmotnosti clankov a vykonu sa pocita, ako rychlo sa pack zohreje z -10 na +5 C.',
    unit: 'W', group: 'thermal',
  },
  {
    path: 'thermal.ambientMinC', ask: 'Najnizsia teplota okolia, v ktorej sa bude nabijat?',
    why: 'Li-ion sa nesmie nabijat pod 0 C; pod nou treba vyhrev alebo blokaciu nabijania.',
    unit: 'C', default: -10, group: 'thermal',
  },
  {
    path: 'vents.enabled', ask: 'Majú byt v casingu odvetravacie otvory?',
    why: 'Pri ventovani clanku musi plyn uniknut von, inak tlak roztrhne casing.',
    type: 'bool', default: true, group: 'safety',
  },
  {
    path: 'vents.areaPerCellMm2', ask: 'Kolko plochy otvorov na jeden clanok?',
    why: '60 mm2 na clanok je bezny kompromis; menej = riziko pretlaku, viac = horsi IP a viac spiny.',
    unit: 'mm2', default: 60, group: 'safety',
  },
  {
    path: 'vents.membrane', ask: 'Pouzit namiesto dier priedusnu membranu (Gore)?',
    why: 'Membrana prepusti plyn ale drzi IP67; stoji viacej a treba ju objednat.',
    type: 'bool', default: false, group: 'safety',
  },
  {
    path: 'safety.fuse', ask: 'Aka hlavna poistka?',
    why: 'Poistka musi byt nad trvalym odberom a pod zatazou, ktoru zvladnu kable.',
    type: 'text', group: 'safety',
  },
  {
    path: 'components',
    ask: 'Ake komponenty idu do packu - BMS, balancer, displej, spinac, konektor, poistka, vyhrev, cidlo?',
    why: 'Kazdy komponent ma svoje rozmery; bez nich sa neda overit, ci sa vobec zmesti a ci nie je nieco zakryte.',
    type: 'list', default: null, group: 'components',
    shape: '{id, role, label, w, d, h} v mm: w = sirka, d = hlzka do packu, h = vyska',
  },
  {
    path: 'envelope.reserved',
    ask: 'Chces vyhradit pas pri stene pre BMS alebo kabelaz?',
    why: 'Rezervovany pas sa od rata od priestoru pre clanky, takze pack sa navrhne okolo neho a nic sa neprekryva.',
    type: 'list', default: null, group: 'envelope',
    shape: '[{side: left|right|top|bottom, width: mm, label}]',
  },
  {
    path: 'cells.polarityPattern',
    ask: 'Majú sa clanky striedat v polarite po skupinach, alebo byt vsetky rovnako?',
    why: 'Striedanie drzi + a - na tej istej strane, takze seriovy spoj je kratky; ale polovica clankov ventuje na druhu stranu. Rovnaka polarita znamena spoj obchadzajuci hranu bloku.',
    type: 'enum', options: ['alternate', 'same'], default: 'alternate', group: 'electrical',
  },
  {
    path: 'prismaticClamp.enabled', ask: '[Prismatic] Chces aktivne stlacenie clankov?',
    why: 'LFP prismatic ma byt zovreta silou, aby sa nevlnila folia a nezanasali sa cykly; zly smer stlacenia skodi.',
    type: 'bool', default: true, group: 'mechanical',
  },
  {
    path: 'prismaticClamp.forceN', ask: '[Prismatic] Aku silu stlacenia predpisuje datasheet?',
    why: 'Z sily a poctu skrutiek sa pocita utahovaci moment; prilis vela sily rozdrti separator.',
    unit: 'N', default: 4000, group: 'mechanical',
  },
  {
    path: 'prismaticClamp.bolt', ask: '[Prismatic] Ake skrutky drzia stlacenie?',
    why: 'M6 unesie ~8 kN na jednu skrutku, M8 ~15 kN; pri 4 skrutkach treba vediet, co utiahnes.',
    type: 'enum', options: ['M4', 'M5', 'M6', 'M8'], default: 'M6', group: 'mechanical',
  },
  {
    path: 'fasteners.bolt', ask: 'Ake skrutky na casing?',
    why: 'Určuje priemery dier, dlzky a ci treba heat-set vlozky alebo matice.',
    type: 'enum', options: ['M2.5', 'M3', 'M4', 'M5', 'M6'], default: 'M4', group: 'mechanical',
  },
];

const COMPONENT_ROLES = ['bms', 'balancer', 'display', 'switch', 'connector', 'fuse', 'heater', 'sensor', 'dc-dc', 'other'];

/**
 * Which questions are still open. `critical` ones block solving; the rest fall
 * back to defaults the agent may simply confirm in one sentence.
 */
function openQuestions(spec) {
  const s = normalize(spec);
  const open = [];
  const defaulted = [];
  for (const q of QUESTIONS) {
    if (q.path.startsWith('prismaticClamp') && s.cells.format !== 'prismatic') continue;
    if (q.path === 'thermal.heating.powerW' && !s.thermal.heating.enabled) continue;
    const v = getPath(s, q.path);
    if (!isSet(v)) {
      // A preset/derived value that normalize() already filled is not "open".
      const derived = derivedPath(s, q.path);
      if (derived) { defaulted.push(Object.assign({}, q, { effective: derived })); continue; }
      open.push(q);
    } else if (q.default != null && v === q.default) {
      defaulted.push(Object.assign({}, q, { effective: v }));
    }
  }
  return { open, defaulted };
}

function derivedPath(s, path) {
  const cell = s._resolvedCell;
  if (path === 'cells.preset' && cell && cell.preset) return cell.preset;
  if (path === 'cells.series' || path === 'cells.parallel') return null;
  return null;
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

/**
 * Clearance hole diameters, ISO 273 medium series: M3 3.4, M4 4.5, M5 5.5,
 * M6 6.6, M8 9.0. The preload figures are dry-steel approximations at K = 0.2.
 */
const BOLT_DATA = {
  M2: { d: 2, clearance: 2.4, preloadN: 2000 },
  'M2.5': { d: 2.5, clearance: 2.9, preloadN: 3300 },
  M3: { d: 3, clearance: 3.4, preloadN: 4800 },
  M4: { d: 4, clearance: 4.5, preloadN: 8300 },
  M5: { d: 5, clearance: 5.5, preloadN: 13300 },
  M6: { d: 6, clearance: 6.6, preloadN: 19000 },
  M8: { d: 8, clearance: 9.0, preloadN: 35000 },
};

function validate(spec) {
  const s = normalize(spec);
  const blockers = [];
  const warnings = [];
  const cell = s._resolvedCell;

  if (!isSet(s.envelope.width) || !isSet(s.envelope.height) || !isSet(s.envelope.depth)) {
    blockers.push({
      code: 'MISSING_ENVELOPE',
      message: 'Chýba vnútorný priestor (šírka / výška / hĺbka). Bez neho sa nedá nič rozmiestniť.',
    });
  }
  if (!isSet(s.cells.series) || !isSet(s.cells.parallel)) {
    blockers.push({ code: 'MISSING_CONFIG', message: 'Chýba konfigurácia S×P (alebo cellCount + jedno z nich).' });
  }
  if (s.cells.format === 'cylindrical' && (!(cell.d > 0) || !(cell.h > 0))) {
    blockers.push({ code: 'BAD_CELL_DIM', message: 'Priemer alebo dĺžka článku musí byť kladná.' });
  }
  if (s.cells.format !== 'cylindrical' && (!(cell.w > 0) || !(cell.t > 0) || !(cell.h > 0))) {
    blockers.push({ code: 'BAD_CELL_DIM', message: 'Prismatic/pouch článok potrebuje šírku, hrúbku aj výšku.' });
  }

  const mat = MATERIALS[s.envelope.material] || MATERIALS.petg;
  if (isSet(s.envelope.wallThickness) && s.envelope.wallThickness + 1e-9 < mat.minWall) {
    warnings.push({
      code: 'WALL_TOO_THIN',
      message: 'Stena ' + s.envelope.wallThickness + ' mm je pod minimom ' + mat.minWall + ' mm pre ' + mat.label + '.',
    });
  }
  if (isSet(s.thermal.ambientMaxC) && mat.maxServiceC && s.thermal.ambientMaxC > mat.maxServiceC) {
    warnings.push({
      code: 'MATERIAL_TOO_HOT',
      message: 'Okolie ' + s.thermal.ambientMaxC + ' °C prekračuje ' + mat.maxServiceC + ' °C, ktoré ' + mat.label + ' dlhodobo zvládne.',
    });
  }
  if (isSet(s.electrical.loadCurrentA) && isSet(s.cells.parallel) && isSet(s.cells.maxContinuousA)) {
    const capA = s.cells.maxContinuousA * s.cells.parallel;
    if (s.electrical.loadCurrentA > capA) {
      warnings.push({
        code: 'OVER_CURRENT',
        message: 'Odber ' + s.electrical.loadCurrentA + ' A je nad ' + round(capA, 1) + ' A, ktoré dá ' + s.cells.parallel + 'P z týchto článkov. Rátaj s väčším P alebo nižším odberom.',
      });
    }
  }
  if (s.cells.format === 'prismatic' && s.prismaticClamp.enabled) {
    const bolt = BOLT_DATA[s.prismaticClamp.bolt] || BOLT_DATA.M6;
    const total = bolt.preloadN * Math.max(1, s.prismaticClamp.boltsPerStack || 4);
    if (isSet(s.prismaticClamp.forceN) && s.prismaticClamp.forceN > total * 0.6) {
      warnings.push({
        code: 'CLAMP_UNDERSIZED',
        message: 'Predpísaná sila ' + s.prismaticClamp.forceN + ' N je blízko medze ' + Math.round(total) + ' N, ktorú dajú ' + s.prismaticClamp.bolt + ' skrutky. Pridaj skrutky alebo použi väčšie.',
      });
    }
  }
  if (isSet(s.cells.series) && isSet(s.cells.parallel) && isSet(s.cells.cellCount)) {
    if (Math.round(s.cells.series * s.cells.parallel) !== Math.round(s.cells.cellCount)) {
      blockers.push({
        code: 'CONFIG_MISMATCH',
        message: 'S×P = ' + s.cells.series * s.cells.parallel + ' nesedí s cellCount = ' + s.cells.cellCount + '.',
      });
    }
  }
  for (const extra of s.envelope.reserved || []) {
    if (!extra || typeof extra !== 'object') continue;
    if (!isSet(extra.width) || !['left', 'right', 'top', 'bottom'].includes(extra.side)) {
      warnings.push({ code: 'BAD_RESERVED', message: 'Rezervované miesto potrebuje "side" (left/right/top/bottom) a "width".' });
    }
  }

  return { blockers, warnings, spec: s };
}

/** Stable hash of everything that affects geometry. Workflow state is excluded. */
function specHash(spec) {
  const s = normalize(spec);
  const clean = JSON.parse(JSON.stringify(s, (k, v) => (k === '_resolvedCell' || k === '_cellCount' || k === 'workflow' ? undefined : v)));
  const stable = sortKeys(clean);
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16);
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k]);
    return out;
  }
  return v;
}

module.exports = {
  MATERIALS, BOLT_DATA, QUESTIONS, COMPONENT_ROLES,
  createDefault, normalize, validate, openQuestions, specHash,
  getPath, setPath, merge, isSet, cellCount, round,
};
