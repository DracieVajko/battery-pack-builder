---
name: battery-pack-builder
description: Design a battery pack around real free space - interview for dimensions, cells, BMS and constraints, solve placement and wiring, show a draw.io layout for approval, then build STL parts.
---

# Battery pack builder

Turn "I have 300 × 130 × 95 mm and 52 cells" into a checked layout, a cut list and
printable parts. The tools do the geometry; your job is the interview, reading the
result honestly, and never letting a build happen behind the user's back.

## The loop

1. **Survey** — `battery_questions` (with whatever you already know) or
   `battery_project` op=create. It returns the open questions with the reason each
   one matters.
2. **Interview** — ask the blocking ones, in the user's language, then read the
   defaults back in one short paragraph instead of asking 25 questions.
3. **Spec** — `battery_spec` op=patch with everything the user said. It validates
   immediately and tells you what contradicts what.
4. **Match** (optional but asked for often) — if the user has measured their
   cells, `battery_match` turns a pasted table into S groups. Do this before
   solving so the report describes the pack these cells will really make.
5. **Solve** — `battery_solve`. Expect a verdict, errors, warnings and an ASCII plan.
6. **Show** — give the user the `layout.drawio` path, the ASCII plan, the headline
   numbers and every error. Say plainly what is unresolved.
7. **Approve** — only after the user has seen it and said yes:
   `battery_review` decision=approve with the designHash from the solve. A rejection
   is `decision=reject` plus their reason.
8. **Build** — `battery_build`. Report part count, sizes, watertightness and the STL
   folder. If Blender is missing, hand over the printed command.

A patch after approval invalidates it by design. If the user changes their mind
mid-build, re-solve and re-approve; do not reuse the old hash.

## Interview rules

- **Ask in the user's language.** Never switch them into English because the tool
  descriptions are English.
- **Blocking first.** `critical: true` questions decide whether anything can be
  solved at all: the three inner dimensions, cell type, S and P, load current.
- **Batch.** Three to six questions at a time, each with a sensible default the user
  can accept by saying "yes". A wall of 30 questions gets abandoned.
- **Never invent a dimension.** If the user does not know the free space, tell them
  to measure it — every downstream number depends on it. An "about 200 mm" is fine,
  a guess presented as fact is not.
- **Ask for the component list, not just the cells**: BMS (and its current rating),
  balancer, display, switch, connector type, fuse, heater, temperature sensor. Their
  real sizes are what makes the layout useful; `w`, `h`, `d` in the spec are the
  measurements of the part, in mm.
- **Ask what the pack is for.** An e-bike in a frame, a home storage cabinet and a
  cold-weather pack have different answers to spacing, vents and heating.
- **Confirm cell dimensions against the datasheet.** The catalogue is nominal; a
  wrapped 21700 can be 21.6 mm. One wrong number ruins every pocket.

## What actually matters, and why

Use these when the user asks "why does it ask that":

- **Free space vs. usable space.** The tools subtract the holder border and any
  reserved strip from the envelope before packing. If the result is 3 mm short, the
  answer is a bigger box or fewer cells, not a tighter tolerance.
- **Grid vs. offset rows.** A square grid fills 78.5 % of its rectangle with
  circles, offset (hexagonal) rows fill 90.7 % — the same area holds about 15.5 %
  more cells. The cost is that every second row is shifted by half a pitch, so the
  busbar and the holder need care. Default is the better packing; say so when the
  user asks for a plain grid.
- **Upright vs. lying.** Upright cells need one holder pair and keep all terminals
  on one face. Lying cells make a lower pack but need a plate pair per layer and
  more busbar length.
- **Polarity.** With every cell the same way up, a parallel group joins + to + on
  top, and the series link has to reach the far face, so the strip wraps around the
  block. Alternating polarity group by group puts + and − next to each other on one
  face and shortens the chain. The catch: a flipped cell vents in the opposite
  direction, so both faces need venting. The solver reports which trade-off it took.
- **Series order.** The tool tries four traversals and keeps the shortest busbar
  chain, and reports how much the alternatives would have cost. That is also the
  answer to "how do we save cable".
- **Cell spacing.** Below about 1 mm between cans there is no plastic web left
  between holder pockets — the tool raises the pitch and says so. 2–3 mm is for
  forced air.
- **Vents.** Roughly 60 mm² per cell of free area, or a pressure-relief membrane if
  the pack must stay sealed. The check compares what the layout provides with what
  the cell count needs.
- **Prismatic compression.** LFP prismatic cells are clamped along their thickness
  with end plates and through bolts. The tool reports the resulting pressure and a
  bolt torque, but the force comes from the datasheet — too much crushes the
  separator, too little lets the cell breathe.
- **Heating.** Power divided by mass gives a heat-up rate; the tool reports minutes
  from the coldest ambient to target. Under 0 °C you must not charge Li-ion without
  heating or a charge block.

## Reading the solve result

- `verdict: "ready"` — no blocking error. Show it, then ask for approval.
- `verdict: "blocked"` — every entry in `errors` names a code and a number. Fix the
  spec, re-solve, and tell the user what changed. Do not present a blocked design as
  finished, and never approve one.
- `warnings` are judgement calls: buried display, single-face venting, centre of
  gravity, heuristic masses. Pass them on in your own words; they are often the most
  useful part of the answer.
- `ascii` is the plan view: letters are series groups, position is the cell. Put it
  in the reply — it is the fastest way for a user to see whether the packing is what
  they had in mind.

## Matching measured cells

When the user has a pile of cells and a charger that reports capacity and internal
resistance, `battery_match` decides which cell goes into which series group.

- **Ask for the table as it comes out of the charger.** One cell per line, capacity
  in mAh and IR in mΩ. It accepts `2950, 22.4`, `C12 2950 22.4`, tabs, semicolons and
  a decimal comma, and it converts a table given entirely in ohms. Do not reformat
  their data by hand first — if it cannot be read, the answer names the lines.
- **Read the outliers back to them.** A cell 15 % down on capacity or 50 % up on IR
  cannot be fixed by arranging it differently; it just moves the loss. Say which
  cells to leave out, and re-run with `rejectIds` if they agree.
- **Two things are being balanced and they pull against each other.** Groups must
  match each other, because a series string is limited by its weakest group. The
  cells inside a group must also match, because in parallel the current divides by
  conductance: a 10 % lower IR takes 10 % more current, runs hotter, its IR falls
  further, and the imbalance feeds itself. With cells that vary a lot you cannot
  have both, so the reply shows all four numbers and the weights are adjustable.
- **Report the before and after, not just the after.** The numbers come from the
  same objective the search used, so quote them: worst group deviation in capacity
  and in IR, the pack capacity limited by the weakest group, and the percentage lost
  to imbalance.
- **`save=true` changes what solve reports.** Without it nothing is written and the
  report keeps the catalogue figures. With it, `battery_solve` uses the matched
  minimum, which is the honest number for a built pack.
- **The group order maps onto the layout.** `S1` is the cells drawn at `A`, `S2` at
  `B`, and so on, so placement is not ambiguous.

Say plainly what matching cannot know: temperature, age, self-discharge, capacity at
a different C-rate, or how the IR was measured. It is only as good as the table.

## Approval and building

- The user approves, not you. Show the draw.io path first
  (`layout.drawio`, three pages: Layout / Rez / Zapojenie; if they prefer pasting,
  `layout-paste.xml` goes into draw.io via Extras → Edit Diagram).
- Ask explicitly: does this packing and this wiring match what you want built?
- After `battery_build`, report: number of parts, STL folder, whether every part is
  watertight, which panels already have bolt, vent and connector holes. Mention that
  the sheet panels can be printed as 1:1 drill templates.
- A part that fails watertightness is a real defect, not a detail. Say which one.

## Where things live

- Projects: the configured folder, default `Documents/CindyBattery/<project>/`.
- Per project: `spec.json`, `design.json`, `report.md`, `layout.drawio`,
  `layout-paste.xml`, then `stl/` and `preview.png` after a build.
- `spec.json` is hand-editable; re-solve after editing it.

## Limits to state plainly

Matching balances what was measured. It does not predict how the cells age, and it
cannot make a bad table good.

The checks are design heuristics, not certification. They do not replace IEC
62133-2, UL 2054 or EN 50604, they do not compute short-circuit currents, thermal
runaway propagation, drop mechanics or weld quality, and printed masses are
estimates. Before the pack is built: verify the cell and BMS datasheets, size the
fuse, and measure temperature at the first charge. Say this when a user calls the
output "certified" or "safe".
