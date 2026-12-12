# EasyPIM MCP (prototype)

Local MCP server that helps an AI client write, check and preview EasyPIM Orchestrator configs. It runs over stdio on your machine: no hosting and no LLM key (your client's model is used). Everything is **read-only**: no tool changes your tenant.

## Getting started

1. Prerequisites: Node 20 or later, PowerShell 7, and the `EasyPIM` and `EasyPIM.Orchestrator` modules.
2. Clone the repo, run `npm install` in `mcp/`, and add the server to VS Code in `.vscode/mcp.json`:
   `{"servers":{"easypim":{"type":"stdio","command":"node","args":["<path>/mcp/server.mjs"]}}}`
3. Open Copilot Chat in **Agent** mode and check that the `easypim` tools are enabled (tools icon).
4. Type `/mcp.easypim.easypim` (the part after `mcp.` is the key you used in `mcp.json`). It checks your setup and offers a menu: analyse the tenant, migrate to a clean config, check drift, who has a role, validate a config. You can also just ask in plain language, for example "analyse my PIM policies".

Slow calls (plan, drift, analysis) hand back a job after about 40 seconds and the assistant collects the result with `job_status`. Full reports and proposed configs are written to `~/.easypim-mcp/out/` and every result suggests the next step.

New to EasyPIM or no config yet? Run the `/mcp.easypim.onboarding` prompt, or just ask "help me get started". The `onboarding` tool checks the modules, your sign-in and your config, then guides you one step at a time. With no config, `create_starter_config` builds one from your live tenant (protects your account, mirrors the current policy of a few roles) and never overwrites an existing file.

The chosen config path is saved in `~/.easypim-mcp/config.json` (no secrets) so `lint_config`, `drift`, `plan` and friends work without a path. An explicit `path` or `configPath` always wins. `tenantId` is optional everywhere and defaults to the tenant you are signed in to.

## Tools

Setup:

| Tool | What it does |
|---|---|
| `onboarding` | Checklist (modules, sign-in, config) and the single next step. Pass `configPath` to save an existing config as default |
| `create_starter_config` | First config from the live tenant, validated, written only if the file does not exist |

Offline (no tenant access):

| Tool | What it does |
|---|---|
| `validate_config` | Validates a config (`path` or `json`) against `docs/schema/pim-configuration.schema.json` |
| `summarize_config` | Counts policies, assignments and legacy sections in a config |
| `explain_mode` | Explains `delta`, `initial`, `whatif`, `skipassignments`, `skippolicies`, `skipcleanup` |
| `lint_config` | Business rules the schema cannot express: undefined templates, `ApprovalRequired` without `Approvers`, `AuthenticationContext` in `ActivationRequirement`, missing `ProtectedUsers`, legacy sections |
| `diff_configs` | Added, removed and changed paths between two config files |
| `rationalize_config` | For grown or inherited configs: duplicated inline policies to merge into templates, outliers (differ by 1-2 settings), redundant overrides, unused templates, best-practice gaps (long activation, no MFA, permanent assignments, privileged roles without approval). Proposes a template-based refactor and proves it is behaviour-neutral (same effective policy per role). Never edits your file, `outputPath` writes a new one. Scope: `<Section>.Policies` keyed by role, not nested scopes or `Approvers` |

Tenant-aware (read-only, Entra roles; Azure roles and groups are not covered yet):

| Tool | What it does |
|---|---|
| `prepare_assignment_removal` | Never executes. Looks the Entra assignment up live, warns (protected role, group, break-glass name, last assignee) and returns the exact EasyPIM command for you to run |
| `connect_tenant` / `connection_status` | Device-code sign-in with read scopes only. `service=graph` (default, Entra roles) or `service=azure` (Azure role policies through ARM, separate sign-in, limited by your own Azure RBAC) |
| `who_has_role` | Eligible and active assignments, filter by role or user |
| `resolve_principals` | Object IDs to names (users and groups). With a config path, resolves `ProtectedUsers` and every GUID in the file |
| `get_role_policy` | Current PIM policy settings of Entra roles |
| `analyze_pim_policies` | **No config needed.** Reads the live Entra role policies and finds identical policies that should share a template, outliers, and best-practice gaps (permanent assignments, no MFA, long activation, privileged role without approval). Proposes a template-based config, proven behaviour-neutral. Also counts the current assignments per role (eligible, activated, permanent active outside PIM, groups and service principals) and lists standing active assignees. `kind=entra` (default) or `kind=azure` (one subscription, pass `subscriptionId` when several exist, after `connect_tenant service=azure`). `scope=assigned` (default) covers roles with assignments, `all` every built-in role. `outputPath` writes the proposal to a new file |
| `export_current_state` | Builds an `EntraRoles.Policies` skeleton from live policies and validates it (core fields only: no notifications or approvers) |
| `drift` | Config vs live policies (`Test-PIMPolicyDrift`) |
| `plan` | `Invoke-EasyPIMOrchestrator -WhatIf` on a temporary copy of the config with telemetry off. Nothing is applied |

## Sign-in and safety

- Requires PowerShell 7 (`pwsh`) and the EasyPIM modules (the repo copies are used when present, otherwise the installed ones; override with `EASYPIM_MODULE_PATH` and `EASYPIM_ORCHESTRATOR_MODULE_PATH`).
- `connect_tenant` asks only for `RoleManagement.Read.Directory`, `RoleManagementPolicy.Read.Directory`, `User.ReadBasic.All` and `Group.Read.All`.
- A refresh token is cached in `~/.easypim-mcp`, encrypted with Windows DPAPI (current user only), so you stay signed in across restarts. Delete that folder to sign out. On other platforms the sign-in is kept in memory only.
- There is no `apply` tool. Applying changes stays a deliberate step you run yourself with the Orchestrator.
- `plan` with `mode: initial` shows what cleanup would remove: read it before running the real thing.
- `plan` and `drift` also use any existing Azure PowerShell login for Azure role sections; they stay WhatIf or read-only there too.

## Run

```powershell
cd mcp
npm install
npm test        # smoke test of the offline tools through a real MCP client
```

VS Code `mcp.json`:

```json
{
  "servers": {
    "easypim": { "type": "stdio", "command": "node", "args": ["C:/DEV/EasyPIM/mcp/server.mjs"] }
  }
}
```

Then ask your assistant, for example: "validate C:\Config\pim-config.json", "who has Global Administrator in tenant X?" or "plan this config against my tenant".

## Can I trust the advice?

`analyze_pim_policies` separates two things on purpose:

- **Refactoring** (templates, outliers): behaviour-neutral, proven by comparing the effective policy of every role before and after.
- **Observations** (permanent assignments, no MFA, long activation...): deterministic heuristics, not Microsoft requirements and not an audit. Each one lists legitimate exceptions (break-glass accounts, MFA enforced by Conditional Access, shift patterns).

The output also lists what was **not assessed** (approvers, notifications, Conditional Access, real assignments, Azure roles, groups) and flags roles EasyPIM treats as protected. The server is read-only, so nothing is changed. The assistant is told not to invent target values; if it proposes any, treat them as its opinion and review them with a `-WhatIf` plan before applying.
