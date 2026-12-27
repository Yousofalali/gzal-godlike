/**
 * gzal Skill System
 *
 * SKILL.md-based registry that mirrors Claude Code's skill architecture.
 *
 * Discovery order (first found wins per skill name):
 *   1. Project scope:  <cwd>/.gzal/skills/<name>/SKILL.md
 *                      <cwd>/.gzal/skills/<name>.md
 *   2. Global scope:   ~/.gzal/skills/<name>/SKILL.md
 *                      ~/.gzal/skills/<name>.md
 *
 * Frontmatter fields (YAML-lite, `---` delimited):
 *   name:        Slug used for lookup and invocation (no spaces)
 *   description: One-line shown in `gzal skill list`
 *   trigger:     Natural-language patterns that auto-invoke this skill (comma-sep)
 *   model:       Optional model override (e.g. "claude-opus-4-8")
 *   tier:        Router tier override (architecture|implement|guard|research|auto)
 *   args:        Comma-separated argument names the skill accepts
 *
 * Model-triggered invocation:
 *   The SkillRegistry exposes match(userInput) which scores every skill's trigger
 *   patterns against the input text. The caller (Orchestrator / TUI) uses the
 *   result to auto-prepend the skill's SKILL.md content to the system prompt.
 *
 * CLI surface:
 *   gzal skill list                    — show all discovered skills
 *   gzal skill show <name>             — print SKILL.md content
 *   gzal skill new <name>              — scaffold ~/.gzal/skills/<name>/SKILL.md
 *   gzal skill run <name> [args...]    — run a skill as a one-shot task
 *
 * Import interop:
 *   Skills discovered during `gzal import claude-code` land in ImportedSkill[].
 *   installImportedSkills() writes them to ~/.gzal/skills/ so they become
 *   first-class gzal skills going forward.
 *
 * Wiring line for cli.ts:
 *   case 'skill': {
 *     const { cmdSkill } = await import('./skills/index.js');
 *     await cmdSkill(positional, flags, config, cwd);
 *     break;
 *   }
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { GzalConfig } from '../config.js';
import type { TaskTier } from '../types.js';

// ---------------------------------------------------------------------------
// Skill frontmatter type
// ---------------------------------------------------------------------------

export interface SkillFrontmatter {
  /** Slug (no spaces). Defaults to the directory/file name. */
  name: string;
  /** One-line description for `gzal skill list`. */
  description: string;
  /**
   * Comma-separated natural-language trigger patterns.
   * Patterns are matched (case-insensitive substring) against user input.
   * Example: "deploy,ship it,push to prod"
   */
  trigger: string;
  /** Optional model override. */
  model?: string;
  /** Optional router tier override. */
  tier?: TaskTier;
  /** Comma-separated argument names (informational). */
  args?: string;
}

// ---------------------------------------------------------------------------
// Skill record — parsed, normalised, disk-backed
// ---------------------------------------------------------------------------

export interface SkillRecord {
  /** Unique slug. Project-scope overrides global-scope of same name. */
  name: string;
  description: string;
  /** Parsed trigger strings (lowercased). */
  triggers: string[];
  /** Full SKILL.md content (including frontmatter). */
  content: string;
  /** Absolute path to the SKILL.md file. */
  sourcePath: string;
  /** 'project' | 'global' */
  scope: 'project' | 'global';
  /** Optional model override from frontmatter. */
  model?: string;
  /** Optional tier override from frontmatter. */
  tier?: TaskTier;
  /** Optional argument names. */
  args?: string[];
}

// ---------------------------------------------------------------------------
// Trigger match result
// ---------------------------------------------------------------------------

export interface SkillMatch {
  skill: SkillRecord;
  /**
   * Score 0-1. Higher = stronger match.
   * 1.0  = exact trigger string found in input.
   * 0.5  = all trigger words present but not as a phrase.
   * 0.0  = no match.
   */
  score: number;
  /** The trigger string that produced the match. */
  matchedTrigger: string;
}

// ---------------------------------------------------------------------------
// Frontmatter parser (YAML-lite, no external dep)
// ---------------------------------------------------------------------------

function parseFrontmatter(content: string): {
  fm: Partial<SkillFrontmatter>;
  body: string;
} {
  const fm: Partial<SkillFrontmatter> = {};
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!fmMatch) return { fm, body: content };

  const block = fmMatch[1] ?? '';
  for (const line of block.split('\n')) {
    const kv = line.match(/^(\w+):\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1] as keyof SkillFrontmatter;
    const val = kv[2]!.trim();
    // All frontmatter values are strings in the raw file
    (fm as Record<string, string>)[key] = val;
  }

  const body = content.slice((fmMatch[0] ?? '').length);
  return { fm, body };
}

function normaliseSkill(
  rawName: string,
  content: string,
  sourcePath: string,
  scope: 'project' | 'global',
): SkillRecord {
  const { fm } = parseFrontmatter(content);
  const name = fm.name ?? rawName;
  const description = fm.description ?? '';
  const triggerRaw = fm.trigger ?? '';
  const triggers = triggerRaw
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  const args = fm.args
    ? fm.args.split(',').map((a) => a.trim()).filter(Boolean)
    : undefined;

  let tier: TaskTier | undefined;
  if (fm.tier && ['architecture', 'implement', 'guard', 'research', 'auto'].includes(fm.tier)) {
    tier = fm.tier as TaskTier;
  }

  return {
    name,
    description,
    triggers,
    content,
    sourcePath,
    scope,
    model: fm.model,
    tier,
    args,
  };
}

// ---------------------------------------------------------------------------
// Directory scanner
// ---------------------------------------------------------------------------

/**
 * Scan a skills directory and return SkillRecord[].
 * Supports two layouts:
 *   <dir>/<name>/SKILL.md      — subdirectory with SKILL.md (preferred)
 *   <dir>/<name>.md            — flat markdown file
 */
export function scanSkillDir(
  dir: string,
  scope: 'project' | 'global',
): SkillRecord[] {
  if (!existsSync(dir)) return [];

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const skills: SkillRecord[] = [];

  for (const entry of entries) {
    if (entry.startsWith('.')) continue;
    const entryPath = join(dir, entry);

    let skillPath: string | null = null;
    let rawName = entry.replace(/\.md$/, '');

    try {
      const st = statSync(entryPath);
      if (st.isDirectory()) {
        const nested = join(entryPath, 'SKILL.md');
        if (existsSync(nested)) {
          skillPath = nested;
          rawName = entry;
        }
      } else if (entry.endsWith('.md') && !entry.startsWith('_')) {
        skillPath = entryPath;
      }
    } catch {
      continue;
    }

    if (!skillPath) continue;

    let raw: string;
    try {
      raw = readFileSync(skillPath, 'utf-8');
    } catch {
      continue;
    }

    skills.push(normaliseSkill(rawName, raw, skillPath, scope));
  }

  return skills;
}

// ---------------------------------------------------------------------------
// SkillRegistry — the main class
// ---------------------------------------------------------------------------

export class SkillRegistry {
  private readonly _skills = new Map<string, SkillRecord>();

  /**
   * Build a registry from two scan passes (project wins over global).
   * Call `SkillRegistry.load(cwd)` instead of constructing directly.
   */
  register(skill: SkillRecord): void {
    // Project-scope always wins; global only if no project entry
    const existing = this._skills.get(skill.name);
    if (!existing || skill.scope === 'project') {
      this._skills.set(skill.name, skill);
    }
  }

  /** All registered skills as an array (sorted by name). */
  get all(): SkillRecord[] {
    return [...this._skills.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Look up a skill by exact slug. */
  get(name: string): SkillRecord | undefined {
    return this._skills.get(name);
  }

  /** Number of skills in the registry. */
  get size(): number {
    return this._skills.size;
  }

  // -------------------------------------------------------------------------
  // Model-triggered invocation
  // -------------------------------------------------------------------------

  /**
   * Score the input against every skill's trigger patterns.
   *
   * Scoring rules (applied per trigger string):
   *   1.0 — phrase found verbatim in lowercased input (exact phrase match)
   *   0.7 — all whitespace-separated words of the trigger present anywhere
   *   0.0 — no match
   *
   * Returns matches sorted descending by score (highest first).
   * Only returns skills with score > 0.
   */
  match(userInput: string): SkillMatch[] {
    const lower = userInput.toLowerCase();
    const results: SkillMatch[] = [];

    for (const skill of this._skills.values()) {
      let bestScore = 0;
      let bestTrigger = '';

      for (const trigger of skill.triggers) {
        if (!trigger) continue;
        let score = 0;

        if (lower.includes(trigger)) {
          // Full phrase present
          score = 1.0;
        } else {
          // Check if all words present individually
          const words = trigger.split(/\s+/).filter(Boolean);
          if (words.length > 0 && words.every((w) => lower.includes(w))) {
            score = 0.7;
          }
        }

        if (score > bestScore) {
          bestScore = score;
          bestTrigger = trigger;
        }
      }

      if (bestScore > 0) {
        results.push({ skill, score: bestScore, matchedTrigger: bestTrigger });
      }
    }

    return results.sort((a, b) => b.score - a.score);
  }

  /**
   * Best single match for a given input, or null if nothing scored > 0.
   * Convenience wrapper around match().
   */
  bestMatch(userInput: string): SkillMatch | null {
    const matches = this.match(userInput);
    return matches[0] ?? null;
  }

  // -------------------------------------------------------------------------
  // Factory
  // -------------------------------------------------------------------------

  /**
   * Load the registry for a given CWD.
   * Scans project dir first, then global dir (project wins on name collision).
   */
  static load(cwd: string): SkillRegistry {
    const registry = new SkillRegistry();

    // Global scope first (lower priority)
    const globalDir = join(homedir(), '.gzal', 'skills');
    for (const skill of scanSkillDir(globalDir, 'global')) {
      registry.register(skill);
    }

    // Project scope (higher priority — overwrites global)
    const projectDir = join(cwd, '.gzal', 'skills');
    for (const skill of scanSkillDir(projectDir, 'project')) {
      registry.register(skill);
    }

    return registry;
  }
}

// ---------------------------------------------------------------------------
// Singleton (module-level, per-process)
// ---------------------------------------------------------------------------

let _globalRegistry: SkillRegistry | null = null;

/**
 * Get the global SkillRegistry, loading it if not yet initialised.
 * Calling this multiple times returns the same registry (lazy-load once).
 */
export function getSkillRegistry(cwd: string = process.cwd()): SkillRegistry {
  if (_globalRegistry) return _globalRegistry;
  _globalRegistry = SkillRegistry.load(cwd);
  return _globalRegistry;
}

/** Reset the singleton. Intended for tests only. */
export function resetSkillRegistry(): void {
  _globalRegistry = null;
}

// ---------------------------------------------------------------------------
// Import interop — install ImportedSkill[] into ~/.gzal/skills/
// ---------------------------------------------------------------------------

export interface ImportedSkillSlim {
  name: string;
  content: string;
  sourcePath: string;
}

/**
 * Install an array of imported skills (from `gzal import`) into
 * ~/.gzal/skills/<name>/SKILL.md.
 *
 * Skips skills that already exist unless `overwrite: true`.
 * Returns a summary of what was written vs skipped.
 */
export function installImportedSkills(
  skills: ImportedSkillSlim[],
  opts: { overwrite?: boolean; verbose?: boolean } = {},
): { written: string[]; skipped: string[] } {
  const written: string[] = [];
  const skipped: string[] = [];
  const base = join(homedir(), '.gzal', 'skills');
  mkdirSync(base, { recursive: true });

  for (const skill of skills) {
    const dir = join(base, skill.name);
    const dest = join(dir, 'SKILL.md');

    if (existsSync(dest) && !opts.overwrite) {
      skipped.push(skill.name);
      if (opts.verbose) {
        process.stderr.write(`[gzal:skills] skip ${skill.name} (already exists)\n`);
      }
      continue;
    }

    mkdirSync(dir, { recursive: true });
    writeFileSync(dest, skill.content, 'utf-8');
    written.push(skill.name);
    if (opts.verbose) {
      process.stderr.write(`[gzal:skills] installed ${skill.name} → ${dest}\n`);
    }
  }

  return { written, skipped };
}

// ---------------------------------------------------------------------------
// Scaffolding — `gzal skill new <name>`
// ---------------------------------------------------------------------------

const SKILL_TEMPLATE = (name: string, description: string): string =>
  `---
name: ${name}
description: ${description}
trigger: ${name.replace(/-/g, ' ')}
model: claude-sonnet-4-6
tier: implement
args:
---

# ${name.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}

${description}

## Steps

1. (Describe what this skill does step by step)
2. Use available tools: bash, read_file, write_file, edit_file, glob, grep
3. Output the result

## Example

\`\`\`
gzal skill run ${name}
\`\`\`

## Completion criteria

- Task completed successfully
- Output the token: COMPLETE
`;

/**
 * Scaffold a new skill at ~/.gzal/skills/<name>/SKILL.md.
 * Does NOT overwrite an existing skill.
 *
 * @param name        Slug (no spaces, lowercase-kebab)
 * @param description One-line description
 * @param global      true = ~/.gzal/skills/, false = <cwd>/.gzal/skills/
 * @param cwd         Working directory (used if global=false)
 * @returns Absolute path to the created file, or null if already exists.
 */
export function scaffoldSkill(
  name: string,
  description: string,
  global = true,
  cwd: string = process.cwd(),
): string | null {
  const slug = name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  if (!slug) throw new Error('Skill name must contain at least one alphanumeric character.');

  const base = global
    ? join(homedir(), '.gzal', 'skills')
    : join(cwd, '.gzal', 'skills');

  const dir = join(base, slug);
  const dest = join(dir, 'SKILL.md');

  if (existsSync(dest)) return null; // already exists — caller decides

  mkdirSync(dir, { recursive: true });
  writeFileSync(dest, SKILL_TEMPLATE(slug, description), 'utf-8');
  return dest;
}

// ---------------------------------------------------------------------------
// System prompt integration
// ---------------------------------------------------------------------------

/**
 * Build the skill injection prefix for the Orchestrator system prompt.
 *
 * When the user's input matches a skill, prepend this to the system prompt
 * so the model receives the full skill procedure.
 *
 * @param skill  The matched SkillRecord
 * @param args   Optional key-value argument map
 * @returns      System prompt prefix string
 */
export function buildSkillPrefix(
  skill: SkillRecord,
  args: Record<string, string> = {},
): string {
  let body = skill.content;

  // Strip frontmatter for the model — it only needs the procedure
  body = body.replace(/^---\r?\n[\s\S]*?\r?\n---(\r?\n|$)/, '');

  // Substitute {{arg}} placeholders
  for (const [key, val] of Object.entries(args)) {
    body = body.replace(new RegExp(`\\{\\{${key}\\}\\}`, 'g'), val);
  }

  return `## Active Skill: ${skill.name}\n\n${body.trim()}\n\n---\n\n`;
}

// ---------------------------------------------------------------------------
// CLI command: `gzal skill <sub> [args]`
// ---------------------------------------------------------------------------

export async function cmdSkill(
  positional: string[],
  flags: Map<string, string | boolean>,
  config: GzalConfig,
  cwd: string,
): Promise<void> {
  const isColor = process.stdout.isTTY && process.env['NO_COLOR'] === undefined;
  const bold = (s: string) => (isColor ? `\x1b[1m${s}\x1b[0m` : s);
  const dim = (s: string) => (isColor ? `\x1b[2m${s}\x1b[0m` : s);
  const green = (s: string) => (isColor ? `\x1b[32m${s}\x1b[0m` : s);
  const yellow = (s: string) => (isColor ? `\x1b[33m${s}\x1b[0m` : s);
  const cyan = (s: string) => (isColor ? `\x1b[36m${s}\x1b[0m` : s);
  const red = (s: string) => (isColor ? `\x1b[31m${s}\x1b[0m` : s);

  const sub = positional[0] ?? 'list';
  const jsonMode = flags.has('json');

  const printHelp = () => {
    process.stdout.write(`${bold('gzal skill')} — SKILL.md-based skill system

${bold('Usage:')}
  gzal skill list                  List all discovered skills
  gzal skill show <name>           Print SKILL.md content
  gzal skill new <name>            Scaffold ~/.gzal/skills/<name>/SKILL.md
  gzal skill run <name> [args...]  Run a skill as a one-shot task
  gzal skill install               Install all skills from 'gzal import claude-code'
  gzal skill match <input>         Test trigger matching against input text

${bold('Flags:')}
  --json                           Output JSON (list, match)
  --project                        Scope to project dir (.gzal/skills/) instead of global
  --overwrite                      Overwrite existing skill on install/new
  --description <text>             Description for 'gzal skill new'

${bold('Skill locations:')}
  Global:   ~/.gzal/skills/<name>/SKILL.md  or  ~/.gzal/skills/<name>.md
  Project:  <cwd>/.gzal/skills/<name>/SKILL.md  or  <cwd>/.gzal/skills/<name>.md

${bold('Examples:')}
  gzal skill list
  gzal skill new deploy-check --description "Run all checks before deploying"
  gzal skill show deploy-check
  gzal skill run deploy-check
  gzal skill match "ship it to production"
  gzal skill install
`);
  };

  switch (sub) {
    // -----------------------------------------------------------------------
    case 'list': {
      const registry = SkillRegistry.load(cwd);

      if (jsonMode) {
        const out = registry.all.map((s) => ({
          name: s.name,
          description: s.description,
          triggers: s.triggers,
          scope: s.scope,
          sourcePath: s.sourcePath,
          model: s.model,
          tier: s.tier,
        }));
        process.stdout.write(JSON.stringify(out, null, 2) + '\n');
        return;
      }

      if (registry.size === 0) {
        process.stdout.write(yellow('No skills found.\n'));
        process.stdout.write(`Add skills to ${dim('~/.gzal/skills/')} or ${dim('<cwd>/.gzal/skills/')}\n`);
        process.stdout.write(`Or run: ${cyan('gzal skill new <name>')}\n`);
        return;
      }

      process.stdout.write(`${bold('gzal skills')} — ${registry.size} discovered\n\n`);
      for (const s of registry.all) {
        const scopeTag = s.scope === 'project' ? cyan('[project]') : dim('[global]');
        const modelTag = s.model ? dim(` model:${s.model}`) : '';
        const tierTag = s.tier ? dim(` tier:${s.tier}`) : '';
        process.stdout.write(
          `  ${green('◆')} ${bold(s.name)} ${scopeTag}${modelTag}${tierTag}\n`,
        );
        if (s.description) {
          process.stdout.write(`    ${dim(s.description)}\n`);
        }
        if (s.triggers.length > 0) {
          process.stdout.write(`    ${dim('triggers:')} ${s.triggers.join(', ')}\n`);
        }
      }
      break;
    }

    // -----------------------------------------------------------------------
    case 'show': {
      const name = positional[1];
      if (!name) {
        process.stderr.write(red('Error: gzal skill show <name>\n'));
        process.exit(1);
      }

      const registry = SkillRegistry.load(cwd);
      const skill = registry.get(name);
      if (!skill) {
        process.stderr.write(red(`Skill not found: ${name}\n`));
        process.stderr.write(`Run ${cyan('gzal skill list')} to see available skills.\n`);
        process.exit(1);
      }

      if (jsonMode) {
        process.stdout.write(JSON.stringify(skill, null, 2) + '\n');
        return;
      }

      process.stdout.write(`${bold('Skill:')} ${skill.name} ${dim(`(${skill.scope})`)} — ${skill.sourcePath}\n\n`);
      process.stdout.write(skill.content + '\n');
      break;
    }

    // -----------------------------------------------------------------------
    case 'new': {
      const rawName = positional[1];
      if (!rawName) {
        process.stderr.write(red('Error: gzal skill new <name>\n'));
        process.exit(1);
      }

      const description = (flags.get('description') as string | undefined) ?? `${rawName} skill`;
      const useProject = flags.has('project');
      const overwrite = flags.has('overwrite');

      const slug = rawName.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
      const base = useProject
        ? join(cwd, '.gzal', 'skills')
        : join(homedir(), '.gzal', 'skills');
      const dir = join(base, slug);
      const dest = join(dir, 'SKILL.md');

      if (existsSync(dest) && !overwrite) {
        process.stderr.write(yellow(`Skill already exists: ${dest}\n`));
        process.stderr.write(`Use ${cyan('--overwrite')} to replace it.\n`);
        process.exit(1);
      }

      const path = scaffoldSkill(rawName, description, !useProject, cwd);
      if (path === null && !overwrite) {
        // scaffoldSkill returned null = exists, but we checked above — shouldn't reach
        process.stderr.write(yellow(`Skill already exists.\n`));
        process.exit(1);
      }

      // Handle overwrite case separately since scaffoldSkill bails on exists
      if (existsSync(dest) && overwrite) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(dest, SKILL_TEMPLATE(slug, description), 'utf-8');
      }

      const finalPath = dest;
      process.stdout.write(`${green('✓')} Skill scaffolded: ${bold(slug)}\n`);
      process.stdout.write(`  ${dim(finalPath)}\n\n`);
      process.stdout.write(`${dim('Edit the SKILL.md, then run:')}\n`);
      process.stdout.write(`  ${cyan(`gzal skill show ${slug}`)}\n`);
      process.stdout.write(`  ${cyan(`gzal skill run ${slug}`)}\n`);
      break;
    }

    // -----------------------------------------------------------------------
    case 'run': {
      const name = positional[1];
      if (!name) {
        process.stderr.write(red('Error: gzal skill run <name> [args...]\n'));
        process.exit(1);
      }

      const registry = SkillRegistry.load(cwd);
      const skill = registry.get(name);
      if (!skill) {
        process.stderr.write(red(`Skill not found: ${name}\n`));
        process.stderr.write(`Run ${cyan('gzal skill list')} to see available skills.\n`);
        process.exit(1);
      }

      // Build args map from remaining positional args (key=value format)
      const argsMap: Record<string, string> = {};
      for (const arg of positional.slice(2)) {
        const eq = arg.indexOf('=');
        if (eq > 0) {
          argsMap[arg.slice(0, eq)] = arg.slice(eq + 1);
        }
      }

      // Merge skill model/tier into config
      const skillConfig: GzalConfig = {
        ...config,
        ...(skill.model ? { model: skill.model } : {}),
        ...(skill.tier ? { taskTier: skill.tier } : {}),
      };

      // Build task prompt: skill prefix + any extra user args
      const skillPrefix = buildSkillPrefix(skill, argsMap);
      const task = `${skillPrefix}Execute the skill: ${skill.name}${positional.slice(2).length > 0 ? ` with args: ${positional.slice(2).join(' ')}` : ''}`;

      process.stdout.write(`${dim('gzal skill run')} ${bold(skill.name)}\n`);
      if (skill.description) process.stdout.write(`${dim(skill.description)}\n`);
      process.stdout.write('\n');

      const { Orchestrator } = await import('../orchestrator.js');
      const { createRouter } = await import('../providers/index.js');

      const router = createRouter({ tiers: skillConfig.router.tiers });
      let provider;
      try {
        const decision = await router.select(skillConfig.taskTier ?? 'implement');
        provider = decision.provider;
      } catch {
        provider = undefined;
      }

      const orchestrator = new Orchestrator({
        config: skillConfig,
        cwd,
        task,
        provider,
        onIteration: (state) => {
          const elapsed = (state.elapsedMs / 1000).toFixed(1);
          process.stdout.write(
            `${dim(`[${state.iteration}/${state.maxIterations} ${elapsed}s]`)} ${state.lastAssistantText.slice(0, 80).replace(/\n/g, ' ')}\n`,
          );
        },
      });

      const output = await orchestrator.run();

      const statusColor = output.status === 'complete' ? green : output.status === 'error' ? red : yellow;
      process.stdout.write(`\n${dim('status:')} ${statusColor(output.status)}\n`);
      process.stdout.write(`${dim('iterations:')} ${output.iterations}\n`);
      process.stdout.write(`\n${output.summary.slice(0, 400)}\n`);

      process.exit(output.status === 'complete' ? 0 : 1);
      break;
    }

    // -----------------------------------------------------------------------
    case 'install': {
      // Import CC skills and install them as gzal skills
      process.stdout.write(`${dim('Importing Claude Code skills...')}\n`);

      const { importClaudeCode } = await import('../import/index.js');
      const result = importClaudeCode(cwd);

      if (result.skills.length === 0) {
        process.stdout.write(yellow('No skills found in Claude Code config.\n'));
        process.stdout.write(`Looked in: ${dim(`${homedir()}/.claude/skills/`)}\n`);
        return;
      }

      process.stdout.write(`Found ${result.skills.length} skills in Claude Code config.\n`);

      const overwrite = flags.has('overwrite');
      const { written, skipped } = installImportedSkills(result.skills, {
        overwrite,
        verbose: config.verbose,
      });

      if (jsonMode) {
        process.stdout.write(JSON.stringify({ written, skipped }, null, 2) + '\n');
        return;
      }

      if (written.length > 0) {
        process.stdout.write(`\n${bold('Installed:')}\n`);
        for (const n of written) {
          process.stdout.write(`  ${green('✓')} ${n}\n`);
        }
      }

      if (skipped.length > 0) {
        process.stdout.write(`\n${bold('Skipped')} ${dim('(already exist, use --overwrite to replace):')}\n`);
        for (const n of skipped) {
          process.stdout.write(`  ${dim('·')} ${n}\n`);
        }
      }

      process.stdout.write(`\n${dim('Run')} ${cyan('gzal skill list')} ${dim('to see all skills.')}\n`);
      break;
    }

    // -----------------------------------------------------------------------
    case 'match': {
      const input = positional.slice(1).join(' ');
      if (!input) {
        process.stderr.write(red('Error: gzal skill match <input text>\n'));
        process.exit(1);
      }

      const registry = SkillRegistry.load(cwd);
      const matches = registry.match(input);

      if (jsonMode) {
        process.stdout.write(
          JSON.stringify(
            matches.map((m) => ({
              name: m.skill.name,
              score: m.score,
              matchedTrigger: m.matchedTrigger,
            })),
            null,
            2,
          ) + '\n',
        );
        return;
      }

      process.stdout.write(`${bold('Skill matches')} for: "${input}"\n\n`);

      if (matches.length === 0) {
        process.stdout.write(yellow('No skills matched.\n'));
        return;
      }

      for (const m of matches) {
        const scoreStr = (m.score * 100).toFixed(0) + '%';
        const scoreColor = m.score >= 1.0 ? green : m.score >= 0.7 ? cyan : yellow;
        process.stdout.write(
          `  ${scoreColor(scoreStr)} ${bold(m.skill.name)} ${dim(`trigger:"${m.matchedTrigger}"`)}\n`,
        );
        if (m.skill.description) {
          process.stdout.write(`        ${dim(m.skill.description)}\n`);
        }
      }
      break;
    }

    // -----------------------------------------------------------------------
    case 'help':
    case '--help':
    case '-h': {
      printHelp();
      break;
    }

    default: {
      process.stderr.write(red(`Unknown skill subcommand: ${sub}\n`));
      printHelp();
      process.exit(1);
    }
  }
}

// ---------------------------------------------------------------------------
// Re-export for convenience
// ---------------------------------------------------------------------------

export type { TaskTier };
