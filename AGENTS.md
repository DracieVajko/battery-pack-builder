# AGENTS.md — Battery Pack Builder

Maintainer notes. They live outside `plugin/`, so they never ship inside the
package the marketplace installs.

`plugin/main.js` is browser-style ES2020 in the sandbox: no Node APIs, no imports,
no bundler. The real work is in `plugin/node/worker.cjs` and `plugin/node/engine/`,
which run as a plain Node process with filesystem access and the ability to start
Blender.

## Run the tests before and after any change

```
cd plugin
node tests/smoke.mjs              # 58 behavioural checks, drives the worker over stdio
BP_BUILD=1 node tests/smoke.mjs   # the same plus a real Blender build
node tests/artifact.mjs           # builds, then audits the exported STL files
python tests/check_manifest.py    # manifest, skill frontmatter, tool dispatch, sources
node --check main.js && node --check panel.js && node --check settings.js
```

All three pass right now. If a change makes one fail, the change is wrong — the
suite encodes behaviour a user would notice (every cell placed, every group
complete, a layout inside the box, a well-formed draw.io file, a build that is
refused before approval).

## Hard invariants

1. **Nothing is built before the user approves that exact design.**
   `battery_solve` writes a `designHash` over the spec; `battery_review approve`
   must present the same hash; `battery_build` refuses anything else. A spec patch
   clears the approval. Never add a path that reaches `cad.runBlender` without that
   gate — a battery holder that fits the wrong cell is a fire risk, not a bug.

2. **Design against the maximum cell, never the size class.** `cells.cjs` carries
   `dMax` / `hMax` next to `d` / `h`: pockets, pitches and the depth check use the
   maximum a datasheet guarantees (a 21700 is 21.7 mm across, not 21.4). Dropping
   back to nominal silently tightens every pocket by ~0.9 mm. `check_manifest.py`
   fails if a cylindrical preset has no `dMax`.

3. **A printed plate is split between pockets, not through them.** `planCuts`
   searches for the widest gap near the ideal cut and reports the clearance it
   achieved. A staggered grid has no such gap; that surfaces as
   `CUT_THROUGH_POCKET` with the options, never as a quietly sliced pocket.

4. **Geometry that cannot work is reported, never fudged.** No-fits return a
   `NO_FIT` with the missing millimetres. The packing solver raises the cell pitch
   when a printed holder cannot keep a web between pockets, and says so through
   `GAP_RAISED`. Silently shrinking a pocket or moving a bolt is banned; the bolt
   placer drops a candidate position instead and reports the real count.

5. **The spec is the only input.** Everything else is derived, so `specHash` over a
   key-sorted copy is a safe fingerprint. Do not put timestamps or derived numbers
   into the hash input.

6. **`ghost.json` is a contract.** `skill.items[].name` and `.description` must stay
   byte-identical to the SKILL.md frontmatter (`check_manifest.py` compares them),
   `whenToUse` may only list situations (no "must"/"never" rules), and every tool
   needs a `case` in `main.js`. `setup.requires` is `[]` on purpose: the plugin also
   works without Blender.

7. **No network, no secrets, no task authority.** The manifest declares neither
   `network` nor an `fs` capability. The worker writes inside the configured project
   folder and nowhere else, and it is called without a `callId` because it needs no
   authority borrowed from the current task.

8. **Units are millimetres everywhere.** Cells, envelopes, holes, pitches, cable
   lengths. Currents in amperes, forces in newtons, torques in N·m. Do not add a
   units switch: it doubles the surface for a mistake with no benefit.

9. **The docs describe what the code does.** If the approval gate changes, the
   README, the skill and the tool descriptions change with it.

## Matching has one rule the tests enforce

`matching.cjs` was rewritten three times because the fast versions kept a running
total and a scratch array, and both went stale in ways that silently switched the
search off — it reported "no improving swap" while a brute force found one. The
version that ships recomputes the whole objective for every candidate, applies the
best swap, and repeats. It is slower and it is right.

The same search is also compiled from Rust to `matching_solver.wasm`
(`rust/matching-solver/`, zero dependencies): `matching-wasm.cjs` loads it and
`improve()` uses it when present, with the JavaScript search as the fallback. It
is an accelerator only — same algorithm, same full recompute, ~2.5x faster on
large packs. Rebuild with `rust/build-wasm.ps1` (or `.sh`); run
`BP_NO_WASM=1 node tests/matching.mjs` to prove the fallback still passes.

`tests/matching.mjs` does not trust the search: it recomputes the objective with an
independent implementation and asserts the result is at least as good as the best
single swap from the seed. Anyone tempted to reintroduce incremental scoring should
keep that test green — that is the exact bug it was written to catch.

The objective has four terms on purpose: group capacity equality and group IR
equality (a series string is limited by its weakest group), plus within-group
capacity and IR spread (in parallel, current divides by conductance). Capacity leads
by weight because imbalance costs range on every cycle.

## Blender specifics

- Two passes, never one. The parts pass writes STL and a `build-result.json` with
  `render: null`; the preview is a second Blender process that imports
  `stl/assembly.stl` and draws it under its own deadline (`runRender`). A wedged GL
  context then costs a warning, never the parts. Do not move rendering back into the
  parts pass: on this machine that hang was unrecoverable and left processes that
  could not be killed.
- A plate's holes are decided once, in `layout.buildHolder`, which emits both the
  cell pockets (`kind: 'pocket'`) and the through bolts (`kind: 'bolt'`). The CAD step
  only adds depth, and the STL audit reads the same list - a second rule for "which
  holes does this plate have" is what made the volume check disagree with the mesh.

- Only `bpy` is used; no add-ons are enabled and the scene is built from scratch
  (`--factory-startup`, `read_factory_settings(use_empty=True)`).
- Holes are grouped into sets that do not overlap, and each group gets one
  `BOOLEAN DIFFERENCE`. A single cutter holding intersecting cylinders is a
  self-intersecting solid, and an EXACT difference against it can delete the whole
  plate — that is how the lid and bottom came out with zero triangles. If a part is
  still empty afterwards, the script retries hole by hole and reports it.
- After copying a part into its assembly position, unlink the flat original. Leaving
  it in the scene puts every panel into the assembly STL and the render twice.
- After the boolean the mesh is welded, degenerates dissolved, normals recalculated
  and triangulated; `mesh_stats` then reports non-manifold edges per part and those
  become build warnings. A zero count is the expected state.
- `bpy.ops.wm.stl_export` in Blender 5.x replaced `export_mesh.stl`; the script
  inspects the operator's RNA properties so both names work.
- Rendering uses Workbench with cavity shading: it needs no GPU context, so it works
  in `--background` on any machine.

## Research carried a bug out of the codebase

Raising the holder pitch to match a commercial bracket exposed a packer bug:
`solveCylinders` accepted a candidate that only fitted with the block turned a
quarter turn, then laid the cells out untransposed, so half of them fell outside the
envelope. It is fixed at the source (`positions` are transposed when `fit.swap`), and
`smoke.mjs` asserts that no cell lands outside the box.

## What this cannot do, and must not pretend to

Not a certification tool. No IEC 62133-2 / UL 2054 / EN 50604, no short-circuit or
propagation analysis, no drop or vibration mechanics, no weld quality, no thermal
simulation — the heater number is a lumped heat-capacity estimate. Printed masses
are solid volume scaled by an infill factor, not slicer output. Say so wherever the
output could be read as "safe".

## Packaging

`ghost_forge_pack` / `ghost_forge_install` run inside Cindy, not here. Editing this
tree produces source only.
