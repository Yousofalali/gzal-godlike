#!/usr/bin/env node
/**
 * ghazal-stop-gate.mjs — Claude Code Stop hook: open-task gate.
 *
 * Reads the Claude Code hook payload from stdin. If the project's plan file
 * still contains unchecked tasks, the hook BLOCKS the stop (exit code 2 +
 * stderr reason), so the agent keeps working instead of declaring victory
 * early. When every task is checked off (or no plan file / no tasks exist),
 * the hook exits 0 and the stop proceeds.
 *
 * Plan file resolution (first match wins):
 *   GZAL_PLAN_FILE env → gzal.config.json#planFile → plan.md
 *
 * Supported task formats:
 *   - Markdown checkboxes:  - [ ] open task   /   - [x] done task
 *   - JSON files:           ["task", ...] or {"tasks":[{text|title|name, done|status}]}
 *   - Fenced ```json blocks inside Markdown with the same task shapes
 *   - Long-horizon planner graphs: {"nodes": {"id": {title, status}}}
 *
 * Loop guard: when Claude Code sends `stop_hook_active: true` (it is already
 * continuing because of this hook), the gate allows the stop so an unfinished
 * plan cannot trap the session in an infinite Stop-hook loop. Override with
 * GZAL_STOP_GATE_IGNORE_ACTIVE=1.
 *
 * Disable entirely with GZAL_STOP_GATE=0.
 * Verbose decisions: GZAL_STOP_GATE_VERBOSE=1.
 *
 * Zero dependencies; runs on Node >= 18. POSIX wrapper: ghazal-stop-gate.sh
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const DONE_STATUSES = new Set([
  'done',
  'complete',
  'completed',
  'closed',
  'cancelled',
  'canceled',
  'skipped',
]);

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

function taskFromValue(raw, source) {
  if (typeof raw === 'string') {
    const text = raw.trim();
    return text ? { text, done: false, source } : null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = String(
    raw.text ?? raw.title ?? raw.task ?? raw.name ?? raw.description ?? '',
  ).trim();
  if (!text) return null;
  const status = typeof raw.status === 'string' ? raw.status.toLowerCase() : '';
  const done =
    raw.done === true ||
    raw.completed === true ||
    raw.checked === true ||
    DONE_STATUSES.has(status) ||
    raw.done === 'true';
  return { text, done, source };
}

function collectJsonTasks(value, out, depth = 0) {
  if (value == null || depth > 6) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      const task = taskFromValue(item, 'json');
      if (task) out.push(task);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const key of ['tasks', 'items', 'todos', 'steps', 'nodes']) {
      const child = value[key];
      if (Array.isArray(child)) {
        collectJsonTasks(child, out, depth + 1);
      } else if (child && typeof child === 'object') {
        // e.g. long-horizon planner graph: nodes is a record<id, node>.
        collectJsonTasks(Object.values(child), out, depth + 1);
      }
    }
  }
}

/** Parse tasks out of Markdown checkboxes and/or embedded JSON. */
function parseTasks(text) {
  const tasks = [];
  let match;

  // Markdown checkboxes: "- [ ] task", "* [x] task", "1. [ ] task".
  const checkbox = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+?)\s*$/gm;
  while ((match = checkbox.exec(text)) !== null) {
    const title = match[2].replace(/\s+#.*$/, '').trim();
    if (title) {
      tasks.push({ text: title, done: match[1].toLowerCase() === 'x', source: 'checkbox' });
    }
  }

  // Fenced ```json blocks inside Markdown.
  const fence = /```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi;
  while ((match = fence.exec(text)) !== null) {
    try {
      collectJsonTasks(JSON.parse(match[1]), tasks);
    } catch {
      // Not JSON — ignore the block.
    }
  }

  // Whole file is JSON.
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      collectJsonTasks(JSON.parse(trimmed), tasks);
    } catch {
      // Not JSON — ignore.
    }
  }

  // Deduplicate by task text (first occurrence wins).
  const seen = new Set();
  return tasks.filter((task) => {
    const key = task.text.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function resolvePlan(payload) {
  const cwd = resolve(
    (typeof payload.cwd === 'string' && payload.cwd) ||
      process.env.GZAL_HOOK_CWD ||
      process.env.CLAUDE_PROJECT_DIR ||
      process.cwd(),
  );
  let planFile = process.env.GZAL_PLAN_FILE || '';
  if (!planFile) {
    const cfg =
      readJson(join(cwd, 'gzal.config.json')) ?? readJson(join(cwd, '.gzal', 'config.json'));
    if (cfg && typeof cfg.planFile === 'string' && cfg.planFile.trim()) {
      planFile = cfg.planFile.trim();
    }
  }
  if (!planFile) planFile = 'plan.md';
  return { cwd, planFile, planPath: resolve(cwd, planFile) };
}

function verbose(message) {
  if (process.env.GZAL_STOP_GATE_VERBOSE === '1') {
    process.stderr.write(`[ghazal-stop-gate] ${message}\n`);
  }
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf-8').trim();
}

async function main() {
  // Fail-open: a malformed payload must never trap the user's session.
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw) payload = JSON.parse(raw);
  } catch {
    payload = {};
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};

  if (['0', 'false', 'off', 'no'].includes(String(process.env.GZAL_STOP_GATE ?? '').toLowerCase())) {
    verbose('disabled via GZAL_STOP_GATE');
    return;
  }

  // Standard Claude Code guard against Stop-hook loops.
  if (payload.stop_hook_active === true && process.env.GZAL_STOP_GATE_IGNORE_ACTIVE !== '1') {
    verbose('stop_hook_active=true — allowing stop to avoid a loop');
    return;
  }

  const { cwd, planFile, planPath } = resolvePlan(payload);
  if (!existsSync(planPath)) {
    verbose(`no plan file at ${planPath} — allowing stop`);
    return;
  }

  let text;
  try {
    text = readFileSync(planPath, 'utf-8');
  } catch (err) {
    verbose(`cannot read ${planPath}: ${err instanceof Error ? err.message : String(err)} — allowing stop`);
    return;
  }

  const tasks = parseTasks(text);
  const open = tasks.filter((task) => !task.done);
  if (tasks.length === 0) {
    verbose(`no tasks found in ${planPath} — allowing stop`);
    return;
  }
  if (open.length === 0) {
    verbose(`all ${tasks.length} task(s) done — allowing stop`);
    return;
  }

  const shown = open
    .slice(0, 8)
    .map((task) => `  - [ ] ${task.text}`)
    .join('\n');
  const more = open.length > 8 ? `\n  … and ${open.length - 8} more` : '';
  const rel = relative(cwd, planPath) || planFile;
  const reason =
    `ghazal stop-gate: ${open.length} open task(s) remain in ${rel}:\n` +
    `${shown}${more}\n` +
    'Complete them and check them off (or remove them) before stopping. ' +
    'Set GZAL_STOP_GATE=0 to disable this gate.';

  process.stderr.write(`${reason}\n`);
  process.exitCode = 2;
}

main().catch((err) => {
  // Fail-open on internal errors.
  verbose(`internal error (allowing stop): ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 0;
});
