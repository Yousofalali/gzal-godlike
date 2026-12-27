/**
 * gzal — Autonomous Skill-Trigger Detector
 *
 * Given a user message and a set of skill trigger definitions, decide which
 * skills should auto-activate. Scoring blends three cheap, dependency-free
 * signals:
 *
 *   1. Exact phrase substring match   → HIGH score   (strongest intent signal)
 *   2. Keyword hit (word/substring)   → MEDIUM score
 *   3. Token-overlap fuzzy match      → LOW score    (Dice coefficient on tokens)
 *
 * Everything is case-insensitive and normalised before comparison. There are
 * NO external dependencies and NO I/O — this is pure scoring over plain data.
 *
 * It complements src/skills/index.ts: the SkillRegistry there parses SKILL.md
 * frontmatter into SkillRecord[] (each with a `triggers: string[]`). Feed those
 * records straight into `detectTriggers(message, registry.all)` to get a ranked
 * list of skills to auto-prepend to the system prompt.
 *
 * Example wiring (in the orchestrator / cli.ts):
 *   import { detectTriggers } from './skills/triggers.js';
 *   const hits = detectTriggers(userInput, getSkillRegistry(cwd).all);
 *   const top = hits[0];
 *   if (top && top.score >= 0.5) activateSkill(top.skill);
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A skill's trigger definition.
 *   skill    — the skill slug to activate when this matches
 *   phrases  — natural-language phrases; a substring hit is the strongest signal
 *   keywords — optional single words / short tokens; a hit is a medium signal
 */
export interface SkillTrigger {
  skill: string;
  phrases: string[];
  keywords?: string[];
}

/** A scored skill candidate. Higher score = stronger auto-activation signal. */
export interface SkillScore {
  skill: string;
  /** Aggregate score, clamped to [0, 1]. */
  score: number;
  /** Why it matched — useful for logging / debugging. */
  reasons: TriggerReason[];
}

/** A single contributing match signal. */
export interface TriggerReason {
  kind: 'phrase' | 'keyword' | 'fuzzy';
  /** The phrase / keyword that produced the hit. */
  value: string;
  /** Points this signal contributed before clamping. */
  weight: number;
}

/** Options controlling detection thresholds & output size. */
export interface MatchOptions {
  /** Minimum aggregate score to include a skill. Default: 0.01 (any hit). */
  minScore?: number;
  /** Cap the number of returned skills. Default: unlimited. */
  limit?: number;
  /**
   * Minimum Dice coefficient for a phrase's token overlap to count as a fuzzy
   * hit (only used when there is no exact substring match). Default: 0.6.
   */
  fuzzyThreshold?: number;
}

/** Minimal shape a skill record needs to be convertible into a SkillTrigger. */
export interface TriggerableSkill {
  name: string;
  /** Lowercased trigger phrases (as produced by SkillRegistry). */
  triggers: string[];
  /** Optional extra keywords. */
  keywords?: string[];
}

// ---------------------------------------------------------------------------
// Scoring weights
// ---------------------------------------------------------------------------

const PHRASE_WEIGHT = 1.0; // exact phrase substring — high
const KEYWORD_WEIGHT = 0.5; // keyword hit — medium
const FUZZY_WEIGHT = 0.35; // token-overlap fuzzy — low

// ---------------------------------------------------------------------------
// Normalisation helpers (pure)
// ---------------------------------------------------------------------------

/** Lowercase, strip punctuation to spaces, collapse whitespace. */
function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Tokenise normalised text into a de-duplicated set of word tokens. */
function tokenSet(text: string): Set<string> {
  const set = new Set<string>();
  for (const tok of normalise(text).split(' ')) {
    if (tok) set.add(tok);
  }
  return set;
}

/**
 * Sørensen–Dice coefficient over two token sets: 2|A∩B| / (|A|+|B|).
 * Returns 0 when either set is empty. Range [0, 1].
 */
function diceCoefficient(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection += 1;
  }
  return (2 * intersection) / (a.size + b.size);
}

// ---------------------------------------------------------------------------
// Core matcher
// ---------------------------------------------------------------------------

/**
 * Score a user message against an array of SkillTrigger definitions.
 * Returns one SkillScore per matching skill, sorted by score descending
 * (ties broken by skill name for deterministic output).
 *
 * Scoring per trigger:
 *   - For each phrase: exact substring hit → +PHRASE_WEIGHT; otherwise, if the
 *     phrase's tokens overlap the message tokens above `fuzzyThreshold`, a
 *     proportional fuzzy contribution (Dice × FUZZY_WEIGHT) is added.
 *   - For each keyword: a word/substring hit → +KEYWORD_WEIGHT.
 * Per-skill contributions are summed then clamped to [0, 1].
 */
export function matchSkills(
  userMessage: string,
  triggers: SkillTrigger[],
  options: MatchOptions = {},
): SkillScore[] {
  const minScore = options.minScore ?? 0.01;
  const fuzzyThreshold = options.fuzzyThreshold ?? 0.6;

  const normMessage = normalise(userMessage);
  const messageTokens = tokenSet(userMessage);

  // Aggregate by skill in case the same skill appears in multiple triggers.
  const bySkill = new Map<string, SkillScore>();

  for (const trigger of triggers) {
    if (!trigger || !trigger.skill) continue;

    const reasons: TriggerReason[] = [];
    let raw = 0;

    // --- phrases ---
    for (const phraseRaw of trigger.phrases ?? []) {
      const phrase = normalise(phraseRaw);
      if (!phrase) continue;

      if (normMessage.includes(phrase)) {
        raw += PHRASE_WEIGHT;
        reasons.push({ kind: 'phrase', value: phraseRaw, weight: PHRASE_WEIGHT });
        continue;
      }

      // Fuzzy fallback only when there was no exact substring hit.
      const overlap = diceCoefficient(tokenSet(phraseRaw), messageTokens);
      if (overlap >= fuzzyThreshold) {
        const weight = overlap * FUZZY_WEIGHT;
        raw += weight;
        reasons.push({ kind: 'fuzzy', value: phraseRaw, weight });
      }
    }

    // --- keywords ---
    for (const kwRaw of trigger.keywords ?? []) {
      const kw = normalise(kwRaw);
      if (!kw) continue;
      // Match either as a full token or as a normalised substring of the message.
      const hit = messageTokens.has(kw) || normMessage.includes(kw);
      if (hit) {
        raw += KEYWORD_WEIGHT;
        reasons.push({ kind: 'keyword', value: kwRaw, weight: KEYWORD_WEIGHT });
      }
    }

    if (raw <= 0 || reasons.length === 0) continue;

    const existing = bySkill.get(trigger.skill);
    if (existing) {
      existing.score = clamp01(existing.score + raw);
      existing.reasons.push(...reasons);
    } else {
      bySkill.set(trigger.skill, {
        skill: trigger.skill,
        score: clamp01(raw),
        reasons,
      });
    }
  }

  let results = [...bySkill.values()].filter((r) => r.score >= minScore);

  results.sort((a, b) => b.score - a.score || a.skill.localeCompare(b.skill));

  if (typeof options.limit === 'number' && options.limit >= 0) {
    results = results.slice(0, options.limit);
  }
  return results;
}

/**
 * Convenience: detect which skills a message should auto-activate, given skill
 * records (e.g. `SkillRegistry.all`). Records are adapted into SkillTrigger[]
 * by treating each record's `triggers` as phrases (and optional `keywords`).
 *
 * Returns the same ranked, scored list as matchSkills — but flattened to the
 * common `{ skill, score }[]` shape the orchestrator expects.
 */
export function detectTriggers(
  userMessage: string,
  skills: TriggerableSkill[],
  options: MatchOptions = {},
): { skill: string; score: number }[] {
  const triggers: SkillTrigger[] = skills.map((s) => ({
    skill: s.name,
    phrases: s.triggers ?? [],
    ...(s.keywords ? { keywords: s.keywords } : {}),
  }));
  return matchSkills(userMessage, triggers, options).map((r) => ({
    skill: r.skill,
    score: r.score,
  }));
}

/** Best single skill for a message, or null when nothing scores above minScore. */
export function bestSkill(
  userMessage: string,
  triggers: SkillTrigger[],
  options: MatchOptions = {},
): SkillScore | null {
  return matchSkills(userMessage, triggers, { ...options, limit: 1 })[0] ?? null;
}

// ---------------------------------------------------------------------------
// internal
// ---------------------------------------------------------------------------

function clamp01(n: number): number {
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}
