# Battery Pack Builder — MCP server

Designs a battery pack from **any MCP-capable client**: Unsloth Desktop,
Unsloth Studio, Claude Code, Codex CLI, Gemini CLI, Cursor, Windsurf, Cline,
Zed, GitHub Copilot, Cindy, or your own agent.

One file, **no dependencies** — Node.js 18+ and nothing to install. Tool
definitions come from `plugin/ghost.json`; every call is forwarded to
`plugin/node/worker.cjs`, the same worker the Cindy plugin uses, so the two
cannot drift.

## What it gives you

| Tool | What it does |
|---|---|
| `battery_cells` | Cell catalogue: cylindrical/prismatic/pouch presets, materials, bolts, component roles |
| `battery_questions` | The questions still open for a spec, with defaults and blockers |
| `battery_project` | Create, list or inspect pack projects |
| `battery_spec` | Read or patch a project's spec (a patch clears an earlier approval) |
| `battery_solve` | Place cells and components, run the checks, write design.json, report.md and the draw.io layout |
| `battery_review` | Record the user's approve/reject decision (approve needs the design hash) |
| `battery_build` | Build the approved design with Blender: STL parts, assembly and preview |
| `battery_match` | Distribute measured cells (mAh, mOhm) into S groups of P |
| `battery_doctor` | Where projects are written, whether that folder is writable, which Blender was found |

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `BATTERY_PROJECT_DIR` | no | Where pack projects are written. Default `Documents/CindyBattery` |
| `BLENDER_PATH` | no | Blender executable. Default: searched in Program Files |

Both map to the same settings the Cindy plugin exposes in its settings page.

## Register it

The config block every JSON-configured client uses:

```json
{
  "mcpServers": {
    "battery-pack-builder": {
      "command": "node",
      "args": ["/absolute/path/to/battery-pack-builder/variants/mcp/battery_mcp.cjs"],
      "env": {
        "BATTERY_PROJECT_DIR": "D:/battery",
        "BLENDER_PATH": "C:/Program Files/Blender Foundation/Blender 4.2/blender.exe"
      }
    }
  }
}
```

Use an absolute path in `args` — clients launch the server from an unknown
directory. `env` can be omitted when the defaults are fine.

### Unsloth Desktop / Unsloth Studio

Unsloth's built-in MCP client accepts local (stdio) commands and remote HTTP
servers.

1. Open the **MCP** dialog from the chat toolbar and choose **Add custom MCP**.
2. In **URL or executable** enter `node`, and add the argument
   `/absolute/path/to/battery-pack-builder/variants/mcp/battery_mcp.cjs`.
3. Add `BATTERY_PROJECT_DIR` and `BLENDER_PATH` as environment entries if the
   defaults do not fit.
4. **Test connection**, then **Add server**. Enable the server toggle and the
   **Use MCP Servers** master toggle.

Unsloth turns local commands off while **Remote access** or **LAN access** is
on. Either use Unsloth locally, or expose the server over HTTP (for example
`mcp-proxy --port=8099 node battery_mcp.cjs`) and add
`http://127.0.0.1:8099/mcp` as the URL. See the Unsloth MCP guide:
<https://unsloth.ai/docs/basics/mcp>.

### Claude Code

```bash
claude mcp add battery --env BATTERY_PROJECT_DIR=D:/battery -- node /absolute/path/to/battery_mcp.cjs
```

### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.battery]
command = "node"
args = ["/absolute/path/to/battery_mcp.cjs"]
env = { BATTERY_PROJECT_DIR = "D:/battery" }
```

## Safety

Nothing is built before the user approves the exact design: `battery_solve`
returns a `designHash`, `battery_review approve` must present the same hash, and
`battery_build` refuses anything else. The MCP tools never bypass that gate.

## Verify it locally

No network, no Blender, no real project needed:

```bash
node battery_mcp.cjs --list            # the tools it exposes
node battery_mcp.cjs --version
node variants/mcp/tests/test_mcp.cjs   # handshake, tools/list and calls against the real worker
```

The test creates a project in a temporary folder and removes it afterwards.
