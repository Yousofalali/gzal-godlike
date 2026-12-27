# gzal — Cybernetic Reem

Sovereign cross-platform TUI/CLI coding agent. Built on Claude Code-native orchestration.
Better than Claude Code / Codex / Cursor: stateless parallel loops, typed state contract,
multi-model routing, self-improving lessons, Cloudflare Agents cloud tier, Reem TUI mascot.

> **GODLIKE P0 shipped in this repo** — real git-worktree dispatch, a typed loop-output
> contract with a structured parser, and Claude Code Stop/PreToolUse guard hooks.
> See [docs/GODLIKE-P0.md](docs/GODLIKE-P0.md) for the full slice report and
> [hooks/README.md](hooks/README.md) for hook installation.

## What's new — GODLIKE P0

| Slice | What shipped | Where |
|---|---|---|
| **A — Worktree dispatch** | `gzal dispatch` now creates a real git branch + worktree per lane, runs lanes concurrently, commits each lane's changed files on its branch, preserves the worktree if a commit fails, and cleans up on success. Adds `--dry-run` (plan only — no worktrees/branches/model calls), `--json`, `--keep-worktrees`, lane cap of 8. | `src/worktree.ts`, `src/cli.ts` (`cmdDispatch`), `src/worktree.test.ts` |
| **B — Hook gates** | `hooks/ghazal-stop-gate.{sh,mjs}` blocks Claude Code from stopping while `plan.md` has open tasks. `hooks/ghazal-pre-tool-guard.{sh,mjs}` enforces a spent-USD budget, per-session tool-call cap, destructive-Bash deny-list, and outside-cwd write protection. Zero-dependency Node, fail-open, standard exit-2/stderr block protocol. | `hooks/`, `hooks/hooks.test.mjs`, `hooks/README.md` |
| **C — Structured loop output** | `src/schemas/loop-output.schema.json` + `src/structured.ts` validate a typed `{status, summary, filesModified, completionToken}` contract. `Orchestrator` requires the JSON contract (status + completionToken) instead of trusting `COMPLETE` in prose; invalid tool-free answers get a corrective turn. Subprocess fallback passes `claude -p --json-schema`; config gains `packageRoot` (with `GZAL_PACKAGE_ROOT` env override). `structuredOutput` finally does something. | `src/structured.ts`, `src/schemas/`, `src/orchestrator.ts`, `src/config.ts`, `src/structured.test.ts`, `src/orchestrator-structured.test.ts` |

P1 building blocks already present in the codebase — model-tier router
(`src/providers/router.ts`, `modelForTier`/`fallbackModel`) and SQLite/JSON session
persistence (`src/session.ts`) — were left intact and are covered by the existing suites.

## What gzal is

gzal is NOT a wrapper. It is a first-class autonomous agent loop that:
- Runs real provider calls with tools, streaming, budget/iteration caps and headless `claude -p` fallback
- Routes tasks to the cheapest capable model tier (Opus→Sonnet→Haiku) with fallback on rate limits
- Maintains typed `LoopOutput` state across iterations — no fragile string-match COMPLETE detection
- Dispatches parallel lanes via **real git worktrees** (8 isolated context windows = 8x throughput)
- Self-improves: blocked/failed iterations feed `~/.claude/lessons.md`; next run injects those lessons
- Ships an Ink-based terminal dashboard with ASCII Reem mascot (Gazella arabica, Hatta shmagh)

## Quick start

```bash
git clone https://github.com/Yousofalali/gzal-godlike.git
cd gzal-godlike
npm install
npm run build
node dist/cli.js --help
```

Optional global install:

```bash
npm link          # exposes both `gzal` and `gzl`
gzal version
```

Requirements: Node >= 22 (Node 24+ recommended for `node:sqlite`), `git` on PATH, and
an API key for the provider you use (or the `claude` CLI for fallback mode). Node 26.15.1
was used for the P0 verification runs in this repo.

### Run a one-shot task

```bash
gzal run "refactor src/auth.ts to use the new token interface"
gzal run --dry-run "fix the type errors in src/api.ts"   # parser now handles boolean flags before the task
```

### Dispatch parallel worktree lanes

```bash
# Inspect the plan first: no worktrees, branches, or model calls are created.
gzal dispatch --dry-run --lanes 4 "implement auth + write tests + update docs + add migration"

# Real run: each lane gets a branch gzal/lane-<runId>-<n> and worktree .gzal-wt/<runId>/lane-<n>/
gzal dispatch --lanes 4 "implement auth + write tests + update docs + add migration"

# Machine-readable result, or keep worktrees for inspection:
gzal dispatch --lanes 2 --json "write alpha artifact + write beta artifact"
gzal dispatch --lanes 2 --keep-worktrees "task one + task two"
```

What a real dispatch does:

1. Splits the task on ` + ` / `|` / `;` / newlines, or tags each lane with a focus area.
2. Creates one branch + worktree per lane at the current `HEAD` (`--detach` is **not** used;
   each lane owns its branch).
3. Runs lanes concurrently with per-lane iterations and a 1/N budget share.
4. Commits each lane's tracked + untracked changes on its lane branch with a
   `gzal(lane N/M): <summary>` message. Empty lanes stay clean.
5. Removes the worktree after its branch commit. If `git status` or `git commit` fails,
   the worktree is **preserved** (the error is reported) so work is never lost.
6. Prints the merge commands; merging is deliberately manual and per-lane:

```bash
git merge gzal/lane-20261227-035424-30fdd1-1
```

`.gzal-wt/` is gitignored. Lanes are capped at 8. `--dry-run` validates the repo and
prints base commit, branch names, worktree paths, subtasks, tier and budget share.

### Typed loop output

Enable it in `gzal.config.json`:

```json
{
  "structuredOutput": true,
  "completionToken": "COMPLETE"
}
```

With `structuredOutput` on, the model must finish every **tool-free** turn with one JSON
object (optionally in a ```json fence) matching `src/schemas/loop-output.schema.json`:

```json
{
  "status": "complete",
  "summary": "Implemented X and verified with npm test.",
  "filesModified": ["src/x.ts", "src/x.test.ts"],
  "completionToken": "COMPLETE"
}
```

Rules enforced by `src/structured.ts`:

- `status` is one of `complete | running | error`; unknown keys are rejected.
- `status: "complete"` **requires** `completionToken` equal to the configured token.
- Tool-calling turns are intermediate and are not parsed as results; the loop continues
  until a tool-free structured answer arrives.
- Malformed/invalid tool-free answers are rejected and the model gets a corrective turn
  (bounded by `maxIterations`). `stopReason === "end_turn"` and `COMPLETE` in prose no
  longer force completion in structured mode.
- `complete` merges model-reported `filesModified` with tool-tracked files; `error` is
  terminal; `running` keeps looping until `maxIterations` (`max_iterations` output).
- Subprocess fallback (`claude -p`) passes `--json-schema` and appends the same contract
  to the prompt; the built CLI ships the schema in `dist/schemas/`.

### Claude Code hooks

Install the Stop gate and PreToolUse guard from [`hooks/README.md`](hooks/README.md). In short,
add to `.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "bash \"$CLAUDE_PROJECT_DIR/hooks/ghazal-stop-gate.sh\"" }] }],
    "PreToolUse": [{
      "matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit",
      "hooks": [{ "type": "command", "command": "bash \"$CLAUDE_PROJECT_DIR/hooks/ghazal-pre-tool-guard.sh\"" }]
    }]
  }
}
```

- **Stop gate** — blocks stopping while `plan.md` (or `gzal.config.json#planFile` /
  `GZAL_PLAN_FILE`) still has unchecked Markdown tasks or open JSON tasks. Honors
  `stop_hook_active` to avoid infinite Stop-hook loops; fails open when no plan exists.
- **Pre-tool guard** — budget (`spentUsd >= budgetUsd`; record spend with
  `node hooks/ghazal-pre-tool-guard.mjs --record-spend 0.42`), per-session tool-call cap,
  destructive Bash deny-list, and Write/Edit outside the project cwd. State lives in
  `.gzal/hook-state.json`. All guards have explicit env overrides and fail open on bad input.

### Other commands

```bash
gzal loop              # Ralph autonomous loop (reads PROMPT.md)
gzal tui               # Ink terminal dashboard
gzal status            # live health: providers, model, memory, router
gzal sessions list     # session history
gzal init              # first-run onboarding wizard
gzal version
gzal --help
```

## Tests

Hermetic P0 suites (all mock model calls — no Claude/Anthropic/OpenAI API is called):

```bash
npm run typecheck
npm run test:p0        # 50 tests: worktree (mocked git + real-git integration), structured parser,
                       # orchestrator structured branch, config
npm run test:hooks     # 24 tests: spawns the real hook scripts with synthetic Claude Code payloads,
                       # including Git Bash wrapper smoke tests when bash is available
npm run test:e2e       # builds and drives the built CLI against a LOCAL mock Anthropic server:
                       # `gzal run` structured completion + `gzal dispatch --lanes 2` real worktrees
```

`npm test` still runs the legacy full suite. On Windows a few pre-existing tests assume a
POSIX `sh`/`sg`/Claude hook environment and fail/hang independently of these changes
(confirmed on pristine `main` before this work); `test:p0`, `test:hooks` and `test:e2e`
are the green gates for the GODLIKE slice.

`npm run build` bundles the CLI and copies `src/schemas/` to `dist/schemas/` so the built
CLI can resolve the schema without the source tree.

## Project files

| File | Purpose |
|------|---------|
| `src/worktree.ts` | P0 Slice A — `WorktreeDispatcher`, `splitTask`, dry-run plan, lane branches, commits, cleanup |
| `src/structured.ts` | P0 Slice C — JSON extraction, zod validation, completion-token rule, `LoopOutput` projection, schema loader |
| `src/schemas/loop-output.schema.json` | Typed model contract (JSON Schema 2020-12) |
| `src/orchestrator.ts` | Agent loop: plan → act → observe → loop; structured branch + `--json-schema` fallback |
| `src/config.ts` | `loadConfig()`, env overrides, `structuredOutput`, `packageRoot`, tier helpers |
| `src/cli.ts` | Entry point, arg parser, commands (`run`, `loop`, `dispatch`, `tui`, …) |
| `hooks/ghazal-stop-gate.{sh,mjs}` | Claude Code Stop hook — open-task gate |
| `hooks/ghazal-pre-tool-guard.{sh,mjs}` | Claude Code PreToolUse hook — budget + safety guard |
| `plan.md` | Task registry (checkboxes / JSON blocks) used by the Stop gate |
| `activity.md` | Chronological run log |
| `PROMPT.md` | High-level instruction set for `gzal loop` |
| `sessions.db` | SQLite/JSON session history |

## Config

gzal reads `gzal.config.json` from CWD or `~/.gzal/config.json` (env vars override):

```json
{
  "model": "claude-sonnet-4-6",
  "maxIterations": 20,
  "maxBudgetUsd": 5.0,
  "completionToken": "COMPLETE",
  "structuredOutput": true,
  "allowedTools": ["Read", "Write", "Edit", "Bash(npm run *)", "Bash(git diff *)", "Glob", "Grep"],
  "promptFile": "PROMPT.md"
}
```

`packageRoot` (optional) points schema lookup at an install/package directory; when omitted
the schema is resolved relative to the module (`src/schemas` in dev, `dist/schemas` in the
built CLI). Env overrides include `GZAL_MODEL`, `GZAL_MAX_ITERATIONS`,
`GZAL_MAX_BUDGET_USD`, `GZAL_PACKAGE_ROOT`, `ANTHROPIC_API_KEY`, `GZAL_CLOUD_URL`.

API keys belong in environment variables or your local config; the committed config only
contains placeholders and machine-local sample paths are stripped from the public snapshot.

## Architecture

```
gzal/
├── src/
│   ├── types.ts            ← shared contract (LoopOutput, Provider, ToolCall…)
│   ├── config.ts           ← loadConfig(), env overrides, tier helpers
│   ├── structured.ts       ← structured loop-output parser/validator (P0-C)
│   ├── schemas/            ← loop-output.schema.json (P0-C)
│   ├── worktree.ts         ← git worktree lane dispatcher (P0-A)
│   ├── cli.ts              ← entry point, arg parser, dispatch wiring
│   ├── orchestrator.ts     ← agent loop: plan → act → observe → loop
│   ├── executioner.ts      ← safe ToolCall executor against tool registry
│   ├── providers/          ← Anthropic/OpenAI/OpenRouter/Ollama + router
│   ├── tools/              ← bash, read_file, write_file, edit_file, glob, grep, extra tools
│   ├── hooks.ts            ← in-process lifecycle hook bus (12 events)
│   └── session.ts          ← session persistence
├── hooks/                  ← Claude Code Stop / PreToolUse gate scripts (P0-B)
├── scripts/                ← copy-assets (schema), e2e-godlike smoke
├── docs/GODLIKE-P0.md      ← slice report, verification, limits
└── gzal.config.json        ← safe example config (public snapshot)
```

## Competitor gap

| Tool | What they lack |
|------|---------------|
| Claude Code native | No worktree parallelism, no typed loop contract, no budget hooks |
| Aider | No orchestration loop, no hook system, no worktree dispatch |
| Codex CLI | No CC hook integration, no self-improvement |
| Jules (Google) | Cloud-only, no local execution |
| Devin | Black-box, no V-controlled memory, no budget control |

gzal moat: real worktree parallelism + typed `LoopOutput` + CC-native budget/stop hooks +
multi-model routing + Reem TUI + self-evolution + Arabic-first brand.

## License and status

This is the working gzal implementation (`v1.1.0-preview.1` lineage) with the GODLIKE P0
slice applied on top. P0 is built and verified; P1 router/session building blocks are
present; P2 Cloudflare Agents, P3 DSPy optimizer and P4 Ink TUI are present in-tree or
aspirational as documented in the roadmap, not part of this P0 gate. See
[docs/GODLIKE-P0.md](docs/GODLIKE-P0.md) for exact scope, test evidence, and limitations.
**No paid model calls were made during the P0 build or tests** — the e2e smoke uses a
local mock Anthropic-compatible server and fakes all git/model interactions in unit tests
except a temporary real-git repo.

---

## SteadyWrk estate

- **SteadyWrk Network Registry:** <https://yousofalali.github.io/network-registry/> — every live surface, release and repository in one verified index.
- **Estate overview:** <https://yousofalali.github.io/steadywrk-fusion/>
- **Storefront:** <https://steadywrk.app>
- **Release:** [GZAL GODLIKE P0 · godlike-p0](https://github.com/Yousofalali/gzal-godlike/releases/tag/godlike-p0) — the P0 dist zip.
- **More public work:** [QAT](https://github.com/Yousofalali/qat) · [Yansooni demo](https://yousofalali.github.io/yansooni-demo/) · [Jordan at Night](https://yousofalali.github.io/jordan-at-night/) · [Jordan AI Noise](https://yousofalali.github.io/jordan-ai-noise/)
