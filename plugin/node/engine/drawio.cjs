'use strict';
/**
 * draw.io output.
 *
 * Produces three pages from one solve:
 *   Layout  - top view, every cell numbered and coloured by its series group
 *   Rez     - X-Z section, so cell length, plates and anything on top are visible
 *   Zapojenie - electrical scheme: groups in a chain, balance leads, main leads
 *
 * Two artefacts come out of the same model: the full `.drawio` file (File > Open)
 * and a bare `<mxGraphModel>` that can be pasted into Extras > Edit Diagram.
 * Both are plain uncompressed XML - no base64, no deflate, so the file stays
 * readable and diffable.
 */

const { round } = require('./spec.cjs');

const SCALE = 1.0; // px per mm
const PAD = 60;

const PALETTE = [
  '#dae8fc', '#d5e8d4', '#ffe6cc', '#f8cecc', '#e1d5e7', '#d0f0f0', '#fff2cc', '#f5d9ef',
];
const STROKE = [
  '#6c8ebf', '#82b366', '#d79b00', '#b85450', '#9673a6', '#0f8b8d', '#d6b656', '#b5739f',
];

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/\n/g, '&lt;br&gt;');
}

function vertex(id, value, style, x, y, w, h, parent) {
  return '<mxCell id="' + id + '" value="' + esc(value) + '" style="' + style + '" vertex="1" parent="' + (parent || '1') + '">' +
    '<mxGeometry x="' + round(x, 2) + '" y="' + round(y, 2) + '" width="' + round(w, 2) + '" height="' + round(h, 2) + '" as="geometry"/>' +
    '</mxCell>';
}

function edge(id, style, pts, label) {
  const [s, ...rest] = pts;
  const t = rest.pop();
  const mids = rest.map((p) => '<mxPoint x="' + round(p.x, 2) + '" y="' + round(p.y, 2) + '"/>').join('');
  return '<mxCell id="' + id + '" value="' + esc(label || '') + '" style="' + style + '" edge="1" parent="1">' +
    '<mxGeometry relative="1" as="geometry">' +
    '<mxPoint x="' + round(s.x, 2) + '" y="' + round(s.y, 2) + '" as="sourcePoint"/>' +
    '<mxPoint x="' + round(t.x, 2) + '" y="' + round(t.y, 2) + '" as="targetPoint"/>' +
    (mids ? '<Array as="points">' + mids + '</Array>' : '') +
    '</mxGeometry></mxCell>';
}

function model(cells, pageW, pageH) {
  return '<mxGraphModel dx="1200" dy="800" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" ' +
    'fold="1" page="1" pageScale="1" pageWidth="' + Math.ceil(pageW) + '" pageHeight="' + Math.ceil(pageH) + '" math="0" shadow="0">' +
    '<root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells.join('') + '</root></mxGraphModel>';
}

/* ------------------------------------------------------------------ */
/* Page 1: top view                                                    */
/* ------------------------------------------------------------------ */

function layoutPage(spec, layout, wiring) {
  const W = spec.envelope.width;
  const H = spec.envelope.height;
  const parts = [];
  const ox = PAD;
  const oy = PAD;
  // draw.io y grows downwards; flip so the layout reads like a plan view.
  const fy = (y) => oy + (H - y) * SCALE;

  parts.push(vertex('title', spec.title || 'Battery pack', 'text;html=1;align=left;verticalAlign=top;fontSize=16;fontStyle=1;', ox, oy - 40, 600, 30));

  const sub = (spec.cells.series + 'S' + spec.cells.parallel + 'P × ' + spec._resolvedCell.label +
    '  ·  ' + (wiring ? wiring.ordering : '') + '  ·  ' + (layout.plan.mode) +
    (layout.plan.layers > 1 ? ' × ' + layout.plan.layers + ' vrstiev' : ''));
  parts.push(vertex('sub', sub, 'text;html=1;align=left;verticalAlign=top;fontSize=11;fontColor=#666666;', ox, oy - 18, 700, 20));

  // envelope
  parts.push(vertex('env', '', 'rounded=0;whiteSpace=wrap;html=1;fillColor=none;strokeColor=#333333;strokeWidth=2;dashed=0;', ox, fy(H), W * SCALE, H * SCALE));
  parts.push(vertex('envlabel', 'vnútro ' + W + ' × ' + H + ' × ' + spec.envelope.depth + ' mm', 'text;html=1;align=right;verticalAlign=bottom;fontSize=9;fontColor=#666666;', ox, fy(0) + 2, W, 16));

  // usable area and reserved strips
  const u = layout.usable;
  parts.push(vertex('usable', '', 'rounded=0;html=1;fillColor=none;strokeColor=#999999;dashed=1;dashPattern=4 4;', ox + u.x, fy(u.y + u.h), u.w, u.h));
  (spec.envelope.reserved || []).forEach((r, i) => {
    if (!r || !r.side) return;
    const w = Number(r.width);
    if (!isFinite(w)) return;
    let x;
    let y;
    let rw;
    let rh;
    if (r.side === 'left') { x = 0; y = 0; rw = w; rh = H; }
    else if (r.side === 'right') { x = W - w; y = 0; rw = w; rh = H; }
    else if (r.side === 'bottom') { x = 0; y = 0; rw = W; rh = w; }
    else { x = 0; y = H - w; rw = W; rh = w; }
    parts.push(vertex('res' + i, '', 'rounded=0;html=1;fillColor=#f2f2f2;strokeColor=none;opacity=60;', ox + x, fy(y + rh), rw, rh));
    parts.push(vertex('resl' + i, r.label || 'rezerva', 'text;html=1;align=center;fontSize=9;fontColor=#999999;', ox + x, fy(y + rh), rw, rh));
  });

  // holder plate outline
  if (layout.holder && layout.holder.enabled) {
    const h = layout.holder;
    const px = layout.planBlock.x - h.borderMm;
    const py = layout.planBlock.y - h.borderMm;
    parts.push(vertex('holder', '', 'rounded=0;html=1;fillColor=#f7f7f7;strokeColor=#bbbbbb;dashed=1;', ox + px, fy(py + h.plateH), h.plateW, h.plateH));
    parts.push(vertex('holderl', 'držiak', 'text;html=1;align=left;verticalAlign=top;fontSize=8;fontColor=#aaaaaa;', ox + px + 2, fy(py + h.plateH) + 1, 80, 12));
  }

  // cells
  const cell = spec._resolvedCell;
  const isCyl = cell.format === 'cylindrical';
  const lying = layout.orientation.axis === 'x';
  for (const c of layout.cells) {
    const g = c.group == null ? 0 : c.group;
    const fill = PALETTE[g % PALETTE.length];
    const stroke = STROKE[g % STROKE.length];
    const label = String(c.i + 1);
    const fw = lying ? cell.h : (isCyl ? cell.d : cell.w);
    const fh = lying ? (isCyl ? cell.d : cell.t) : (isCyl ? cell.d : cell.t);
    if (isCyl && !lying) {
      parts.push(vertex('c' + c.i, label,
        'ellipse;whiteSpace=wrap;html=1;fillColor=' + fill + ';strokeColor=' + stroke + ';fontSize=7;',
        ox + c.x - fw / 2, fy(c.y + fh / 2), fw, fh));
    } else {
      parts.push(vertex('c' + c.i, label,
        'rounded=1;arcSize=30;whiteSpace=wrap;html=1;fillColor=' + fill + ';strokeColor=' + stroke + ';fontSize=7;',
        ox + c.x - fw / 2, fy(c.y + fh / 2), fw, fh));
    }
  }

  // series links between groups (thin dashed, so the chain is readable)
  if (wiring) {
    const byIndex = new Map(layout.cells.map((c) => [c.i, c]));
    wiring.series.forEach((link, k) => {
      const a = byIndex.get(link.from);
      const b = byIndex.get(link.to);
      if (!a || !b) return;
      parts.push(edge('sl' + k, 'endArrow=classic;html=1;strokeColor=#b85450;strokeWidth=1.5;dashed=1;rounded=1;',
        [{ x: ox + a.x, y: fy(a.y) }, { x: ox + b.x, y: fy(b.y) }]));
    });
  }

  // components
  for (const c of layout.components) {
    const style = c.face === 'top'
      ? 'rounded=0;whiteSpace=wrap;html=1;fillColor=#e1d5e7;strokeColor=#9673a6;dashed=1;opacity=70;fontSize=9;'
      : 'rounded=0;whiteSpace=wrap;html=1;fillColor=#e1d5e7;strokeColor=#9673a6;fontSize=9;';
    parts.push(vertex('comp-' + c.id, c.label + (c.face === 'top' ? ' (na článkoch)' : '') + '\n' + c.w + '×' + c.h, style, ox + c.x, fy(c.y + c.h), c.w, c.h));
  }

  // fasteners
  if (layout.fasteners && layout.fasteners.positions) {
    for (let i = 0; i < layout.fasteners.positions.length; i++) {
      const p = layout.fasteners.positions[i];
      const dd = Math.max(6, layout.fasteners.holeDiameter);
      parts.push(vertex('b' + i, '', 'ellipse;html=1;fillColor=#ffffff;strokeColor=#333333;strokeWidth=1;', ox + p.x - dd / 2, fy(p.y) - dd / 2, dd, dd));
    }
  }

  // vents
  if (layout.vents && layout.vents.enabled) {
    layout.vents.holes.forEach((h, i) => {
      parts.push(vertex('v' + i, '', 'ellipse;html=1;fillColor=none;strokeColor=#7ea6e0;dashed=1;', ox + h.x - h.d / 2, fy(h.y) - h.d / 2, h.d, h.d));
    });
  }

  // legend
  const legendX = ox + W * SCALE + 40;
  parts.push(vertex('legtitle', 'Skupiny', 'text;html=1;align=left;fontSize=12;fontStyle=1;', legendX, oy - 10, 160, 20));
  const groups = (wiring && wiring.groups) || [];
  groups.forEach((g, i) => {
    parts.push(vertex('lg' + i, g.label + ' · ' + g.polarity + ' · ' + g.cells.length + ' čl.',
      'rounded=0;whiteSpace=wrap;html=1;fillColor=' + PALETTE[i % PALETTE.length] + ';strokeColor=' + STROKE[i % STROKE.length] + ';fontSize=9;align=left;spacingLeft=4;',
      legendX, oy + 12 + i * 20, 150, 18));
  });
  const noteY = oy + 24 + groups.length * 20;
  parts.push(vertex('legendnote',
    'S = séria (číslovanie skupín), farba = skupina.\nSivá bodkovaná plocha = rezervované miesto.\n' +
    'Modré prerušované krúžky = odvetranie.\n' +
    (wiring && wiring.pattern === 'alternate' ? 'Polarita sa strieda po skupinách (+/−hore), aby sériové spoje ostali na jednej strane.' : 'Všetky články rovnako otočené: sériové spoje musia obísť hranu bloku.'),
    'text;html=1;align=left;verticalAlign=top;fontSize=9;fontColor=#666666;', legendX, noteY, 260, 120));

  return model(parts, W * SCALE + 480, H * SCALE + 2 * PAD + 40);
}

/* ------------------------------------------------------------------ */
/* Page 2: section                                                     */
/* ------------------------------------------------------------------ */

function sectionPage(spec, layout) {
  const W = spec.envelope.width;
  const D = spec.envelope.depth;
  const parts = [];
  const ox = PAD;
  const oy = PAD + 20;
  const fy = (z) => oy + (D - z) * SCALE;

  parts.push(vertex('t2', 'Rez X-Z (pohľad na šírku a hĺbku)', 'text;html=1;align=left;fontSize=14;fontStyle=1;', ox, oy - 40, 500, 24));
  parts.push(vertex('env2', '', 'rounded=0;html=1;fillColor=none;strokeColor=#333333;strokeWidth=2;', ox, fy(D), W * SCALE, D * SCALE));

  // cells as their X-Z silhouette
  const isCyl = spec._resolvedCell.format === 'cylindrical';
  const ux = isCyl ? spec._resolvedCell.d : spec._resolvedCell.w;
  const uz = isCyl ? spec._resolvedCell.d : spec._resolvedCell.t;
  const hl = spec._resolvedCell.h;
  for (const c of layout.cells) {
    const g = c.group == null ? 0 : c.group;
    const upright = layout.orientation.axis === 'z';
    const x = upright ? c.x - ux / 2 : c.x - hl / 2;
    const w = upright ? ux : hl;
    const z0 = upright ? c.z - hl / 2 : c.z - uz / 2;
    const h = upright ? hl : uz;
    parts.push(vertex('s' + c.i, '', 'rounded=1;html=1;fillColor=' + PALETTE[g % PALETTE.length] + ';strokeColor=' + STROKE[g % STROKE.length] + ';',
      ox + x, fy(z0 + h), w, h));
  }

  // holder plates
  if (layout.holder && layout.holder.enabled) {
    for (const p of layout.holder.plates) {
      parts.push(vertex('hp' + p.id, '', 'rounded=0;html=1;fillColor=#d5d5d5;strokeColor=#888888;',
        ox + layout.planBlock.x - layout.holder.borderMm, fy((p.z) + p.thickness), layout.holder.plateW, p.thickness));
    }
  }

  // components on the stack
  for (const c of layout.components) {
    if (c.face !== 'top') continue;
    parts.push(vertex('sc-' + c.id, c.label, 'rounded=0;html=1;fillColor=#e1d5e7;strokeColor=#9673a6;fontSize=8;',
      ox + c.x, fy(c.z + c.h), c.w, c.h));
  }

  const dims = [
    ['h', 'výška stavby ' + round(layout.block.z1, 1) + ' mm'],
    ['d', 'hĺbka ' + D + ' mm'],
    ['w', 'šírka ' + W + ' mm'],
  ];
  parts.push(vertex('dim1', dims[1][1], 'text;html=1;fontSize=9;fontColor=#666666;', ox, fy(0) + 4, 300, 16));
  parts.push(vertex('dim2', dims[0][1], 'text;html=1;fontSize=9;fontColor=#666666;', ox + W + 8, fy(layout.block.z1), 200, 16));

  return model(parts, W * SCALE + 320, D * SCALE + 2 * PAD);
}

/* ------------------------------------------------------------------ */
/* Page 3: electrical schematic                                        */
/* ------------------------------------------------------------------ */

function wiringPage(spec, layout, wiring) {
  const parts = [];
  const groups = wiring ? wiring.groups : [];
  const cols = Math.min(6, Math.max(1, Math.ceil(Math.sqrt(groups.length))));
  const bw = 150;
  const bh = 56;
  const gapX = 70;
  const gapY = 90;
  const ox = PAD;
  const oy = PAD + 30;

  parts.push(vertex('t3', 'Zapojenie: ' + spec.cells.series + 'S' + spec.cells.parallel + 'P', 'text;html=1;align=left;fontSize=14;fontStyle=1;', ox, oy - 45, 500, 24));
  parts.push(vertex('t3b', 'Poradie skupín: ' + (wiring ? wiring.ordering : '-') + ' · polarita ' + (wiring ? wiring.pattern : '-'),
    'text;html=1;align=left;fontSize=10;fontColor=#666666;', ox, oy - 22, 600, 18));

  const pos = [];
  groups.forEach((g, i) => {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const x = ox + col * (bw + gapX);
    const y = oy + row * (bh + gapY);
    pos.push({ x, y, cx: x + bw / 2, cy: y + bh / 2 });

    const fill = PALETTE[i % PALETTE.length];
    const stroke = STROKE[i % STROKE.length];
    parts.push(vertex('g' + i, g.label + '\n' + g.cells.length + '× paralelne\n' + g.polarity.replace('up', 'hore '),
      'rounded=0;whiteSpace=wrap;html=1;fillColor=' + fill + ';strokeColor=' + stroke + ';fontSize=9;', x, y, bw, bh));
    // terminal markers
    parts.push(vertex('gp' + i, '+', 'ellipse;whiteSpace=wrap;html=1;fillColor=#ff0000;strokeColor=none;fontColor=#ffffff;fontSize=11;fontStyle=1;', x + bw - 9, y - 9, 18, 18));
    parts.push(vertex('gn' + i, '−', 'ellipse;whiteSpace=wrap;html=1;fillColor=#000000;strokeColor=none;fontColor=#ffffff;fontSize=11;fontStyle=1;', x - 9, y - 9, 18, 18));
  });

  // series chain
  for (let i = 0; i + 1 < groups.length; i++) {
    const a = pos[i];
    const b = pos[i + 1];
    const sameRow = Math.abs(a.y - b.y) < 1;
    const style = 'endArrow=classic;html=1;strokeColor=#333333;strokeWidth=2;rounded=1;';
    if (sameRow) {
      parts.push(edge('e' + i, style, [
        { x: a.x + bw + 9, y: a.y + bh / 2 - 0 },
        { x: a.x + bw + gapX / 2, y: a.y + bh / 2 + 20 },
        { x: b.x - gapX / 2, y: b.y + bh / 2 + 20 },
        { x: b.x - 9, y: b.y + bh / 2 },
      ]));
    } else {
      // end of a row wraps back to the start of the next row
      parts.push(edge('e' + i, style, [
        { x: a.x + bw + 9, y: a.y + bh / 2 },
        { x: a.x + bw + gapX / 2, y: a.y + bh / 2 },
        { x: a.x + bw + gapX / 2, y: b.y + bh / 2 },
        { x: b.x - 9, y: b.y + bh / 2 },
      ]));
    }
  }

  // BMS block
  const bms = (layout.components || []).find((c) => c.role === 'bms');
  const lastRow = Math.floor(Math.max(0, groups.length - 1) / cols);
  const bmsY = oy + (lastRow + 1) * (bh + gapY) + 10;
  const bmsX = ox + 40;
  parts.push(vertex('bms', (bms ? bms.label : 'BMS') + '\n' + (bms ? bms.w + '×' + bms.h + '×' + bms.d + ' mm' : 'nie je zadaná'),
    'rounded=1;whiteSpace=wrap;html=1;fillColor=#ffe6cc;strokeColor=#d79b00;fontSize=10;fontStyle=1;', bmsX, bmsY, 190, 70));

  // balance leads
  groups.forEach((g, i) => {
    const p = pos[i];
    parts.push(edge('bl' + i, 'endArrow=none;html=1;strokeColor=#7ea6e0;strokeWidth=1;dashed=1;rounded=1;', [
      { x: p.cx, y: p.y + bh },
      { x: p.cx, y: p.y + bh + 22 + (i % 3) * 6 },
      { x: bmsX + 95, y: p.y + bh + 22 + (i % 3) * 6 },
      { x: bmsX + 95, y: bmsY },
    ], i === 0 ? 'B−' : 'B' + i));
  });

  // main leads + fuse + connector
  const conn = (layout.components || []).find((c) => c.role === 'connector');
  const connX = bmsX + 300;
  parts.push(vertex('conn', (conn ? conn.label : 'konektor'), 'rounded=0;whiteSpace=wrap;html=1;fillColor=#d5e8d4;strokeColor=#82b366;fontSize=10;', connX, bmsY + 10, 120, 50));
  if (spec.safety.fuse) {
    parts.push(vertex('fuse', 'F ' + spec.safety.fuse, 'rounded=0;whiteSpace=wrap;html=1;fillColor=#f8cecc;strokeColor=#b85450;fontSize=9;', bmsX + 220, bmsY + 20, 60, 30));
  }
  parts.push(edge('mainp', 'endArrow=classic;html=1;strokeColor=#b85450;strokeWidth=2.5;rounded=1;', [
    { x: pos[pos.length - 1].x + bw - 18, y: pos[pos.length - 1].y - 18 },
    { x: pos[pos.length - 1].x + bw - 18, y: bmsY - 28 },
    { x: connX - 10, y: bmsY - 28 },
    { x: connX - 10, y: bmsY + 35 },
  ], 'B+'));
  parts.push(edge('mainn', 'endArrow=classic;html=1;strokeColor=#333333;strokeWidth=2.5;rounded=1;', [
    { x: bmsX + 190, y: bmsY + 45 },
    { x: bmsX + 210, y: bmsY + 45 },
    { x: connX - 10, y: bmsY + 45 },
  ], 'P−'));

  const notes = [
    'Každá skupina = ' + spec.cells.parallel + ' článkov paralelne (spojené na oboch stranách).',
    'Sériový spoj vedie z + skupiny do − nasledujúcej skupiny.',
    wiring && wiring.pattern === 'alternate'
      ? 'Polarita sa strieda: + a − sú pri sebe na tej istej strane, spoj je krátky.'
      : 'Polarita je rovnaká: spoj musí obísť hranu bloku.',
    'Balancné vodiče (' + groups.length + ') idú do BMS; dĺžka ~' + (wiring ? wiring.cables.balanceMm : '?') + ' mm.',
  ];
  parts.push(vertex('notes', notes.join('\n'), 'text;html=1;align=left;verticalAlign=top;fontSize=9;fontColor=#666666;', bmsX, bmsY + 90, 460, 90));

  return model(parts, Math.max(connX + 300, cols * (bw + gapX) + 2 * PAD), bmsY + 220);
}

/* ------------------------------------------------------------------ */

function buildDrawio(spec, layout, wiring) {
  const pages = [
    { id: 'layout', name: 'Layout', xml: layoutPage(spec, layout, wiring) },
    { id: 'section', name: 'Rez', xml: sectionPage(spec, layout) },
    { id: 'wiring', name: 'Zapojenie', xml: wiringPage(spec, layout, wiring) },
  ];
  const file = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<mxfile host="cindy" agent="battery-pack-builder" type="device">' +
    pages.map((p) => '<diagram id="' + p.id + '" name="' + esc(p.name) + '">' + p.xml + '</diagram>').join('') +
    '</mxfile>';
  return {
    file,
    layoutModel: pages[0].xml,
    wiringModel: pages[2].xml,
    pages: pages.map((p) => p.name),
  };
}

module.exports = { buildDrawio };
