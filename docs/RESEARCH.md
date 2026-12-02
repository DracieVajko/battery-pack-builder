# Research notes

What this plugin's defaults are based on, what was actually read, and what is still
an assumption. Every claim below is marked with the source that carries it; anything
without a source is labelled as reasoning, not evidence.

Written 2026-11-26.

## Method

Reachable: direct HTTPS fetches of vendor pages, PDFs (parsed with `pdftotext`),
GitHub raw files, and the GitHub search API. Not reachable: DuckDuckGo HTML (rate
limited after the first query), Bing (returns unrelated results for long technical
queries), `repackr.com/js/app.js` (server times out), batteryuniversity.com (302 loop,
34-byte body), and every guessed datasheet URL that was not on a vendor CDN.

So the sources below are a small, verified set rather than a broad survey. Where a
number came from reading many sources over time rather than from a page fetched in
this session, it says so.

## Tools that do something similar

| Tool | What it does | What was taken from it |
|---|---|---|
| **forgent3d.com — 18650 battery holder generator** (fetched) | Browser generator: 3×5 plates by default, STEP/STL download, bore = cell Ø + clearance, lip over the cell end, 7–8 mm strip channels, plates tile on the pitch, staggered = half-pitch rows. | The geometry defaults: 0.3 mm bore clearance, 1.5 mm wall (min 1.0), 20.2 mm pitch for 18650, strip channel 8 × 0.8 mm, 3 mm lip, "plates tile on the pitch". Also the honesty of publishing a face count (188 faces / 30 true cylinders) as a quality claim. |
| **altrdev/cellalab** (README fetched) | Svelte configurator: S×P generation, hex or square layout, 14 commercial cells, pack current = min(cells, BMS), busbar strips with DXF/SVG/cut list, holder with clearance + fillet + chamfer, plate splitting "cuts run through the wall between cells". | The split rule (a cut must fall between pockets), the idea of a **busbar cut list** — added here as a strip cut table — and BMS current as a limiter for the pack current. |
| **raushanraja/lithium-pack-designer** (README fetched) | React/TS calculator + three.js visualiser, e-bike range estimator, STL export of holders and enclosure, 18650/21700/26650/32700, SVG layout export. | Confirmation of the feature set and of a disclaimer that has to be stated plainly: educational, not a safety case. |
| **AdrianJot/scad_18650_holder_generator** (SCAD fetched) | 2.5 kB OpenSCAD holder: `inside_diam = 18.7`, `wall = 0.64`, `height = 6`, `bottom_thickness = 0.3`, hex rows at `sqrt(d² − r²)`. | Independent confirmation of the hex row pitch: `sqrt(d² − (d/2)²) = d·√3/2`, the same formula the packer uses. Also that a printed wall is sized to the nozzle, not to a nominal value. |
| **repackr.com** | 18650 pack builder aimed at matching salvaged cells into groups by capacity. | Nothing — the algorithm bundle was not reachable. Its purpose (balancing a heterogeneous cell population) is a gap in this plugin: it assumes identical cells. |
| **Vruzend / NESE no-solder kits** | Compression-contact holders that need no spot welder. | Not adopted; noted as an alternative construction this planner does not model. |

## Verified numbers

| Fact | Value | Source | Confidence |
|---|---|---|---|
| 18650 size class | 18 mm diameter × 65.0 mm | Wikipedia, *18650 battery* | high |
| 18650 with protection circuit | ~68 mm long | Wikipedia, same article | medium (says "may be") |
| 18650 real diameter range | 18.4–18.6 mm at most | forgent3d generator page | medium (vendor statement) |
| 21700 max diameter | **21.7 mm** | Molicel INR21700 P42A datasheet (PDF) | high — primary |
| 21700 max height | **70.2 mm** | same datasheet | high |
| P42A mass | 70 g max | same datasheet | high |
| P42A continuous discharge | **45 A** | same datasheet | high |
| Cell holder bore | cell Ø + 0.3 mm | forgent3d | high (their default) |
| Wall between pockets | 1.5 mm default, **never under 1.0 mm** | forgent3d | high |
| 18650 holder pitch at those defaults | 20.2 mm | forgent3d | high |
| Holder pocket depth (their design) | 6 mm body, 0.3 mm floor | AdrianJot SCAD | medium |
| Strip channel | 7–8 mm wide, 0.8 mm deep | forgent3d | medium |
| Hex row pitch | p·√3/2 | AdrianJot SCAD formula | high (geometry) |

### Not verified in this session

- **Prismatic compression force.** The 3 000–4 000 N figure used as the EVE LF280K
  default comes from general LFP practice, not from a datasheet read here. Every
  guessed datasheet URL returned 404. Treat `prismaticClamp.forceN` as a number to
  replace with your own cell's spec.
- **Swelling allowance (2 %).** Same status: standard practice for LFP, not a quoted
  spec.
- **ISO 273 clearance holes.** The table in `spec.cjs` (M3 3.4, M4 4.5, M5 5.5,
  M6 6.6, M8 9.0) is the ISO 273 medium series, quoted from knowledge; no table page
  was reachable to cite. The numbers are long-standing and easy to check against a
  machinery handbook.
- **Vent area per cell (60 mm²).** No standard found that states it. It is a design
  heuristic: the free area needed so a single cell venting cannot pressurise the
  enclosure. Treat it as a starting point, and prefer a pressure-relief membrane when
  the pack must stay sealed.
- **Nickel strip ampacity (5 A/mm²).** Common practice, not a fetched table. Copper
  is quoted at 8–10 A/mm² in the same breath, which is why the check suggests copper
  past roughly 8 A per mm² of nickel.

## What changed in the plugin because of this

1. **Maximum dimensions are now the design basis.** `cells.cjs` carries `dMax` /
   `hMax` per cell; pockets, pitches and the depth check are built from those, not
   from the size-class name. A 21700 pocket is now Ø 21.7 + 2 × 0.3 = 22.3 mm, where
   it used to be built around 21.4 mm — 0.9 mm tighter than reality.
2. **Named cells.** `Molicel P42A`, `Samsung 30Q`, `Samsung 35E`, `LG MJ1`,
   `Sony VTC6`, `ANR26650M1B` carry real continuous currents, so the busbar check has
   something true to compare against.
3. **Holder defaults follow the commercial bracket.** Pocket clearance 0.3 mm, web
   between pockets 1.0 mm (was 0.4), floor 0.8 mm exposed as `holder.floorMm`.
   The pitch rises to keep the web, and the report says when it did.
4. **Tile cuts are placed in the gap between pockets** instead of at
   `plateWidth / tiles` — the old cut went straight through a pocket. When the grid
   is staggered there is no such gap, and that is now reported as
   `CUT_THROUGH_POCKET` with the suggested fixes rather than silently shipping a
   sliced pocket.
5. **Busbar cut list** in the report, per series group and per series link, adopted
   from what CellaLab exposes as a cut list.
6. **Two artifact bugs found by auditing the exported STL** (see
   `plugin/tests/artifact.mjs`): the lid and bottom panels came out with zero
   triangles because 111 vent holes and 12 bolt holes were joined into one
   self-intersecting cutter, and the assembly STL contained every panel twice (the
   flat original plus the placed copy). Both are fixed; the audit now checks the mesh
   rather than the code.

## Cell matching

Saved data joins a series string with one rule: the pack gives what its weakest group
gives. In parallel the same rule runs per cell: current divides by conductance, so a
group whose cells differ in IR puts more current through the lowest-IR cell, which
runs hotter, whose IR falls further. That is why matching balances two things at
once, and why with a wide cell population it cannot satisfy both.

What was read and adopted:

- **repackr.com** solves exactly this for salvaged cells (matching by capacity). Its
  bundle was not reachable, so the algorithm here is not a copy; the problem framing
  is the same.
- **CellaLab** checks for "unbalanced groups" and "polarity" as first-class pack
  checks, which is where the reporting requirement came from: show the spread, not
  just the assignment.

The search itself: a snake deal as the seed (sorted descending, dealt alternately),
then repeated best-swap improvement on a four-term objective, with the result
reported before and after. Capacity leads by weight because an uneven split costs
range on every cycle; IR matters for heat and ageing.

Not claimed: optimality. Multi-way partitioning is NP-hard, so the honest statement
is "better than any plain deal, verified not worse than one swap from the seed",
which is what `tests/matching.mjs` asserts.

## Deliberately not adopted

**Strip channels on the holder face.** forgent3d cuts 8 × 0.8 mm channels so the
nickel sits flush. Here the cell end is already flush with the outer face of the top
plate (the plate top is at the cell length), so a channel alone would drop the strip
*below* the weld surface unless the lip is stepped as well. Rather than ship a
half-copy of that geometry, the holder keeps the flush face and the report says the
strip sits on it.

**Cell matching for salvaged packs.** repackr solves a problem this planner ignores:
grouping cells of unequal capacity. Worth adding, and it would sit naturally next to
the series-order search, but it is a different calculation (capacity spread per
group), not a tweak.

## Where the numbers still come from reasoning, not sources

The 15.5 % packing gain is geometry, not a citation: circle packing fraction is
π/(2√3) = 90.69 % for hex and π/4 = 78.54 % for square, and 90.69/78.54 = 1.155.

The heat-up time is a lumped heat-capacity estimate (`m·c·ΔT / P`, c = 900 J/kg·K),
not a thermal model: it ignores losses, cell-to-cell gradients and the heater's own
thermal resistance. It answers "is this heater in the right order of magnitude",
nothing more.

The pressure figure for prismatic clamping is `F / (w·h)`; whether that pressure is
right is a datasheet question.

## Sources

Fetched 2026-11-26, in the order they were used:

- Wikipedia, *18650 battery* — https://en.wikipedia.org/wiki/18650_battery
- Molicel INR21700 P42A datasheet (PDF, parsed with pdftotext) —
  https://www.molicel.com/wp-content/uploads/INR21700P42A-V4-80092.pdf
- Forgent3D, *18650 battery holder generator* —
  https://www.forgent3d.com/en/generators/18650-battery-holder-generator
- CellaLab README — https://github.com/altrdev/cellalab
- Battery Pack Visualizer README — https://github.com/raushanraja/lithium-pack-designer
- OpenSCAD 18650 holder generator (2.5 kB, parameters read directly) —
  https://raw.githubusercontent.com/AdrianJot/scad_18650_holder_generator/master/18650_holder.scad
- rePackr — https://repackr.com/ (page only; the algorithm bundle was not reachable)

Reachable but not used: evebattery.com (no cell datasheet behind it without a
product path), energytoolbase.com (unrelated).

## Independent CAD check

The same holder geometry was rebuilt with build123d and checked by the `cad` skill's
manufacturing check rather than by this plugin's own code:

```
cad model dfm <id> --process printing --material petg
OK: printing fdm: 9378.59 mm3, 1 body(ies); overhangs under 45 deg 0 mm2;
    walls min 0.8, p05 0.8, median 0.8 mm; support ~0 mm3
```

A plate with Ø 22.3 mm blind pockets on a 23.3 mm staggered pitch and a 0.8 mm floor
prints without supports, and the 0.8 mm floor is the thinnest feature and passes. At
0.5 mm the check still passes, so `holder.floorMm` keeps 0.8 mm as a conservative
default rather than a hard floor imposed by the printer.
