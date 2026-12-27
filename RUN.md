# gzal AI 1.0 — RUN guide (Windows)

## Prerequisites

- Node.js >= 22 (tested on v24.15.0)
- npm >= 10

## Install & Build

```bash
cd gzal-godlike
npm install
npm run build
```

## Launch commands

### Headless one-shot (primary mode)

```bash
node dist/cli.js run "your task here"
node dist/cli.js run --model claude-opus-4-8 "refactor src/auth.ts"
node dist/cli.js run --dry-run "what would you change in src/api.ts"

# Parallel worktree lanes (dry-run first: creates no worktrees or branches)
node dist/cli.js dispatch --dry-run --lanes 4 "auth + tests + docs + migration"
node dist/cli.js dispatch --lanes 4 "auth + tests + docs + migration"

# Structured loop output: set "structuredOutput": true in gzal.config.json
# (see docs/GODLIKE-P0.md and src/schemas/loop-output.schema.json)

# Claude Code hook gates: see hooks/README.md
#   Stop        -> hooks/ghazal-stop-gate.sh
#   PreToolUse  -> hooks/ghazal-pre-tool-guard.sh

# P0 verification suites (all model calls mocked; no paid API calls)
npm run typecheck
npm run test:p0
npm run test:hooks
npm run test:e2e
```

### Version / help

```bash
node dist/cli.js version
node dist/cli.js --help
```

### Autonomous loop (reads PROMPT.md)

```bash
node dist/cli.js loop
node dist/cli.js loop --max-iterations 30
```

### TUI (Ink terminal dashboard)

```bash
node dist/cli.js tui
```

Requires ANTHROPIC_API_KEY to be set (TUI uses the provider directly, not the subprocess fallback).

### Global install (npm link)

```bash
cd gzal-godlike
npm link
# then from anywhere:
gzal run "your task"
gzal version
gzal tui
```

### Bun

Bun can run the built output:

```bash
bun run dist/cli.js run "your task"
```

## Environment variables

| Var | Purpose |
|-----|---------|
| `ANTHROPIC_API_KEY` | Required for direct provider usage (tui, provider lane) |
| `OPENAI_API_KEY` | Optional — enables GPT-4o fallback |
| `OPENROUTER_API_KEY` | Optional — enables OpenRouter fallback |
| `GZAL_MODEL` | Override default model |
| `GZAL_MAX_ITERATIONS` | Override max iterations (default 20) |
| `GZAL_MAX_BUDGET_USD` | Override budget cap (default $5.00) |
| `GZAL_DRY_RUN=1` | Enable dry-run globally |
| `GZAL_VERBOSE=1` | Enable verbose tool logging |

## Layer status

| Layer | Status | Notes |
|-------|--------|-------|
| **spine** (cli/config/orchestrator/executioner) | RUNS | Full subprocess + provider path |
| **tui** (Ink dashboard) | RUNS | Requires ANTHROPIC_API_KEY for live streaming |
| **providers** (anthropic/openai/openrouter/ollama) | RUNS | Anthropic + OpenAI providers built; router auto-fallbacks |
| **tools** (bash/read/write/edit/glob/grep) | RUNS | All 6 tools active with safety guards |
| **opsec** (guardInput/guardOutput/guardTool) | RUNS | 3-layer guard; zero runtime deps |
| **memory** (MemoryStore JSON+SQLite) | RUNS | JSON store; SQLite via node:sqlite (Node 24 built-in) |
| **evolve** (Evolver/lesson distillation) | RUNS | Syncs to ~/.claude/lessons.md |
| **logicizer** (z3-solver formal verification) | OFF (feature-flagged) | z3-solver in optionalDependencies; Logicizer.enabled=false by default. Set `enableLogicizer: true` in gzal.config.json to activate when z3-solver is installed |

## What was made optional

`z3-solver@^4.13.4` was moved from `dependencies` to `optionalDependencies`. The `Logicizer` class in `src/logic/index.ts` already had `enabled: false` as its default — it lazy-imports z3 only when `enabled=true`. Core install succeeds even if z3-solver fails (native WASM binary install can fail on some Windows setups).

To install z3-solver manually after:

```bash
npm install z3-solver
```

Then in `gzal.config.json`:

```json
{ "enableLogicizer": true }
```

## Config file

Create `gzal.config.json` in your project root:

```json
{
  "model": "claude-sonnet-4-6",
  "maxIterations": 30,
  "maxBudgetUsd": 10.0,
  "verbose": false,
  "dryRun": false
}
```
