# GZAL — GODLIKE P0 Ship Report

**Source:** the real `gzal` implementation (private `Yousofalali/gzal`, branch
`feat/godlike-p0`), NOT a new standalone skeleton. The private repo already contained
the provider stack, router, `WorktreeDispatcher` module and `LoopOutput` type, but the
CLI's `dispatch` was still the old in-place N-copy loop, `structuredOutput` was a
config-only flag, and the Claude Code Stop/PreToolUse gate scripts did not exist.

**Public mirror of this slice:** <https://github.com/Yousofalali/gzal-godlike>
(single clean snapshot commit; private git history and machine-local paths are not
included). **Private working branch:** `feat/godlike-p0` on `Yousofalali/gzal`.

---

## 1. What was broken / missing before

| Gap found in the real repo | Evidence |
|---|---|
| `src/worktree.ts` existed but was never imported by the CLI (`grep` showed only self-references + a comment in `fanout.ts`) | `cmdDispatch` in `src/cli.ts` built `[Lane i/n] <same task>` in the same CWD, split `maxIterations` by lanes and never created a worktree |
| `WorktreeDispatcher` removed worktrees with `--force` after detached-HEAD runs; uncommitted lane work was discarded and no lane branch/commit existed | `src/worktree.ts` at `2de1371` |
| No dry-run path that avoided model calls | `gzal dispatch --dry-run` did not exist; the old `cmdDispatch` ignored `dryRun` |
| Boolean flags before a positional task were swallowed as flag values (`gzal dispatch --dry-run "task"` saw no task) | `parseArgs()` treated any `--flag` followed by a non-dash token as a value flag |
| `structuredOutput` was in `config.ts` / `GzalConfigSchema` but never read | `grep structuredOutput src` → only `config.ts` |
| `LoopOutput` existed as an interface, but completion relied on `response.stopReason === 'end_turn'` / `assistantText.includes(token)` | `orchestrator.ts` at `2de1371` |
| No `src/schemas/loop-output.schema.json`, no `src/structured.ts` | absent from tree |
| No Claude Code hook scripts (`hooks/ghazal-stop-gate.sh`, `hooks/ghazal-pre-tool-guard.sh`) | only in-process `src/hooks.ts` event bus existed |
| No `packageRoot` config field | `config.ts` at `2de1371` |

---

## 2. Shipped P0 slices

### A — Worktree dispatch (`src/worktree.ts`, `src/cli.ts`)

- Rewrote `WorktreeDispatcher` around an injectable `GitRunner` + `LaneRunner`.
- `plan()` is a pure dry-run: validates the repo and HEAD, splits the task, computes
  lane branches/worktree paths/budget share, performs **only** read-only `git rev-parse`
  calls, creates no directories and calls no provider.
- `run()`:
  - validates lanes (integer 1–8) and non-empty task;
  - creates one branch + worktree per lane at the base commit
    (`git worktree add -b gzal/lane-<runId>-<n> .gzal-wt/<runId>/lane-<n> <sha>`);
  - runs all lanes concurrently with `Promise.allSettled`, so a throwing lane becomes an
    `error` `LoopOutput` instead of cancelling siblings;
  - passes isolated per-lane CWDs, full `maxIterations` per lane, and `maxBudgetUsd / lanes`;
  - collects changed files with `git status --porcelain --untracked-files=all` (tracked +
    untracked; renames/quoted paths handled);
  - commits lane work on the lane branch with `-c user.name=gzal -c user.email=gzal@localhost
    -c commit.gpgsign=false commit --no-verify -m "gzal(lane N/M): <summary>"`;
  - removes the worktree only after a successful commit (or when there was nothing to
    commit). Commit/status failure preserves the worktree and reports a harness error so
    uncommitted work is never lost;
  - rolls back already-created worktrees/branches if a later `git worktree add` fails;
  - removes empty `.gzal-wt` base directories; `--keep-worktrees` keeps them intentionally.
- `cmdDispatch` now calls the dispatcher; supports `--lanes`, `--dry-run`, `--json`,
  `--keep-worktrees`; prints lane status, commit SHA, changed files, preserved-worktree
  notices, and `git merge <branch>` hints.
- `parseArgs` now knows boolean flags (`--dry-run`, `--json`, `--verbose`,
  `--keep-worktrees`, …) and supports `--flag=value`, so `gzal dispatch --dry-run "task"`
  and `gzal run --dry-run "task"` work.
- `.gzal-wt/` added to `.gitignore`.

### B — Claude Code hooks (`hooks/`)

- `hooks/ghazal-stop-gate.mjs` (+ `.sh` wrapper): reads CC Stop payload from stdin; blocks
  with exit 2 + stderr when the plan has open tasks. Supports Markdown checkboxes
  (`- [ ]`, `- [x]`), JSON arrays/`{tasks,items,todos,steps,nodes}`, fenced ```json blocks
  in Markdown, and long-horizon planner node graphs. Plan file resolution:
  `GZAL_PLAN_FILE` → `gzal.config.json#planFile` → `plan.md`. Honors
  `stop_hook_active:true` (loop guard; `GZAL_STOP_GATE_IGNORE_ACTIVE=1` overrides),
  `GZAL_STOP_GATE=0` disable, `GZAL_STOP_GATE_VERBOSE=1` debug. Fails open.
- `hooks/ghazal-pre-tool-guard.mjs` (+ `.sh` wrapper): reads CC PreToolUse payload; blocks
  with exit 2 + stderr when:
  1. `spentUsd >= budgetUsd` (budget from `GZAL_HOOK_BUDGET_USD` → state → config
     `maxBudgetUsd` → $5; spend recorded via `--record-spend <usd>`, budget changed via
     `--set-budget <usd>`, inspect via `--status`);
  2. per-session tool calls ≥ cap (`GZAL_HOOK_MAX_TOOL_CALLS` → state → 200; `0` disables);
  3. Bash command matches destructive deny-list: `rm -rf` on `/`, `~`, `$HOME`, `.`, `..`;
     `git push --force`/`--force-with-lease`/`-f`; `git reset --hard`; `mkfs`/`dd of=/dev`/
     `format X:`; fork bomb; `shutdown`/`reboot`/`poweroff`/`halt`; `curl|wget … | sh`;
  4. Write/Edit/MultiEdit/NotebookEdit path resolves outside the project cwd.
  Overrides: `GZAL_HOOK_ALLOW_DANGEROUS=1`, `GZAL_HOOK_ALLOW_OUTSIDE=1`,
  `GZAL_HOOK_DISABLE=1`. Allowed calls increment and persist the per-session count in
  `.gzal/hook-state.json` (`GZAL_HOOK_STATE` overrides). Fails open on malformed input.
- `.sh` wrappers normalize Windows paths, avoid external `dirname`, and support
  `GZAL_NODE` for Git Bash where the Node install dir is not on bash's PATH.
- `hooks/README.md` documents Claude Code `settings.json` installation (bash and
  Node-direct variants), formats, env overrides and limitations.

### C — Typed structured loop output (`src/structured.ts`, schema, orchestrator, config)

- Created `src/schemas/loop-output.schema.json` (draft 2020-12): object, no extra keys,
  required `status` + `summary`, `status ∈ {complete, running, error}`, optional
  `filesModified` (≤500 strings), `completionToken`; conditional `if status=complete then
  required completionToken`.
- Created `src/structured.ts`:
  - `extractJsonCandidates()` — fenced ```json blocks, raw JSON, then a balanced-brace
    scan for JSON embedded in prose (handles braces/quotes inside strings; capped scan).
  - `parseStructuredLoopOutput()` / `validateStructuredLoopOutput()` — zod schema
    (strict) + JSON-Schema conditional; `complete` requires a non-empty token and, when
    an expected token is supplied, an exact match.
  - `toLoopOutput()` — merges model-reported files with tool-tracked files (deduped),
    carries iterations/model/usage, only emits `completionToken` for complete.
  - `buildStructuredOutputPrompt()` — the contract injected into the system prompt.
  - `resolveLoopOutputSchemaPath()` / `loadLoopOutputSchema()` /
    `getLoopOutputSchemaJson()` — resolves the schema module-relative or from
    `packageRoot`; used for `claude -p --json-schema`.
- Extended `src/orchestrator.ts`:
  - injects the structured contract into the system prompt when enabled;
  - a tool-free assistant turn is parsed; `complete`/`error` are terminal, `running`
    continues; a tool-calling turn is intermediate and never parsed as a result;
  - invalid tool-free output triggers a corrective user turn naming the parser error;
  - in structured mode, `stopReason === 'end_turn'`, `response.isComplete`, and
    `COMPLETE` in prose no longer force completion;
  - `--json-schema` is passed to the `claude -p` subprocess fallback, the contract is
    appended to its prompt, and `structured_output` from the JSON envelope is parsed;
  - output summary/files/status come from the structured result; `max_iterations` when
    the model never emits a terminal status; `filesModified` deduped.
- Extended `src/config.ts`: `structuredOutput` already existed; added `packageRoot` to
  defaults schema/interface and `GZAL_PACKAGE_ROOT` env override. Existing
  `modelForTier`/`fallbackModel` remain and are now covered by tests.
- Added `scripts/copy-assets.mjs` and wired `npm run build` to copy `src/schemas` into
  `dist/schemas` so the built CLI resolves the schema.

### P1 status (not rebuilt — already present)

- **Model router / fallback:** `src/providers/router.ts` + `src/tiers/` + config
  `modelForTier`/`fallbackModel` already implement tier chains and rate-limit fallback
  in `ProviderRouter.withFallback`/`Orchestrator` error handling. Added config tests
  proving tiers + fallback resolution.
- **Session persistence:** `src/session.ts` already stores sessions (SQLite with JSON
  fallback) and the `gzal sessions` CLI exists. Not duplicated.

---

## 3. Verification (run 2026-12-27, Windows, Node v26.15.1)

All model calls are mocked: unit tests inject a fake `Provider`; hook tests spawn the
real scripts with synthetic payloads; the e2e smoke starts a local HTTP server on
`127.0.0.1` that speaks the Anthropic Messages API shape (fake provider) and the fake
`git` runner never invokes Claude. **No paid calls.**

| Gate | Command | Result |
|---|---|---|
| TypeScript | `npm run typecheck` | pass (no errors) |
| P0 unit/integration | `npm run test:p0` | **50 pass, 0 fail** (12 suites) |
| Hooks | `npm run test:hooks` | **24 pass, 0 fail** (3 suites; includes both `.sh` wrappers under Git Bash) |
| Build | `npm run build` | success; `dist/schemas/loop-output.schema.json` copied |
| Built CLI help | `node dist/cli.js --help` | shows worktree dispatch / `--keep-worktrees` / dry-run example |
| Built CLI dry-run | `node dist/cli.js dispatch --dry-run --lanes 2 "alpha + beta"` | exit 0; plan printed; no `.gzal-wt` created |
| E2E smoke | `node scripts/e2e-godlike.mjs` (`npm run test:e2e`) | **PASS** — see below |

E2E smoke output (built `dist/cli.js`, mock provider on localhost):

```
GODLIKE P0 e2e smoke: PASS
mockProvider: { port: 49767, pings: 3, toolTurns: 3, completeTurns: 3, total: 9 }
checks: ["gzal run (structuredOutput + mock provider)",
         "gzal dispatch --lanes 2 (real worktrees + structured lanes)"]

gzal run (exit 0): status: complete, iterations: 2, modified: lane-artifact.txt,
  summary: "fake provider completed the lane"

gzal dispatch --lanes 2 (exit 0):
  ✓ Lane 1: complete (2 iter) branch=gzal/lane-20261227-035424-30fdd1-1 commit=b644b767b2
      files: lane-artifact.txt
  ✓ Lane 2: complete (2 iter) branch=gzal/lane-20261227-035424-30fdd1-2 commit=8275c8b2e0
      files: lane-artifact.txt
  (main checkout clean; main HEAD unchanged; .gzal-wt removed; both lane branches
   contain lane-artifact.txt; branch commits are independent and mergeable)
```

Real-git integration tests additionally verify lane branches/commits and that merging
one lane brings only that lane's file into `main`.

**Pre-existing failures confirmed on pristine `main` (`2de1371`)** — not caused by this
slice: `src/import/index.test.ts` ("PostToolUse maps correctly"; host hook environment),
`src/tools/extra.test.ts` (`sh`/`sg` not available on Windows), and
`src/longhorizon/self-correct.test.ts` (exceeds 45s on this machine). The legacy full
`npm test` suite should not be used as the P0 gate on Windows.

---

## 4. Limitations / deliberate scope

- **Merging is manual.** Dispatch commits each lane to its ownership branch and prints
  merge commands; it does not auto-merge into the base branch (avoids surprising
  conflicts on the live checkout). Conflicting lanes are the caller's merge decision.
- **Lane cap 8** (hard-coded, matching the roadmap's 8 isolated context windows).
- **Task splitting is best-effort.** Explicit ` + ` / `|` / `;` / newline separators are
  deterministic; otherwise lanes get the full task with a focus-area tag. For complex
  work, pass explicitly decomposed tasks (`"auth + tests + docs + migration"`).
- **Worktree base is inside the repo root** (`<root>/.gzal-wt/<runId>`). It is removed at
  the end; if the target repo does not ignore `.gzal-wt/`, it may show as untracked in
  the main checkout *during* the run only. Preserved worktrees remain on disk by design.
- **Structured output on the provider path is prompt-enforced** (the provider abstraction
  has no JSON-response-format parameter); the parser rejects malformed output and the
  loop retries with a correction until `maxIterations`. Only the `claude -p` fallback
  passes the native `--json-schema` flag.
- **Structured completion requires a tool-free final turn.** A model that calls tools on
  the last allowed iteration ends as `max_iterations` even if its prose says done —
  intentional typed-contract behaviour.
- **Subprocess structured output** valid-shape failures are terminal (`error`) because the
  fallback has no multi-turn conversation to correct; the `claude` CLI must support
  `--json-schema` and `--output-format json` (`structured_output` envelope).
- **Hooks are conservative but lexical.** Stop gate does not interpret free-form prose
  plans (no recognizable tasks → fail-open). Pre-tool guard does not follow symlinks or
  inspect Bash redirections for outside-cwd writes. `stop_hook_active` intentionally wins
  over open tasks after one continuation to prevent Stop-hook loops.
- **Budget is as accurate as the spend recorded.** Claude Code's hook payload has no
  token cost; the guard exposes `--record-spend` / state for a driver or meter to update.
  The default tool-call cap (200/session) is a backstop, not a cost model.
- **No paid Claude/API calls were made** in building or testing; the e2e smoke points at
  a local mock server and unit tests inject a fake provider. No API keys are committed.

---

## 5. Files changed (private branch `feat/godlike-p0`)

New:

- `src/structured.ts`, `src/structured.test.ts`
- `src/schemas/loop-output.schema.json`
- `src/worktree.test.ts`, `src/orchestrator-structured.test.ts`, `src/config.test.ts`
- `hooks/ghazal-stop-gate.mjs`, `hooks/ghazal-stop-gate.sh`
- `hooks/ghazal-pre-tool-guard.mjs`, `hooks/ghazal-pre-tool-guard.sh`
- `hooks/hooks.test.mjs`, `hooks/README.md`
- `scripts/copy-assets.mjs`, `scripts/e2e-godlike.mjs`
- `docs/GODLIKE-P0.md`

Updated:

- `src/worktree.ts` (rewritten around plan/run, branches, commits, rollback, cleanup)
- `src/cli.ts` (`cmdDispatch` wiring, `--dry-run`/`--json`/`--keep-worktrees`, boolean
  flag parsing + `--flag=value`, help text)
- `src/orchestrator.ts` (structured branch, corrective turns, `--json-schema` fallback)
- `src/config.ts` (`packageRoot`, `GZAL_PACKAGE_ROOT`)
- `package.json` (`test:p0`, `test:hooks`, `test:e2e`; build copies assets)
- `.gitignore` (`.gzal-wt/`), `README.md`, `RUN.md` (paths)

Public snapshot differences: machine-local `plugins/moe-registry.json` and the
`liveOps`/`plugins` sections of `gzal.config.json` are removed; install paths are generic;
git history is a single clean commit.
