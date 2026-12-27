/**
 * gzal AI 1.0 — Changelog Generator
 *
 * Two changelog sources merged into one output:
 *   1. Git log — conventional commit parsing (feat/fix/chore/refactor/docs/test/perf/ci/build)
 *   2. Session activity — from ~/.gzal/sessions.db or activity.md files in CWD
 *
 * Output formats:
 *   - Markdown string (for CHANGELOG.md or terminal display)
 *   - ChangelogEntry[] (for structured consumers)
 *
 * CLI surface (wired from cli.ts):
 *   gzal changelog [--since <ref>] [--until <ref>] [--format md|json]
 *
 * Design: zero new deps — uses node:child_process (git) + existing session.ts
 */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ChangeType =
  | 'feat'
  | 'fix'
  | 'chore'
  | 'refactor'
  | 'docs'
  | 'test'
  | 'perf'
  | 'ci'
  | 'build'
  | 'session'
  | 'other';

export interface ChangelogEntry {
  timestamp: string;     // ISO 8601
  type: ChangeType;
  scope?: string;        // e.g. "observability", "tui"
  subject: string;       // short description
  hash?: string;         // git commit hash (7 chars)
  breaking?: boolean;
  source: 'git' | 'session';
}

export interface ChangelogOptions {
  /** Git ref or ISO date to start from. Default: 30 days ago. */
  since?: string;
  /** Git ref to stop at. Default: HEAD. */
  until?: string;
  /** Working directory (must be a git repo for git entries). Default: process.cwd(). */
  cwd?: string;
  /** Include session activity entries. Default: true. */
  includeSessions?: boolean;
  /** Max entries to return. Default: 200. */
  maxEntries?: number;
}

// ---------------------------------------------------------------------------
// Conventional commit parser
// ---------------------------------------------------------------------------

/** Regex: `type(scope)!: subject` or `type: subject` */
const CC_RE = /^(?<type>[a-z]+)(?:\((?<scope>[^)]+)\))?(?<breaking>!)?\s*:\s*(?<subject>.+)$/;

type ConvCommitType = ChangeType | string;

const TYPE_MAP: Record<string, ChangeType> = {
  feat:     'feat',
  feature:  'feat',
  fix:      'fix',
  bugfix:   'fix',
  chore:    'chore',
  refactor: 'refactor',
  docs:     'docs',
  doc:      'docs',
  test:     'test',
  tests:    'test',
  perf:     'perf',
  ci:       'ci',
  build:    'build',
};

function parseCommitSubject(subject: string): {
  type: ChangeType;
  scope?: string;
  subject: string;
  breaking: boolean;
} {
  const m = CC_RE.exec(subject.trim());
  if (!m?.groups) {
    return { type: 'other', subject: subject.trim(), breaking: false };
  }

  const rawType: ConvCommitType = m.groups['type'] ?? '';
  const type: ChangeType = TYPE_MAP[rawType] ?? 'other';
  const scope = m.groups['scope'] || undefined;
  const sub = (m.groups['subject'] ?? '').trim();
  const breaking = m.groups['breaking'] === '!';

  return { type, scope, subject: sub, breaking };
}

// ---------------------------------------------------------------------------
// Git log reader
// ---------------------------------------------------------------------------

function gitLog(opts: { since?: string; until?: string; cwd: string }): ChangelogEntry[] {
  const sinceRef = opts.since ?? `${new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10)}`;
  const untilRef = opts.until ?? 'HEAD';

  const cmd = [
    'git', 'log',
    `--since="${sinceRef}"`,
    `--until="${untilRef}"`,
    '--no-merges',
    '--format=%H|%aI|%s',  // hash|authordate_ISO|subject
  ].join(' ');

  let raw = '';
  try {
    raw = execSync(cmd, { cwd: opts.cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch {
    // Not a git repo, or git not available
    return [];
  }

  const entries: ChangelogEntry[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const sep = trimmed.indexOf('|');
    const sep2 = trimmed.indexOf('|', sep + 1);
    if (sep < 0 || sep2 < 0) continue;

    const hash = trimmed.slice(0, sep).slice(0, 7);
    const ts = trimmed.slice(sep + 1, sep2);
    const subject = trimmed.slice(sep2 + 1);

    const parsed = parseCommitSubject(subject);
    entries.push({
      timestamp: ts,
      type: parsed.type,
      scope: parsed.scope,
      subject: parsed.subject,
      hash,
      breaking: parsed.breaking || undefined,
      source: 'git',
    });
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Session activity reader (from activity.md files)
// ---------------------------------------------------------------------------

function readActivityFile(cwd: string): ChangelogEntry[] {
  const activityPath = join(cwd, 'activity.md');
  if (!existsSync(activityPath)) return [];

  const entries: ChangelogEntry[] = [];
  try {
    const raw = readFileSync(activityPath, 'utf-8');
    // Each line is typically: `- [ISO_DATE] action description`
    for (const line of raw.split('\n')) {
      const m = /^[-*]\s+\[([^\]]+)\]\s+(.+)$/.exec(line.trim());
      if (!m) continue;
      const ts = m[1] ?? '';
      const desc = m[2] ?? '';
      entries.push({
        timestamp: ts,
        type: 'session',
        subject: desc.slice(0, 200),
        source: 'session',
      });
    }
  } catch {
    // best-effort
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Markdown renderer
// ---------------------------------------------------------------------------

const TYPE_EMOJI: Record<ChangeType, string> = {
  feat:     'feat',
  fix:      'fix',
  chore:    'chore',
  refactor: 'refactor',
  docs:     'docs',
  test:     'test',
  perf:     'perf',
  ci:       'ci',
  build:    'build',
  session:  'session',
  other:    'other',
};

const TYPE_HEADER: Record<ChangeType, string> = {
  feat:     '### Features',
  fix:      '### Bug Fixes',
  chore:    '### Chores',
  refactor: '### Refactoring',
  docs:     '### Documentation',
  test:     '### Tests',
  perf:     '### Performance',
  ci:       '### CI',
  build:    '### Build',
  session:  '### Session Activity',
  other:    '### Other',
};

export function entriesToMarkdown(
  entries: ChangelogEntry[],
  opts: { version?: string; dateRange?: string } = {},
): string {
  if (entries.length === 0) {
    const title = opts.version ? `## v${opts.version}` : '## Changelog';
    const dateRange = opts.dateRange ? ` — ${opts.dateRange}` : '';
    return `${title}${dateRange}\n\nNo changes found.\n`;
  }

  const title = opts.version ? `## v${opts.version}` : '## Changelog';
  const dateRange = opts.dateRange ? ` — ${opts.dateRange}` : '';

  // Group by type
  const grouped = new Map<ChangeType, ChangelogEntry[]>();
  for (const entry of entries) {
    const list = grouped.get(entry.type) ?? [];
    list.push(entry);
    grouped.set(entry.type, list);
  }

  // Ordered type rendering
  const TYPE_ORDER: ChangeType[] = [
    'feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'build', 'ci', 'chore', 'session', 'other',
  ];

  const lines: string[] = [`${title}${dateRange}`, ''];

  for (const type of TYPE_ORDER) {
    const group = grouped.get(type);
    if (!group || group.length === 0) continue;

    lines.push(TYPE_HEADER[type]);
    for (const e of group) {
      const scope = e.scope ? `**${e.scope}:** ` : '';
      const breaking = e.breaking ? ' ⚠️ BREAKING' : '';
      const hash = e.hash ? ` \`${e.hash}\`` : '';
      const ts = e.timestamp ? ` _(${e.timestamp.slice(0, 10)})_` : '';
      lines.push(`- ${scope}${e.subject}${breaking}${hash}${ts}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Generate changelog entries from git + session activity.
 */
export function generateChangelog(opts: ChangelogOptions = {}): ChangelogEntry[] {
  const cwd = opts.cwd ?? process.cwd();
  const maxEntries = opts.maxEntries ?? 200;
  const includeSessions = opts.includeSessions ?? true;

  const gitEntries = gitLog({ since: opts.since, until: opts.until, cwd });

  const sessionEntries: ChangelogEntry[] = includeSessions
    ? readActivityFile(cwd)
    : [];

  // Merge + sort by timestamp descending
  const all = [...gitEntries, ...sessionEntries]
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, maxEntries);

  return all;
}

/**
 * Generate a markdown changelog string.
 */
export function generateChangelogMarkdown(
  opts: ChangelogOptions & { version?: string } = {},
): string {
  const entries = generateChangelog(opts);
  const since = opts.since ?? '30 days ago';
  const until = opts.until ?? 'HEAD';
  return entriesToMarkdown(entries, {
    version: opts.version,
    dateRange: `${since} → ${until}`,
  });
}
