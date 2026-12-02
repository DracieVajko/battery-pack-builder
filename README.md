# Battery Pack Builder

![tests](https://github.com/DracieVajko/battery-pack-builder/actions/workflows/tests.yml/badge.svg)

A Cindy plugin that designs a battery pack around the space you actually have:
you give the inner envelope, the cells, the BMS and the constraints, it interviews
you for what is missing, places every cell, works out the series chain and cable
runs, checks the result against real numbers, shows it as a draw.io drawing, and
builds STL parts only after you approve that exact design.

Everything runs locally. The plugin declares no network access at all.

## What a session looks like

```
you   I have 300 x 155 x 95 mm inside the frame and 52x 21700.
      40 A continuous, 13S4P. BMS is a JBD 60 A, XT60, main switch, small OLED.

tool  battery_questions        -> envelope, cells, BMS, thermal, vents, bolts
you   hold on, is 0.6 mm between cells enough?

tool  (explains that a printed holder needs a plastic web between pockets, so the
       pitch gets raised; asks about cooling, vents and whether the pack must be
       sealed)

tool  battery_solve            -> verdict ready, layout.drawio, ASCII plan,
                                  1257 mm of nickel, 1207 mm of balance leads,
                                  one warning about cells venting downward
you   looks good, build it

tool  battery_review  approve  -> needs the design hash from the solve
tool  battery_build            -> 8 parts, all watertight, preview render
```

## What it decides, and how it says so

| Decision | What the solver does |
|---|---|
| Upright or lying cells | Tries both, keeps what fits, prefers upright (one holder pair, one terminal face). |
| Grid or offset rows | Offset rows hold ~15.5 % more cells in the same area (90.7 % vs 78.5 % circle packing); defaults to the denser one and says when a grid is the better trade. |
| Polarity | Alternating per series group keeps both ends of a series link on one face; half the cells then vent downward, which is reported. |
| Series order | Four traversals compared, shortest busbar chain wins, alternatives listed with their cost. |
| Components | Connectors, switches and displays to a wall; BMS above the cells when there is height, otherwise beside. |
| Cell matching | Measured capacity and IR are distributed into S groups of P, balancing group equality and within-group similarity; the report then describes the pack the cells actually make. |
| Checks | Block in the box, holder within the print bed (or split into tiles, with the cut placed between pockets), bolt holes clear of cell pockets, vent area vs cell count, nickel cross-section vs load current, heater power vs mass, centre of gravity, BMS rating vs load. |

## Grounded in sources, not in guesses

`docs/RESEARCH.md` records what was actually read: the Molicel P42A datasheet
(21.7 mm max diameter, 70.2 mm max height, 45 A continuous), a commercial holder
generator's defaults (0.3 mm bore clearance, 1.5 mm wall, "never under 1 mm"), an
OpenSCAD holder's hex pitch formula, and three similar tools. It also lists what
could **not** be verified — prismatic compression force, vent area per cell, ISO 273
clearance tables — so the plugin does not present those as anything more than
engineering defaults.

The consequence in the code: pockets and pitches are built from a cell's **maximum**
diameter, not its size-class name. A 21700 pocket is Ø 22.3 mm (21.7 + 2 × 0.3), which
is what a caliper actually finds.

## Install

A Cindy plugin package (`.cindy`) is produced by the host, not by this repo — see
`AGENTS.md`. From source: point Cindy at the `plugin/` folder, or build a package
with the plugin-authoring tools.

Requirements:

- Cindy with the Node worker capability (on-demand process, no extra install).
- Blender 4.2 or newer for STL and the preview render. Optional: without it the
  solve, report and draw.io output still work, and the build step returns the exact
  command to run yourself.

## Layout

```
plugin/
  ghost.json              manifest: 8 tools, 1 bundled skill, node worker, 2 kv settings
  main.js                 sandbox brain: tool dispatch over cindy.node.request
  panel.html/.js/.css     read-only project list in the sidebar
  settings.html/.js       project folder and Blender path
  node/
    worker.cjs            JSON-RPC over stdio; owns files and geometry
    engine/
      cells.cjs           cell catalogue, nominal dimensions
      spec.cjs            defaults, question table, validation, design hash
      packing.cjs         circle/box packing, grid and offset rows, clamp stacks
      layout.cjs          3-D placement, components, holder tiles, fasteners, vents
      wiring.cjs          series/parallel grouping, polarity, busbar and cable lengths
      checks.cjs          engineering checks with severities
      bom.cjs             parts list, sheet cut list, printed volume and mass
      drawio.cjs          three-page draw.io and the paste-in model
      report.cjs          Markdown report and the ASCII plan
      cad.cjs             part generation and the Blender job
      blender_build.py    runs inside Blender: holes, STL export, render
      project.cjs         project folders, solve, approval gate, build
      matching.cjs        cell matching by capacity and IR
  skills/battery-pack-builder/SKILL.md   agent workflow: interview, show, approve
examples/                 two complete specs to start from
```

## Output per project

```
Documents/CindyBattery/<project>/
  spec.json          your input, hand-editable
  design.json        the solved model
  report.md          placement, checks, BOM, strip cut list, ASCII plan
  layout.drawio      Layout / Rez / Zapojenie
  layout-paste.xml   for draw.io > Extras > Edit Diagram
  build-job.json     every hole coordinate, written before Blender runs
  stl/*.stl          after an approved build
  preview.png        after an approved build
```

## Tests

```
cd plugin
node tests/smoke.mjs              # 58 behavioural checks against the real worker
BP_BUILD=1 node tests/smoke.mjs   # also runs Blender if it is installed
node tests/artifact.mjs           # builds a pack, then audits the STL files themselves
node tests/matching.mjs           # cell matching, cross-checked against a brute force
python tests/check_manifest.py    # manifest, skill, dispatch and source assertions
node --check main.js && node --check panel.js && node --check settings.js
```

CI runs the same suites on every push: engine, matcher and manifest without
Blender, then the STL audit against **Blender 4.2 LTS and 5.3** — which is why the
Blender script probes for both the old `export_mesh.stl` and the new `wm.stl_export`
operators.

`tests/artifact.mjs` is the one that reads the shipped mesh instead of the code: it
parses the binary STL, pairs every edge to prove the mesh is closed, compares the
solid volume with the analytic plate-minus-holes, and probes the surface at each
pocket centre and between neighbouring pockets. It has already found an empty panel
(a self-intersecting cutter) and duplicated panels in the assembly.

## Limits — read this before building a pack

The checks are engineering heuristics, not certification. They do not cover
IEC 62133-2, UL 2054 or EN 50604, short-circuit current, thermal-runaway
propagation, drop mechanics or weld quality, and the printed masses are estimates
from solid volume, not a slicer. Cell dimensions in the catalogue are nominal.
Verify your cell and BMS datasheets, size the fuse, and measure temperature at the
first charge.
