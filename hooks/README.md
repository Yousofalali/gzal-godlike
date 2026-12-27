# gzal / ghazal — Claude Code hook gates (P0 Slice B)

Two zero-dependency hooks that make Claude Code respect gzal's task plan and
budget instead of declaring victory early or running away with the wallet:

| Hook | Claude Code event | File | Blocks when |
|---|---|---|---|
| Stop gate | `Stop` | `ghazal-stop-gate.sh` → `ghazal-stop-gate.mjs` | the project plan still has open (unchecked) tasks |
| Pre-tool guard | `PreToolUse` | `ghazal-pre-tool-guard.sh` → `ghazal-pre-tool-guard.mjs` | budget exhausted, tool-call cap reached, destructive Bash command, or Write/Edit outside the project root |

Both scripts read Claude Code's hook JSON from **stdin** and use the standard
blocking convention: exit code **2** + reason on **stderr**. On any malformed
input or internal error they **fail open** (exit 0) so a hook bug can never
break a real session. The `.mjs` files are the implementation; the `.sh` files
are thin POSIX wrappers (`exec node ...`). Windows users can point Claude Code
directly at the `.mjs` file — `node` is the only requirement (Node >= 18).
If the `.sh` wrapper is invoked from Git Bash where `node` is not on bash's
PATH, set `GZAL_NODE` to the absolute `node`/`node.exe` path.

## Install (`.claude/settings.json`, project or user scope)

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "bash \"$CLAUDE_PROJECT_DIR/hooks/ghazal-stop-gate.sh\""
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit",
        "hooks": [
          {
            "type": "command",
            "command": "bash \"$CLAUDE_PROJECT_DIR/hooks/ghazal-pre-tool-guard.sh\""
          }
        ]
      }
    ]
  }
}
```

Without bash (e.g. plain Windows shell), use the Node entry points directly:

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/hooks/ghazal-stop-gate.mjs\"" }] }],
    "PreToolUse": [{
      "matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit",
      "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/hooks/ghazal-pre-tool-guard.mjs\"" }]
    }]
  }
}
```

Quick manual check:

```bash
echo '{"cwd":"'"$PWD"'","stop_hook_active":false}' | bash hooks/ghazal-stop-gate.sh; echo "exit=$?"
echo '{"cwd":"'"$PWD"'","tool_name":"Bash","tool_input":{"command":"rm -rf /"},"session_id":"demo"}' \
  | node hooks/ghazal-pre-tool-guard.mjs; echo "exit=$?"
```

## Stop gate (open-task gate)

Plan file resolution: `GZAL_PLAN_FILE` env → `gzal.config.json#planFile` →
`plan.md` (relative to the payload `cwd`).

Supported task formats:

- Markdown checkboxes (`- [ ] open`, `* [x] done`, `1. [ ] step`) — the format
  `gzal` writes into `plan.md` / `PROMPT.md` templates.
- JSON arrays, `{ "tasks": [...] }`, or long-horizon planner graphs
  (`gzal-plan.json` style `{ "nodes": { id: { title, status } } }`). A task is
  done when `done: true`, `completed: true`, or `status` is one of
  `done|complete|completed|closed|cancelled|skipped`.
- Fenced ` ```json ` blocks embedded in Markdown.

Behaviour:

- Open tasks remain → **exit 2**, stderr lists up to 8 open tasks (plus a
  "… and N more" line) and the plan path. Claude Code feeds that reason back to
  the model, which keeps working instead of stopping.
- All tasks checked off, no tasks, or no plan file → exit 0.
- `stop_hook_active: true` in the payload → exit 0, so an unfinished plan can
  never trap the session in an infinite Stop-hook loop. Override with
  `GZAL_STOP_GATE_IGNORE_ACTIVE=1`.
- Disable the gate entirely with `GZAL_STOP_GATE=0`.
- Debug decisions with `GZAL_STOP_GATE_VERBOSE=1` (prints to stderr, exit code
  unchanged).

## Pre-tool guard (budget + safety)

State lives in `<cwd>/.gzal/hook-state.json` (override: `GZAL_HOOK_STATE`):

```json
{
  "spentUsd": 0,
  "budgetUsd": 5,
  "maxToolCalls": 200,
  "sessions": { "<session_id>": { "toolCalls": 3 } }
}
```

Checks, in order:

1. **Budget** — block when `spentUsd >= budgetUsd`. Budget resolution:
   `GZAL_HOOK_BUDGET_USD` → state `budgetUsd` → `gzal.config.json#maxBudgetUsd`
   → 5. Claude Code's hook payload does not carry token cost, so record real
   spend from your driver/meter:
   `node hooks/ghazal-pre-tool-guard.mjs --record-spend 0.42 [--cwd <path>]`.
   Set a new cap with `--set-budget 10`; inspect with `--status`.
2. **Tool-call cap** — block when the session's allowed-call count reaches
   `maxToolCalls` (default 200; `0` disables). `GZAL_HOOK_MAX_TOOL_CALLS`
   overrides state.
3. **Destructive Bash** — `rm -rf` on `/`, `~`, `$HOME`, `.` or `..`;
   `git push --force` / `--force-with-lease` / `-f`; `git reset --hard`;
   `mkfs`/`dd of=/dev/...`/`format C:`; fork bomb; `shutdown`/`reboot`/
   `poweroff`/`halt`; `curl|wget ... | sh`. Override:
   `GZAL_HOOK_ALLOW_DANGEROUS=1`.
4. **Outside-cwd writes** — `Write`/`Edit`/`MultiEdit`/`NotebookEdit` targeting
   a path outside the payload `cwd`. Override: `GZAL_HOOK_ALLOW_OUTSIDE=1`
   (deliberately not a config flag: escaping the project root should be an
   explicit, per-session decision).

Allowed calls increment the session's `toolCalls` counter and persist the
state. Fail-open on malformed JSON, missing state, or internal errors.

## Tests

```bash
npm run test:hooks        # node --test hooks/*.test.mjs
```

Tests spawn both `.mjs` scripts with synthetic hook payloads in temp dirs
(no Claude Code, no network, no paid calls). A wrapper test runs the `.sh`
files under Git Bash when bash is available.

## Limitations

- The stop gate trusts `plan.md` checkboxes / JSON tasks. It does not parse
  free-form prose plans; a plan with no recognizable tasks is treated as "no
  gate" (fail-open).
- `stop_hook_active` intentionally wins over open tasks to avoid infinite
  loops; a model that keeps stopping without checking tasks off can get past
  the gate after one continuation. Use `GZAL_STOP_GATE_IGNORE_ACTIVE=1` if you
  want the strictest (possibly looping) behaviour.
- Budget is only as accurate as the spend recorded via `--record-spend`; it is
  not computed from token usage automatically.
- Outside-cwd detection is lexical (path resolution). It does not follow
  symlinks, and Bash redirections to paths outside cwd are not inspected.
- Hook payload shapes follow Claude Code's documented fields
  (`tool_name`, `tool_input`, `cwd`, `session_id`, `stop_hook_active`).
