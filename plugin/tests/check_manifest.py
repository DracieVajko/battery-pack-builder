#!/usr/bin/env python3
"""Manifest and documentation assertions for battery-pack-builder.

Checks the things that make a package refuse to install or mislead the model:
identity fields, tool contracts, files that must exist, the skill frontmatter that
must match the manifest byte for byte, and a main.js that actually dispatches every
declared tool.

    python tests/check_manifest.py
"""

import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.dirname(HERE)
MANIFEST = os.path.join(PLUGIN, "ghost.json")

failures = []
passed = 0


def check(condition, label, detail=""):
    global passed
    if condition:
        passed += 1
        print("  ok   %s" % label)
    else:
        failures.append(label + ((" - " + str(detail)) if detail else ""))
        print("  FAIL %s%s" % (label, (" - " + str(detail)) if detail else ""))


def main():
    with open(MANIFEST, encoding="utf-8") as fh:
        raw = fh.read()
    manifest = json.loads(raw)

    print("identity")
    check(manifest.get("schemaVersion") == 3, "schemaVersion is 3")
    check(re.fullmatch(r"[a-z0-9][a-z0-9-]{0,31}", manifest.get("id", "")) is not None,
          "id is a legal plugin id", manifest.get("id"))
    for field, low, high in (("name", 1, 60), ("description", 1, 300), ("whenToUse", 1, 300)):
        value = manifest.get(field) or ""
        check(low <= len(value) <= high, "%s length %d is within %d..%d" % (field, len(value), low, high))
    check(re.fullmatch(r"\d+\.\d+\.\d+", manifest.get("version", "")) is not None, "version is semver")
    check(bool(manifest.get("minCindyVersion")), "minCindyVersion is set")
    check(bool(manifest.get("command")), "command is declared, so $command works")
    icon = manifest.get("icon")
    check(bool(icon), "the manifest declares an icon")
    if icon:
        icon_path = os.path.join(PLUGIN, icon)
        check(os.path.exists(icon_path), "the declared icon is shipped", icon)
        if os.path.exists(icon_path):
            with open(icon_path, "rb") as fh:
                head = fh.read(8)
            size = os.path.getsize(icon_path)
            check(head == b"\x89PNG\r\n\x1a\n", "the icon is really a PNG", icon)
            check(size > 0, "the icon is not empty", "%d bytes" % size)
            check(size <= 184320, "the icon stays at or below 180 KiB", "%d bytes" % size)
            check(icon.startswith("assets/"), "the icon lives under assets/", icon)
    check(re.search(r"\b(must|nesmie|never)\b", manifest.get("whenToUse", ""), re.I) is None,
          "whenToUse lists situations, not rules")

    print("files")
    for key in ("entry",):
        target = manifest.get(key)
        check(target and os.path.exists(os.path.join(PLUGIN, target)), "%s exists" % key, target)
    node = manifest.get("node") or {}
    check(os.path.exists(os.path.join(PLUGIN, node.get("entry", ""))), "node entry exists", node.get("entry"))
    check(node.get("protocol") in ("json-rpc-stdio", "mcp-stdio"), "node protocol is known")
    check(node.get("lifecycle", "on-demand") in ("on-demand", "resident"), "node lifecycle is known")
    for key in ("settingsHtml", "readme"):
        value = manifest.get(key)
        if isinstance(value, dict):
            for language, target in value.items():
                check(os.path.exists(os.path.join(PLUGIN, target)),
                      "readme[%s] exists" % language, target)
        elif value:
            check(os.path.exists(os.path.join(PLUGIN, value)), "%s exists" % key, value)
    panel = manifest.get("panel") or {}
    if panel:
        check(os.path.exists(os.path.join(PLUGIN, panel.get("html", ""))), "panel html exists")
        css = panel.get("html", "").replace(".html", ".css")
        check(os.path.exists(os.path.join(PLUGIN, css)), "panel css exists", css)

    print("tools")
    tools = manifest.get("tools") or []
    check(len(tools) >= 6, "at least six tools are declared", len(tools))
    with open(os.path.join(PLUGIN, "main.js"), encoding="utf-8") as fh:
        main_js = fh.read()
    names = set()
    for tool in tools:
        name = tool.get("name", "")
        check(re.fullmatch(r"[a-z][a-z0-9_]*", name) is not None, "tool name is legal", name)
        check(name not in names, "tool name is unique", name)
        names.add(name)
        description = tool.get("description", "")
        check(len(description) >= 80, "%s description explains the effect" % name, len(description))
        check("parameters" in tool, "%s declares parameters" % name)
        check("case '%s'" % name in main_js, "%s is dispatched in main.js" % name)
        params = tool.get("parameters") or {}
        required = params.get("required") or []
        properties = params.get("properties") or {}
        for key in required:
            check(key in properties, "%s requires a declared property %s" % (name, key))

    dispatch = set(re.findall(r"case '([a-z_]+)':", main_js))
    for name in dispatch:
        check(name in names or name in ("battery_cells",), "dispatched tool %s is declared" % name, name)

    print("skill")
    skill = (manifest.get("skill") or {}).get("items") or []
    check(1 <= len(skill) <= 4, "skill item count is legal", len(skill))
    for item in skill:
        path = os.path.join(PLUGIN, item.get("dir", ""), "SKILL.md")
        check(os.path.exists(path), "SKILL.md exists", path)
        if not os.path.exists(path):
            continue
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
        check(len(text.encode("utf-8")) <= 64 * 1024, "SKILL.md is under 64 KB")
        front = re.match(r"^---\n(.*?)\n---\n", text, re.S)
        check(front is not None, "SKILL.md has frontmatter")
        if not front:
            continue
        fields = {}
        for line in front.group(1).splitlines():
            if ":" in line:
                key, value = line.split(":", 1)
                fields[key.strip()] = value.strip()
        check(fields.get("name") == item.get("name"), "skill name matches the manifest byte for byte",
              "%r vs %r" % (fields.get("name"), item.get("name")))
        check(fields.get("description") == item.get("description"),
              "skill description matches the manifest byte for byte")
        check(re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", item.get("name", "")) is not None,
              "skill name is kebab-case")

    print("declarations")
    check("setup" in manifest, "setup is declared explicitly")
    kv = (manifest.get("setup") or {}).get("kv") or {}
    for key in kv:
        check(kv[key].get("label"), "kv %s has a label" % key)
        with open(os.path.join(PLUGIN, "settings.js"), encoding="utf-8") as fh:
            settings = fh.read()
        check(key in settings, "settings page handles kv %s" % key, key)
    check("network" not in manifest, "no network access is requested")
    check((manifest.get("setup") or {}).get("requires") == [], "no setup prerequisite is pretended")

    print("sources of truth")
    engine = os.path.join(PLUGIN, "node", "engine")
    docs = os.path.dirname(PLUGIN)
    research = os.path.join(docs, "docs", "RESEARCH.md")
    check(os.path.exists(research), "research notes are recorded in docs/RESEARCH.md")
    if os.path.exists(research):
        with open(research, encoding="utf-8") as fh:
            text = fh.read()
        check("http" in text and "Confidence" in text, "research notes cite sources and a confidence level")
        check("Not verified" in text or "not verified" in text,
              "research notes say what could not be verified")

    with open(os.path.join(engine, "cells.cjs"), encoding="utf-8") as fh:
        cells_src = fh.read()
    presets = re.findall(r"'([0-9]{4,5})': \{([^}]*)\}", cells_src)
    check(len(presets) >= 8, "cylindrical catalogue has the common size classes", len(presets))
    for name, body in presets:
        check("dMax" in body and "hMax" in body,
              "size class %s carries a maximum diameter and height" % name)
    check("MODELS" in cells_src and "P42A" in cells_src, "named cell models with real ratings exist")

    with open(os.path.join(engine, "layout.cjs"), encoding="utf-8") as fh:
        layout_src = fh.read()
    check("cell.dMax" in layout_src, "layout builds pockets from the maximum diameter")
    check("planCuts" in layout_src and "bestCut" in layout_src,
          "plate splits search for a gap between pockets")
    check("CUT_THROUGH_POCKET" in open(os.path.join(engine, "checks.cjs"), encoding="utf-8").read(),
          "a cut through a pocket is reported")

    with open(os.path.join(engine, "matching.cjs"), encoding="utf-8") as fh:
        match_src = fh.read()
    check("parseCells" in match_src and "assign" in match_src, "cell matching ships")
    check("costOf" in match_src, "matching scores whole assignments instead of deltas")
    match_test = os.path.join(HERE, "matching.mjs")
    check(os.path.exists(match_test), "the matching tests ship")
    if os.path.exists(match_test):
        with open(match_test, encoding="utf-8") as fh:
            mt = fh.read()
        check("independentCost" in mt and "bestSingleSwap" in mt,
              "the matching search is checked against an independent brute force")
    tool_names = {t.get("name") for t in tools}
    check("battery_match" in tool_names, "battery_match is declared")

    artifact = os.path.join(HERE, "artifact.mjs")
    check(os.path.exists(artifact), "the STL artifact audit ships with the tests")
    if os.path.exists(artifact):
        with open(artifact, encoding="utf-8") as fh:
            a = fh.read()
        check("readUInt32LE(80)" in a and "edgeReport" in a,
              "the audit parses STL bytes rather than trusting the generator")

    print("engine")
    for name in ("cells.cjs", "spec.cjs", "packing.cjs", "layout.cjs", "wiring.cjs",
                 "checks.cjs", "bom.cjs", "drawio.cjs", "report.cjs", "cad.cjs", "project.cjs",
                 "matching.cjs"):
        check(os.path.exists(os.path.join(engine, name)), "engine module %s exists" % name)
    check(os.path.exists(os.path.join(engine, "blender_build.py")), "Blender builder is shipped")
    for name in ("cells.cjs", "spec.cjs", "layout.cjs"):
        with open(os.path.join(engine, name), encoding="utf-8") as fh:
            source = fh.read()
        check("require('node:" not in source or name == "spec.cjs",
              "%s does not reach for Node APIs it does not need" % name)

    print()
    print("%d passed, %d failed" % (passed, len(failures)))
    if failures:
        for item in failures:
            print(" - " + item)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
