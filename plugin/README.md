# Battery Pack Builder

Design a battery pack around the space you actually have. You give the inner
dimensions of the envelope, the cells, the BMS and the constraints; the plugin
interviews you for what is missing, places every cell, works out the series chain
and cable runs, checks the result, shows it as a draw.io drawing, and only builds
STL parts after you approve that exact design.

Works on the machine where Cindy runs. Nothing is uploaded anywhere; there is no
network access at all.

## What it produces

| File | What it is |
|---|---|
| `spec.json` | Everything you told it. Hand-editable; re-solve after editing. |
| `report.md` | The full report: placement, checks, BOM, cut list, mass, ASCII plan. |
| `layout.drawio` | Three pages — **Layout** (top view, cells numbered and coloured by series group), **Rez** (X–Z section), **Zapojenie** (electrical scheme with balance leads). |
| `layout-paste.xml` | The same layout page as a bare `<mxGraphModel>` for draw.io → *Extras → Edit Diagram*. |
| `stl/*.stl` | One file per part, plus `assembly.stl` for the whole pack. |
| `preview.png` | Render of the assembly. |

## The interview

The first pass asks only what blocks the geometry: the three inner dimensions, the
cell type, S and P, and the continuous load current. Everything else — wall
material, sheet thickness, tolerances, spacing, vents, cooling, heating, bolts,
compression force — comes with a default you can accept in one sentence. Every
question carries the reason it is being asked, because "how much gap between the
cells" is only answerable once you know it decides whether air can flow.

## What the solver decides, and how it says so

- **Upright or lying**, and **grid or offset rows** (offset rows hold ~15.5 % more
  cells in the same area; a grid is simpler to wire).
- **Polarity**: alternating group by group keeps both ends of a series link on the
  same face, at the cost of half the cells venting downward — the report says which
  way it went.
- **Cell matching**: given measured capacity (mAh) and internal resistance (mΩ) for
  each cell, it distributes them into S groups of P and improves the arrangement by
  swaps — balancing the groups against each other and the cells inside a group
  against each other. The saved result replaces the catalogue figures in the report.
- **Series order**: four traversals are compared and the shortest busbar chain
  wins, with the alternatives listed so the saving is visible.
- **Component placement**: connectors, switches and displays go to a wall; the BMS
  goes above the cells when there is height, otherwise beside them.
- **Checks**: block inside the box, holder inside the print bed (or split into
  tiles), bolt holes that do not cut a cell pocket, vent area against cell count,
  nickel cross-section against load current, heater power against mass, centre of
  gravity, BMS rating against load.

Blocking errors stop the approval. Warnings do not — they are judgement calls for
you to accept or fix.

## Approval gate

`battery_solve` is free to run. `battery_build` refuses unless the current spec is
exactly the one that was approved, so changing a dimension after the fact cannot
silently produce a different pack. Changing anything sends the project back to
editing.

## Blender

STL generation uses Blender in background mode (4.2 and newer; tested on 5.3), in two
passes: parts and assembly first, then a separately timed preview render of that
assembly. A preview that hangs is killed and reported as a warning; the STL files are
already on disk by then. If Blender is not installed, everything else still works and
the build step returns the exact command to run yourself — the job file with every
hole coordinate is already written next to it.

The executable is found automatically under `Program Files/Blender Foundation`. To
use a different one, set it in the plugin settings or in `BLENDER_EXE`.

## Limits

The checks are engineering heuristics, not certification: no IEC 62133-2, no
UL 2054, no EN 50604, no short-circuit current, no thermal-runaway propagation, no
drop mechanics, no weld quality. Printed masses are estimates. Verify your cell and
BMS datasheets, size the fuse, and measure temperature at the first charge.
