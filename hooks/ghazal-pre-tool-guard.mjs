#!/usr/bin/env node
/**
 * ghazal-pre-tool-guard.mjs — Claude Code PreToolUse hook: budget + safety guard.
 *
 * Reads the Claude Code hook payload from stdin:
 *   { hook_event_name: "PreToolUse", tool_name, tool_input, cwd, session_id, ... }
 *
 * Blocks a tool call (exit code 2 + stderr reason) when:
 *   1. Budget: spentUsd >= budgetUsd. Budget comes from
 *      GZAL_HOOK_BUDGET_USD → state.budgetUsd → gzal.config.json#maxBudgetUsd → 5.
 *      Record actual spend with: node hooks/ghazal-pre-tool-guard.mjs --record-spend 0.42
 *   2. Tool-call cap: session tool calls >= maxToolCalls
 *      (GZAL_HOOK_MAX_TOOL_CALLS → state.maxToolCalls → 200).
 *   3. Destructive Bash commands (rm -rf /, git push --force, git reset --hard,
 *      mkfs/dd to devices, fork bomb, shutdown/reboot, curl|sh).
 *   4. Write/Edit outside the project cwd.
 *
 * Overrides (for intentional work):
 *   GZAL_HOOK_ALLOW_DANGEROUS=1   allow destructive commands
 *   GZAL_HOOK_ALLOW_OUTSIDE=1     allow writes outside cwd
 *   GZAL_HOOK_DISABLE=1           bypass this guard entirely
 *   GZAL_HOOK_BUDGET_USD=<n>      override budget
 *   GZAL_HOOK_MAX_TOOL_CALLS=<n>  override tool-call cap (0 = unlimited)
 *   GZAL_HOOK_STATE=<path>        override state file (default <cwd>/.gzal/hook-state.json)
 *
 * State file:
 *   { "spentUsd": 0, "budgetUsd": 5, "maxToolCalls": 200, "sessions": { "<id>": { "toolCalls": 0 } } }
 *
 * Manual commands:
 *   node hooks/ghazal-pre-tool-guard.mjs --record-spend <usd> [--cwd <path>]
 *   node hooks/ghazal-pre-tool-guard.mjs --set-budget <usd> [--cwd <path>]
 *   node hooks/ghazal-pre-tool-guard.mjs --status [--cwd <path>]
 *
 * Fail-open on malformed input or internal errors: hooks must not break tools.
 * Zero dependencies; runs on Node >= 18. POSIX wrapper: ghazal-pre-tool-guard.sh
 */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const DEFAULT_MAX_TOOL_CALLS = 200;
const DEFAULT_BUDGET_USD = 5;
const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'write_file', 'edit_file']);
const PATH_KEYS = ['file_path', 'path', 'notebook_path', 'target_file'];

const DESTRUCTIVE_PATTERNS = [
  {
    name: 'rm -rf on root/home/current directory',
    re: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(?:--[a-z-]+\s+)*(?:\/|~|\$HOME|\$\{HOME\}|\.\.?)(?:\s|\/\*|$)/,
  },
  {
    name: 'git push --force',
    re: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?\b|\s-f(?:\s|$))/,
  },
  {
    name: 'git reset --hard',
    re: /\bgit\s+reset\s+--hard\b/,
  },
  {
    name: 'disk format / raw device write',
    re: /\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\b[^\n]*\bif=[^\n]*\bof=\/dev\/|\bformat\s+[a-zA-Z]:/,
  },
  {
    name: 'fork bomb',
    re: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  },
  {
    name: 'system shutdown/reboot',
    re: /(?:^|[;&|]\s*)(?:sudo\s+)?(?:shutdown|reboot|poweroff|halt)\b/,
  },
  {
    name: 'remote script piped to shell',
    re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/,
  },
];

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

function numeric(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function cliCwd() {
  const idx = process.argv.indexOf('--cwd');
  const fromArg = idx >= 0 ? process.argv[idx + 1] : undefined;
  return resolve(
    fromArg ||
      process.env.GZAL_HOOK_CWD ||
      process.env.CLAUDE_PROJECT_DIR ||
      process.cwd(),
  );
}

function statePathFor(cwd) {
  const override = process.env.GZAL_HOOK_STATE;
  return override ? resolve(cwd, override) : join(cwd, '.gzal', 'hook-state.json');
}

function loadState(path) {
  const raw = readJson(path);
  const state = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (!state.sessions || typeof state.sessions !== 'object' || Array.isArray(state.sessions)) {
    state.sessions = {};
  }
  state.spentUsd = numeric(state.spentUsd) ?? 0;
  return state;
}

function saveState(path, state) {
  // Best-effort: a state write failure must not block a normal tool call.
  try {
    mkdirSync(dirname(path), { recursive: true });
    const body = `${JSON.stringify(state, null, 2)}\n`;
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, body, 'utf-8');
      renameSync(tmp, path);
    } catch {
      writeFileSync(path, body, 'utf-8');
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function configFor(cwd) {
  return readJson(join(cwd, 'gzal.config.json')) ?? readJson(join(cwd, '.gzal', 'config.json'));
}

function effectiveBudget(cwd, state) {
  const cfg = configFor(cwd);
  return (
    numeric(process.env.GZAL_HOOK_BUDGET_USD) ??
    numeric(state.budgetUsd) ??
    numeric(cfg && cfg.maxBudgetUsd) ??
    DEFAULT_BUDGET_USD
  );
}

function effectiveMaxToolCalls(state) {
  return (
    numeric(process.env.GZAL_HOOK_MAX_TOOL_CALLS) ??
    numeric(state.maxToolCalls) ??
    DEFAULT_MAX_TOOL_CALLS
  );
}

function isInside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf-8').trim();
}

function block(reason) {
  process.stderr.write(`ghazal pre-tool-guard: ${reason}\n`);
  process.exitCode = 2;
}

function handleCliStateCommand() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) return false;
  const cmd = argv[0];
  const cwd = cliCwd();
  const statePath = statePathFor(cwd);
  const state = loadState(statePath);

  if (cmd === '--status') {
    process.stdout.write(
      `${JSON.stringify(
        {
          cwd,
          statePath,
          spentUsd: state.spentUsd,
          budgetUsd: effectiveBudget(cwd, state),
          maxToolCalls: effectiveMaxToolCalls(state),
          sessions: state.sessions,
        },
        null,
        2,
      )}\n`,
    );
    return true;
  }

  if (cmd === '--record-spend' || cmd === '--set-budget') {
    const raw = argv[1];
    const value = numeric(raw);
    if (value === undefined) {
      process.stderr.write(`Usage: ghazal-pre-tool-guard.mjs ${cmd} <non-negative number> [--cwd <path>]\n`);
      process.exitCode = 1;
      return true;
    }
    if (cmd === '--record-spend') {
      state.spentUsd = Math.round((state.spentUsd + value) * 1_000_000) / 1_000_000;
    } else {
      state.budgetUsd = value;
    }
    saveState(statePath, state);
    process.stdout.write(
      `${JSON.stringify({ statePath, spentUsd: state.spentUsd, budgetUsd: effectiveBudget(cwd, state) })}\n`,
    );
    return true;
  }

  return false;
}

async function main() {
  if (handleCliStateCommand()) return;

  if (['1', 'true', 'yes', 'on'].includes(String(process.env.GZAL_HOOK_DISABLE ?? '').toLowerCase())) {
    return;
  }

  // Fail-open on malformed payload.
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw) payload = JSON.parse(raw);
  } catch {
    payload = {};
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};

  const cwd = resolve(
    (typeof payload.cwd === 'string' && payload.cwd) ||
      process.env.GZAL_HOOK_CWD ||
      process.env.CLAUDE_PROJECT_DIR ||
      process.cwd(),
  );
  const statePath = statePathFor(cwd);
  const state = loadState(statePath);
  const sessionId = String(payload.session_id ?? payload.sessionId ?? 'unknown');
  if (!state.sessions[sessionId] || typeof state.sessions[sessionId] !== 'object') {
    state.sessions[sessionId] = { toolCalls: 0 };
  }
  const session = state.sessions[sessionId];
  const toolCalls = numeric(session.toolCalls) ?? 0;

  const toolName = String(payload.tool_name ?? payload.tool ?? '');
  const toolKey = toolName.toLowerCase();
  let toolInput = payload.tool_input ?? payload.input ?? {};
  if (typeof toolInput === 'string') {
    try {
      toolInput = JSON.parse(toolInput);
    } catch {
      toolInput = {};
    }
  }
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) toolInput = {};

  // 1. Budget guard.
  const budgetUsd = effectiveBudget(cwd, state);
  if (state.spentUsd >= budgetUsd) {
    block(
      `budget exhausted: spent $${state.spentUsd} >= budget $${budgetUsd}. ` +
        `Raise the budget (GZAL_HOOK_BUDGET_USD or --set-budget <usd>) or stop the run. ` +
        `State: ${statePath}`,
    );
    return;
  }

  // 2. Tool-call cap (0 disables the cap).
  const maxToolCalls = effectiveMaxToolCalls(state);
  if (maxToolCalls > 0 && toolCalls >= maxToolCalls) {
    block(
      `tool-call cap reached for session ${sessionId}: ${toolCalls}/${maxToolCalls}. ` +
        `Finish up, or raise GZAL_HOOK_MAX_TOOL_CALLS / set maxToolCalls in ${statePath}.`,
    );
    return;
  }

  // 3. Destructive Bash commands.
  if (toolKey === 'bash' && process.env.GZAL_HOOK_ALLOW_DANGEROUS !== '1') {
    const command = typeof toolInput.command === 'string' ? toolInput.command : '';
    for (const pattern of DESTRUCTIVE_PATTERNS) {
      if (pattern.re.test(command)) {
        block(
          `blocked Bash command (${pattern.name}): ${command.slice(0, 160)}. ` +
            'Set GZAL_HOOK_ALLOW_DANGEROUS=1 to override for an intentional destructive operation.',
        );
        return;
      }
    }
  }

  // 4. Writes/edits outside the project cwd.
  if (WRITE_TOOLS.has(toolKey) && process.env.GZAL_HOOK_ALLOW_OUTSIDE !== '1') {
    for (const key of PATH_KEYS) {
      const rawPath = toolInput[key];
      if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
      const target = resolve(cwd, rawPath);
      if (!isInside(cwd, target)) {
        block(
          `blocked ${toolName || 'write'} outside the project root: ${target} is not inside ${cwd}. ` +
            'Set GZAL_HOOK_ALLOW_OUTSIDE=1 to override.',
        );
        return;
      }
    }
  }

  // Allowed: count the call and persist (best-effort).
  session.toolCalls = toolCalls + 1;
  saveState(statePath, state);
}

main().catch(() => {
  // Fail-open on internal errors.
  process.exitCode = 0;
});
