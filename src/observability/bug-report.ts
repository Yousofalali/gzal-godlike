/**
 * gzal AI 1.0 — `gzal bug` Command
 *
 * Collects:
 *   - gzal version + Node version + platform
 *   - Sanitized config snapshot (API keys REDACTED)
 *   - Most recent crash file (if any exists in ~/.gzal/crashes/)
 *   - Last 100 log lines from today's log
 *   - Git info: branch, HEAD commit, dirty status
 *   - Optional repro steps from --repro flag or stdin prompt
 *
 * Writes report to ~/.gzal/bug-reports/<ISO>.md
 * Prints the file path on completion so the user can attach it.
 *
 * Wire in cli.ts:
 *   case 'bug': await cmdBug(config, cwd, { repro: flags.get('repro') as string }); break;
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { execSync } from 'node:child_process';
import type { GzalConfig } from '../config.js';
import { getLogger } from './logger.js';
import { listCrashFiles, readCrashFile } from './crash.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BugReportOptions {
  /** Pre-filled repro steps (from --repro flag). */
  repro?: string;
  /** Override output directory. Default: ~/.gzal/bug-reports */
  outDir?: string;
  /** Version string. */
  version?: string;
  /** Skip git info (e.g. not in a git repo). */
  noGit?: boolean;
}

export interface BugReportData {
  timestamp: string;
  version: string;
  node_version: string;
  platform: string;
  arch: string;
  config_snapshot: string;          // JSON string (sanitized)
  recent_log_lines: string[];
  recent_crash: string | null;      // JSON string of most recent crash
  git: {
    branch: string | null;
    head: string | null;
    dirty: boolean;
  };
  repro: string;
  file_path: string;
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

function getGitInfo(cwd: string): BugReportData['git'] {
  const run = (cmd: string): string | null => {
    try {
      return execSync(cmd, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    } catch {
      return null;
    }
  };

  const branch = run('git rev-parse --abbrev-ref HEAD');
  const head   = run('git rev-parse --short HEAD');
  const dirty  = (run('git status --porcelain') ?? '').length > 0;

  return { branch, head, dirty };
}

// ---------------------------------------------------------------------------
// Config sanitizer (same logic as crash.ts scrubConfig, duplicated here
// so bug-report.ts has zero import from crash.ts at runtime if isolated)
// ---------------------------------------------------------------------------

const SCRUB_KEYS = new Set([
  'anthropicApiKey', 'openaiApiKey', 'apiKey', 'serverToken',
  'key', 'secret', 'password', 'token',
]);

function scrubValue(val: unknown, depth = 0): unknown {
  if (depth > 5) return '[deep]';
  if (val === null || val === undefined || typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (Array.isArray(val)) return val.map((v) => scrubValue(v, depth + 1));
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = SCRUB_KEYS.has(k) ? '[REDACTED]' : scrubValue(v, depth + 1);
    }
    return out;
  }
  return String(val);
}

// ---------------------------------------------------------------------------
// Markdown renderer
// ---------------------------------------------------------------------------

function renderMarkdown(data: BugReportData): string {
  const lines: string[] = [
    `# gzal Bug Report`,
    ``,
    `**Date:** ${data.timestamp}`,
    `**Version:** ${data.version}`,
    `**Node:** ${data.node_version}`,
    `**Platform:** ${data.platform} / ${data.arch}`,
    ``,
    `## Reproduction Steps`,
    ``,
    data.repro.trim() || '_No repro steps provided. Edit this file before submitting._',
    ``,
    `## Environment`,
    ``,
    '```json',
    data.config_snapshot,
    '```',
    ``,
  ];

  if (data.git.branch) {
    lines.push(`## Git`);
    lines.push('');
    lines.push(`- Branch: \`${data.git.branch}\``);
    lines.push(`- HEAD: \`${data.git.head ?? 'unknown'}\``);
    lines.push(`- Dirty: ${data.git.dirty ? 'yes' : 'no'}`);
    lines.push('');
  }

  if (data.recent_crash) {
    lines.push(`## Most Recent Crash`);
    lines.push('');
    lines.push('```json');
    lines.push(data.recent_crash);
    lines.push('```');
    lines.push('');
  }

  if (data.recent_log_lines.length > 0) {
    lines.push(`## Recent Log (last ${data.recent_log_lines.length} lines)`);
    lines.push('');
    lines.push('```');
    for (const l of data.recent_log_lines) {
      lines.push(l);
    }
    lines.push('```');
    lines.push('');
  }

  lines.push(`---`);
  lines.push(`_Generated by gzal v${data.version}_`);

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Generate and write a bug report.
 * Returns the path to the written file.
 */
export async function generateBugReport(
  config: Partial<GzalConfig> | null,
  opts: BugReportOptions = {},
): Promise<string> {
  const version = opts.version ?? '?';
  const outDir = opts.outDir ?? join(homedir(), '.gzal', 'bug-reports');

  if (!existsSync(outDir)) {
    mkdirSync(outDir, { recursive: true });
  }

  // Config snapshot
  const configSnapshot = config
    ? JSON.stringify(scrubValue(config), null, 2)
    : '{}';

  // Recent logs
  let recentLogLines: string[] = [];
  try {
    recentLogLines = getLogger().tail(100);
  } catch {
    // logger not initialized — skip
  }

  // Most recent crash
  let recentCrash: string | null = null;
  const crashFiles = listCrashFiles();
  if (crashFiles.length > 0) {
    const crashCtx = readCrashFile(crashFiles[0]!);
    recentCrash = crashCtx ? JSON.stringify(crashCtx, null, 2) : null;
  }

  // Git info
  const git = opts.noGit
    ? { branch: null, head: null, dirty: false }
    : getGitInfo(process.cwd());

  // Build report data
  const ts = new Date().toISOString();
  const filename = `bug-${ts.replace(/:/g, '-').replace(/\./g, '-')}.md`;
  const filePath = join(outDir, filename);

  const data: BugReportData = {
    timestamp: ts,
    version,
    node_version: process.version,
    platform: process.platform,
    arch: process.arch,
    config_snapshot: configSnapshot,
    recent_log_lines: recentLogLines,
    recent_crash: recentCrash,
    git,
    repro: opts.repro ?? '',
    file_path: filePath,
  };

  const md = renderMarkdown(data);
  writeFileSync(filePath, md, 'utf-8');

  return filePath;
}

/**
 * `gzal bug` CLI command handler.
 * Writes report and prints path to stdout.
 */
export async function cmdBug(
  config: Partial<GzalConfig> | null,
  cwd: string,
  opts: BugReportOptions = {},
): Promise<void> {
  const isColor = process.stdout.isTTY && process.env['NO_COLOR'] === undefined;
  const amber = (s: string) => isColor ? `\x1b[38;2;229;138;15m${s}\x1b[0m` : s;
  const dim   = (s: string) => isColor ? `\x1b[2m${s}\x1b[0m` : s;
  const green = (s: string) => isColor ? `\x1b[32m${s}\x1b[0m` : s;

  process.stdout.write(`${amber('gzal bug')} — collecting report...\n`);

  const filePath = await generateBugReport(config, { ...opts, version: opts.version });

  process.stdout.write(`\n${green('report written:')} ${filePath}\n`);
  process.stdout.write(`${dim('attach this file when opening a GitHub issue')}\n\n`);
}
