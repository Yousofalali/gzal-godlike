/**
 * gzal — Central Slash-Command Registry
 *
 * Single source of truth for gzal's top-level commands. The CLI dispatcher
 * (src/cli.ts) and the TUI slash-command palette both consume this registry
 * so that command names, aliases, categories, and help text never drift apart.
 *
 * This module is PURE: data + pure functions only. Zero side effects, zero
 * external dependencies. It performs no I/O and reads no globals, so it is safe
 * to import from anywhere (CLI, TUI, tests, docs generators).
 *
 * The command list mirrors the `switch (command)` block in src/cli.ts and the
 * `printHelp()` output. When a new command is added to the dispatcher, add a
 * matching CommandDef here.
 *
 * Example wiring in cli.ts:
 *   import { resolveCommand, COMMAND_REGISTRY } from './commands/registry.js';
 *   const def = resolveCommand(command);          // alias-aware lookup
 *   const canonical = def?.name ?? command;        // normalise alias → name
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Command grouping used for help/palette rendering.
 *   Core    — everyday entry points (run, tui, init)
 *   Agent   — autonomous / multi-agent execution (loop, dispatch, fanout, steadywrk)
 *   Session — persistent state (memory, evolve, sessions)
 *   Tools   — capability surfaces (shell, workflow, serve, import, mcp, skill)
 *   Info    — read-only diagnostics & metadata (version, help, status, tier, bug, cards)
 */
export type CommandCategory = 'Core' | 'Agent' | 'Session' | 'Tools' | 'Info';

/** Stable ordering for rendering grouped command lists. */
export const COMMAND_CATEGORIES: readonly CommandCategory[] = [
  'Core',
  'Agent',
  'Session',
  'Tools',
  'Info',
] as const;

/**
 * A single top-level command definition.
 * `name` is the canonical token the dispatcher switches on.
 */
export interface CommandDef {
  /** Canonical command token (matches a `case` in cli.ts). */
  name: string;
  /** One-line description for help / palette rendering. */
  description: string;
  /** Grouping for help output. */
  category: CommandCategory;
  /** Alternate tokens that resolve to this command (e.g. `mem` → `memory`). */
  aliases: string[];
  /** Short usage hint shown after the command name, e.g. `<task>` or `<sub>`. */
  argsHint?: string;
}

// ---------------------------------------------------------------------------
// Registry data
// ---------------------------------------------------------------------------

/**
 * The canonical command list. Order within the array is preserved by
 * `commandsByCategory()` / `listByCategory()` so help output is deterministic.
 */
export const COMMAND_REGISTRY: readonly CommandDef[] = [
  // ----- Core -----
  {
    name: 'run',
    description: 'Headless one-shot task (through the orchestrator).',
    category: 'Core',
    aliases: [],
    argsHint: '<task>',
  },
  {
    name: 'tui',
    description: 'Launch the Ink terminal dashboard.',
    category: 'Core',
    aliases: [],
  },
  {
    name: 'init',
    description: 'Interactive setup wizard (API key + config).',
    category: 'Core',
    aliases: [],
  },

  // ----- Agent -----
  {
    name: 'loop',
    description: 'Ralph autonomous iteration loop (reads PROMPT.md).',
    category: 'Agent',
    aliases: [],
    argsHint: '[options]',
  },
  {
    name: 'dispatch',
    description: 'Parallel worktree dispatch (--lanes N).',
    category: 'Agent',
    aliases: [],
    argsHint: '[options] <task>',
  },
  {
    name: 'fanout',
    description: 'Parallel multi-agent fanout with bounded concurrency.',
    category: 'Agent',
    aliases: [],
    argsHint: '<task>',
  },
  {
    name: 'steadywrk',
    description: 'Steady-work controller: status | state | metrics | agents | directives | directive <text> | kill <id>.',
    category: 'Agent',
    aliases: ['sw'],
    argsHint: '<sub>',
  },

  // ----- Session -----
  {
    name: 'memory',
    description: 'Long-term memory: list | search <q> | clear --confirm | stats.',
    category: 'Session',
    aliases: ['mem'],
    argsHint: '<sub>',
  },
  {
    name: 'evolve',
    description: 'Evolution store: show | ingest <text> | search <q>.',
    category: 'Session',
    aliases: [],
    argsHint: '<sub>',
  },
  {
    name: 'sessions',
    description: 'Session history: list | show <id> | delete <id>.',
    category: 'Session',
    aliases: ['session'],
    argsHint: '<sub>',
  },

  // ----- Tools -----
  {
    name: 'shell',
    description: 'Background shells: list | show <id> | kill <id> | logs <id>.',
    category: 'Tools',
    aliases: [],
    argsHint: '[sub]',
  },
  {
    name: 'workflow',
    description: 'Run a workflow DSL script (.js/.ts).',
    category: 'Tools',
    aliases: [],
    argsHint: '<script>',
  },
  {
    name: 'serve',
    description: 'Start the HTTP REST + SSE server.',
    category: 'Tools',
    aliases: [],
    argsHint: '[options]',
  },
  {
    name: 'import',
    description: 'Import config from Claude Code, Cursor, Aider, etc.',
    category: 'Tools',
    aliases: [],
    argsHint: '[tool]',
  },
  {
    name: 'mcp',
    description: 'MCP catalog: add <name> | remove <name> | list [--category <c>].',
    category: 'Tools',
    aliases: [],
    argsHint: '<sub>',
  },
  {
    name: 'skill',
    description: 'Skills: list | show <id> | new <name> | run <id> | install <path>.',
    category: 'Tools',
    aliases: [],
    argsHint: '<sub>',
  },

  // ----- Info -----
  {
    name: 'status',
    description: 'Show live health: providers, model, memory, router.',
    category: 'Info',
    aliases: [],
  },
  {
    name: 'tier',
    description: 'Show the current gzal tier + entitlements.',
    category: 'Info',
    aliases: [],
  },
  {
    name: 'cards',
    description: 'Capability cards: all | models | agents | model <id> | agent <id>.',
    category: 'Info',
    aliases: [],
    argsHint: '[sub]',
  },
  {
    name: 'bug',
    description: 'Collect diagnostics and open a bug report.',
    category: 'Info',
    aliases: [],
  },
  {
    name: 'version',
    description: 'Print the gzal version.',
    category: 'Info',
    aliases: ['-v', '--version'],
  },
  {
    name: 'help',
    description: 'Show the help message.',
    category: 'Info',
    aliases: ['-h', '--help'],
  },
] as const;

// ---------------------------------------------------------------------------
// Lookup index (built once, at module load — pure derivation of static data)
// ---------------------------------------------------------------------------

/**
 * name|alias (lowercased) → CommandDef. Built eagerly from COMMAND_REGISTRY.
 * This is a pure derivation of static data, not a side effect.
 */
const RESOLVE_INDEX: ReadonlyMap<string, CommandDef> = (() => {
  const index = new Map<string, CommandDef>();
  for (const def of COMMAND_REGISTRY) {
    index.set(def.name.toLowerCase(), def);
    for (const alias of def.aliases) {
      index.set(alias.toLowerCase(), def);
    }
  }
  return index;
})();

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a command token (canonical name OR alias) to its CommandDef.
 * Case-insensitive. Returns undefined for unknown tokens.
 *
 * @example resolveCommand('mem')      // → memory CommandDef
 * @example resolveCommand('--version') // → version CommandDef
 */
export function resolveCommand(nameOrAlias: string): CommandDef | undefined {
  if (!nameOrAlias) return undefined;
  return RESOLVE_INDEX.get(nameOrAlias.toLowerCase());
}

/** True if the token resolves to a known command (name or alias). */
export function isKnownCommand(nameOrAlias: string): boolean {
  return resolveCommand(nameOrAlias) !== undefined;
}

/** Every token (canonical names + aliases) the dispatcher accepts. */
export function allCommandTokens(): string[] {
  return [...RESOLVE_INDEX.keys()];
}

/**
 * Group every command by category, preserving registry order within each group
 * and category order from COMMAND_CATEGORIES. Categories with no commands are
 * present as empty arrays so callers can rely on a complete record.
 */
export function commandsByCategory(): Record<CommandCategory, CommandDef[]> {
  const grouped = {
    Core: [],
    Agent: [],
    Session: [],
    Tools: [],
    Info: [],
  } as Record<CommandCategory, CommandDef[]>;

  for (const def of COMMAND_REGISTRY) {
    grouped[def.category].push(def);
  }
  return grouped;
}

/**
 * List commands for a single category (registry order preserved).
 * Returns a fresh array; the registry itself is never mutated.
 */
export function listByCategory(category: CommandCategory): CommandDef[] {
  return COMMAND_REGISTRY.filter((def) => def.category === category);
}
