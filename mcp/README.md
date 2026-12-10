# EasyPIM MCP (prototype)

Local, read-only MCP server that helps an AI client write and check EasyPIM Orchestrator configs. It runs over stdio on your machine: no hosting, no LLM key (your client's model is used), and no Azure or Graph calls.

## Tools

| Tool | What it does |
|---|---|
| `validate_config` | Validates a config (`path` or `json`) against `docs/schema/pim-configuration.schema.json` |
| `summarize_config` | Counts policies, assignments and legacy sections in a config |
| `explain_mode` | Explains `delta`, `initial`, `whatif`, `skipassignments`, `skippolicies`, `skipcleanup` |

Not included yet: `plan` / `drift` (these need tenant access and are deliberately out of scope for the prototype).

## Run

```powershell
cd mcp
npm install
npm test        # smoke test through a real MCP client
```

VS Code `mcp.json`:

```json
{
  "servers": {
    "easypim": { "type": "stdio", "command": "node", "args": ["C:/DEV/EasyPIM/mcp/server.mjs"] }
  }
}
```

Then ask your assistant, for example: "validate C:\Config\pim-config.json" or "what does initial mode do?".
