/**
 * gzal AI 1.0 — `gzal memory` command
 *
 * Subcommands:
 *   gzal memory list   [--limit N] [--source <src>]   List recent entries
 *   gzal memory search <query>  [--limit N]            Keyword search
 *   gzal memory clear  [--confirm]                     Wipe all entries
 *   gzal memory stats                                  Entry counts by source
 *
 * All output goes to stdout; errors to stderr.
 * Colors respect NO_COLOR env var (inherited from cli.ts pattern).
 */

import { MemoryStore } from '../memory/store.js';
import type { EvolveMemoryEntry, MemorySource } from '../memory/store.js';

// ---------------------------------------------------------------------------
// ANSI helpers — same pattern as cli.ts (no chalk dep for status output)
// ---------------------------------------------------------------------------

const isColor = process.stdout.isTTY && process.env['NO_COLOR'] === undefined;

function green(s: string): string { return isColor ? `\x1b[32m${s}\x1b[0m` : s; }
function red(s: string): string   { return isColor ? `\x1b[31m${s}\x1b[0m` : s; }
function yellow(s: string): string { return isColor ? `\x1b[33m${s}\x1b[0m` : s; }
function dim(s: string): string   { return isColor ? `\x1b[2m${s}\x1b[0m` : s; }
function bold(s: string): string  { return isColor ? `\x1b[1m${s}\x1b[0m` : s; }
function cyan(s: string): string  { return isColor ? `\x1b[36m${s}\x1b[0m` : s; }

// ---------------------------------------------------------------------------
// Parsed flags type (subset of cli.ts ParsedArgs)
// ---------------------------------------------------------------------------

interface MemoryFlags {
  positional: string[];
  flags: Map<string, string | boolean>;
}

// ---------------------------------------------------------------------------
// Entry formatter
// ---------------------------------------------------------------------------

function formatEntry(entry: EvolveMemoryEntry, index: number): string {
  const date = entry.timestamp.split('T')[0] ?? entry.timestamp;
  const time = entry.timestamp.split('T')[1]?.slice(0, 8) ?? '';
  const sourceColor =
    entry.source === 'correction' ? red :
    entry.source === 'user_feedback' ? yellow :
    entry.source === 'loop_output' ? cyan :
    dim;

  const tagsStr = entry.tags.length > 0
    ? dim(` [${entry.tags.slice(0, 3).join(', ')}]`)
    : '';

  const lines = [
    `${dim(`${index + 1}.`)} ${bold(date)} ${dim(time)} ${sourceColor(entry.source)}${tagsStr}`,
    `   ${entry.lesson}`,
    dim(`   id: ${entry.id.slice(0, 8)}…  keywords: ${entry.keywords.slice(0, 5).join(', ')}`),
  ];

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Subcommand: list
// ---------------------------------------------------------------------------

async function cmdMemoryList(store: MemoryStore, flags: Map<string, string | boolean>): Promise<void> {
  const limitStr = flags.get('limit');
  const limit = limitStr ? parseInt(limitStr as string, 10) : 20;
  const sourceFilter = flags.get('source') as MemorySource | undefined;

  const entries = await store.recent(sourceFilter ? limit * 3 : limit);

  const filtered = sourceFilter
    ? entries.filter((e) => e.source === sourceFilter).slice(0, limit)
    : entries;

  if (filtered.length === 0) {
    process.stdout.write(yellow('No memory entries found.\n'));
    return;
  }

  process.stdout.write(`${bold('gzal memory')} — ${filtered.length} recent entries\n\n`);
  for (let i = 0; i < filtered.length; i++) {
    process.stdout.write(formatEntry(filtered[i]!, i) + '\n\n');
  }
}

// ---------------------------------------------------------------------------
// Subcommand: search
// ---------------------------------------------------------------------------

async function cmdMemorySearch(
  store: MemoryStore,
  query: string,
  flags: Map<string, string | boolean>,
): Promise<void> {
  if (!query.trim()) {
    process.stderr.write(red('Error: gzal memory search requires a query string.\n'));
    process.stderr.write('Usage: gzal memory search "keyword or phrase"\n');
    process.exit(1);
  }

  const limitStr = flags.get('limit');
  const limit = limitStr ? parseInt(limitStr as string, 10) : 10;

  const entries = await store.search(query, limit);

  if (entries.length === 0) {
    process.stdout.write(yellow(`No results for: ${query}\n`));
    return;
  }

  process.stdout.write(`${bold('gzal memory search')} "${query}" — ${entries.length} results\n\n`);
  for (let i = 0; i < entries.length; i++) {
    process.stdout.write(formatEntry(entries[i]!, i) + '\n\n');
  }
}

// ---------------------------------------------------------------------------
// Subcommand: clear
// ---------------------------------------------------------------------------

async function cmdMemoryClear(
  store: MemoryStore,
  flags: Map<string, string | boolean>,
): Promise<void> {
  const confirmed = flags.has('confirm');

  if (!confirmed) {
    process.stderr.write(yellow('This will delete ALL memory entries.\n'));
    process.stderr.write('Run with --confirm to proceed: gzal memory clear --confirm\n');
    process.exit(1);
  }

  // Overwrite with empty array by writing directly via persist-like mechanism.
  // MemoryStore does not expose a bulk-delete; we reach the JSON path.
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { homedir } = await import('node:os');

  const gzalHome = join(homedir(), '.gzal');
  const jsonPath = join(gzalHome, 'memory.json');
  const sqlitePath = join(gzalHome, 'memory.db');

  // Backup before clearing
  const { existsSync } = await import('node:fs');
  if (existsSync(jsonPath)) {
    const { readFile } = await import('node:fs/promises');
    const backup = `${jsonPath}.bak.${Date.now()}`;
    await writeFile(backup, await readFile(jsonPath, 'utf-8'), 'utf-8');
    process.stdout.write(dim(`Backed up to ${backup}\n`));
  }

  await writeFile(jsonPath, '[]', 'utf-8');

  // Remove SQLite if present
  if (existsSync(sqlitePath)) {
    const { unlink } = await import('node:fs/promises');
    await unlink(sqlitePath);
    process.stdout.write(dim(`Removed ${sqlitePath}\n`));
  }

  process.stdout.write(green('Memory cleared.\n'));
}

// ---------------------------------------------------------------------------
// Subcommand: stats
// ---------------------------------------------------------------------------

async function cmdMemoryStats(store: MemoryStore): Promise<void> {
  const total = await store.count();
  const bySource = await store.countBySource();

  process.stdout.write(`${bold('gzal memory stats')}\n\n`);
  process.stdout.write(`total entries: ${bold(String(total))}\n\n`);
  process.stdout.write('by source:\n');

  const sources = Object.entries(bySource) as [MemorySource, number][];
  for (const [src, count] of sources) {
    const bar = '█'.repeat(Math.min(count, 40));
    const sourceColor =
      src === 'correction' ? red :
      src === 'user_feedback' ? yellow :
      src === 'loop_output' ? cyan :
      dim;
    process.stdout.write(`  ${sourceColor(src.padEnd(14))} ${String(count).padStart(4)} ${dim(bar)}\n`);
  }
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

function printMemoryHelp(): void {
  process.stdout.write(`${bold('gzal memory')} — Inspect and manage the MemoryStore

${bold('Usage:')}
  gzal memory list    [--limit N] [--source loop_output|user_feedback|correction|manual]
  gzal memory search  <query>  [--limit N]
  gzal memory clear   --confirm
  gzal memory stats

${bold('Examples:')}
  gzal memory list --limit 5
  gzal memory search "deploy error"
  gzal memory list --source correction
  gzal memory stats
  gzal memory clear --confirm
`);
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

/**
 * Entry point for `gzal memory <subcommand>`.
 * Called from cli.ts with the positional args after "memory".
 *
 * @param args  positional args after "memory" (e.g. ["list"], ["search", "deploy"])
 * @param flags parsed flags map from cli.ts parseArgs
 */
export async function cmdMemory(args: MemoryFlags): Promise<void> {
  const { positional, flags } = args;
  const sub = positional[0] ?? 'list';
  const store = new MemoryStore();

  switch (sub) {
    case 'list':
      await cmdMemoryList(store, flags);
      break;

    case 'search': {
      const query = positional.slice(1).join(' ');
      await cmdMemorySearch(store, query, flags);
      break;
    }

    case 'clear':
      await cmdMemoryClear(store, flags);
      break;

    case 'stats':
      await cmdMemoryStats(store);
      break;

    case 'help':
    case '--help':
    case '-h':
      printMemoryHelp();
      break;

    default:
      process.stderr.write(red(`Unknown memory subcommand: ${sub}\n`));
      printMemoryHelp();
      process.exit(1);
  }
}
