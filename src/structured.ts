/**
 * gzal — typed structured loop output (P0 Slice C).
 *
 * The JSON schema in `src/schemas/loop-output.schema.json` is the contract the
 * model is asked to satisfy (also passed to `claude -p --json-schema` when the
 * subprocess fallback is used). This module extracts the JSON from a model
 * response, validates it, enforces the completion-token rule, and converts it
 * into the internal `LoopOutput` type.
 *
 * Zero network, zero model calls — pure parsing + validation.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { LoopOutput, TokenUsage } from './types.js';

// ---------------------------------------------------------------------------
// Schema (mirrors src/schemas/loop-output.schema.json)
// ---------------------------------------------------------------------------

export const STRUCTURED_STATUSES = ['complete', 'running', 'error'] as const;
export type StructuredStatus = (typeof STRUCTURED_STATUSES)[number];

export const StructuredLoopOutputSchema = z
  .object({
    status: z.enum(STRUCTURED_STATUSES),
    summary: z.string().trim().min(1).max(4000),
    filesModified: z.array(z.string().min(1)).max(500).optional(),
    completionToken: z.string().min(1).optional(),
  })
  .strict();

export type StructuredLoopOutput = z.infer<typeof StructuredLoopOutputSchema>;

const SCHEMA_FILE = 'loop-output.schema.json';
const SCHEMA_RELATIVE_CANDIDATES = [
  join('schemas', SCHEMA_FILE),
  join('src', 'schemas', SCHEMA_FILE),
  join('dist', 'schemas', SCHEMA_FILE),
];

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// JSON extraction
// ---------------------------------------------------------------------------

export type JsonCandidateSource = 'fenced' | 'raw' | 'embedded';

export interface JsonCandidate {
  value: unknown;
  raw: string;
  source: JsonCandidateSource;
}

const MAX_SCAN_CHARS = 200_000;

/**
 * Extract every JSON value that can be parsed out of an assistant message.
 *
 * Order: fenced code blocks, the whole trimmed message, then balanced `{...}`
 * spans (so prose before/after the JSON and nested braces inside strings are
 * handled without a regex-only approach).
 */
export function extractJsonCandidates(text: string): JsonCandidate[] {
  const candidates: JsonCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: string, source: JsonCandidateSource): void => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    try {
      const value: unknown = JSON.parse(trimmed);
      seen.add(trimmed);
      candidates.push({ value, raw: trimmed, source });
    } catch {
      // Not valid JSON — try the next candidate.
    }
  };

  if (typeof text !== 'string' || !text.trim()) return candidates;
  const bounded = text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;

  // 1. Fenced blocks (```json ... ``` or plain ``` ... ```).
  const fence = /```(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(bounded)) !== null) {
    add(match[1] ?? '', 'fenced');
  }

  // 2. Whole message as raw JSON.
  add(bounded, 'raw');

  // 3. Balanced brace scan for JSON embedded in prose.
  let scans = 0;
  for (let i = 0; i < bounded.length && scans < 40; i++) {
    if (bounded[i] !== '{') continue;
    scans++;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < bounded.length; j++) {
      const ch = bounded[j]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          add(bounded.slice(i, j + 1), 'embedded');
          i = j;
          break;
        }
      }
    }
  }

  return candidates;
}

// ---------------------------------------------------------------------------
// Validation + parsing
// ---------------------------------------------------------------------------

export interface ParseStructuredOptions {
  /**
   * When provided, a `complete` status must carry this exact completionToken.
   * (A mismatched token is a schema violation even if the model wrote the
   * right-looking token somewhere else in its prose.)
   */
  expectedCompletionToken?: string;
}

export interface StructuredParseOk {
  ok: true;
  output: StructuredLoopOutput;
  raw: unknown;
  source: JsonCandidateSource;
}

export interface StructuredParseError {
  ok: false;
  error: string;
  candidatesFound: number;
}

export type StructuredParseResult = StructuredParseOk | StructuredParseError;

/**
 * Validate an already-parsed value against the loop-output contract.
 * Enforces the JSON Schema conditional: `complete` requires a completionToken.
 */
export function validateStructuredLoopOutput(
  value: unknown,
  opts: ParseStructuredOptions = {},
): { ok: true; output: StructuredLoopOutput } | { ok: false; error: string } {
  const parsed = StructuredLoopOutputSchema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return { ok: false, error: `loop-output schema validation failed: ${detail}` };
  }

  const output = parsed.data;
  if (output.status === 'complete') {
    if (!output.completionToken) {
      return {
        ok: false,
        error: 'loop-output schema violation: completionToken is required when status is "complete"',
      };
    }
    if (
      opts.expectedCompletionToken !== undefined &&
      output.completionToken !== opts.expectedCompletionToken
    ) {
      return {
        ok: false,
        error: `completionToken mismatch: expected "${opts.expectedCompletionToken}", got "${output.completionToken}"`,
      };
    }
  }

  return { ok: true, output };
}

/**
 * Parse the model's assistant text into a validated structured loop output.
 * Tries every JSON candidate in extraction order and returns the first one
 * that satisfies the contract.
 */
export function parseStructuredLoopOutput(
  text: string,
  opts: ParseStructuredOptions = {},
): StructuredParseResult {
  const candidates = extractJsonCandidates(text);
  if (candidates.length === 0) {
    return {
      ok: false,
      error: 'no JSON object found in assistant output (expected the loop-output contract)',
      candidatesFound: 0,
    };
  }

  let lastError = '';
  for (const candidate of candidates) {
    const validated = validateStructuredLoopOutput(candidate.value, opts);
    if (validated.ok) {
      return {
        ok: true,
        output: validated.output,
        raw: candidate.value,
        source: candidate.source,
      };
    }
    lastError = validated.error;
  }

  return {
    ok: false,
    error: lastError || 'no candidate matched the loop-output schema',
    candidatesFound: candidates.length,
  };
}

// ---------------------------------------------------------------------------
// Convert to internal LoopOutput
// ---------------------------------------------------------------------------

export interface ToLoopOutputMeta {
  iterations: number;
  model: string;
  usage?: TokenUsage;
  /** Files already tracked from tool calls (write_file / edit_file). */
  toolFiles?: string[];
}

/** Deduplicate file paths while preserving order. */
export function dedupeFiles(files: string[]): string[] {
  return [...new Set(files.filter((file) => typeof file === 'string' && file.length > 0))];
}

/** Enrich the model's structured output with run metadata → internal LoopOutput. */
export function toLoopOutput(structured: StructuredLoopOutput, meta: ToLoopOutputMeta): LoopOutput {
  const files = dedupeFiles([...(meta.toolFiles ?? []), ...(structured.filesModified ?? [])]);
  return {
    status: structured.status,
    summary: structured.summary,
    filesModified: files.length > 0 ? files : undefined,
    completionToken: structured.status === 'complete' ? structured.completionToken : undefined,
    iterations: meta.iterations,
    model: meta.model,
    usage: meta.usage,
  };
}

// ---------------------------------------------------------------------------
// Prompt + schema loading
// ---------------------------------------------------------------------------

/**
 * Instructions appended to the system prompt when `structuredOutput` is on.
 * The same object shape is enforced by the JSON schema and the parser.
 */
export function buildStructuredOutputPrompt(completionToken: string): string {
  return `## Structured output contract (REQUIRED)
When you are not calling tools, your assistant message MUST be exactly one JSON object
(a single \`\`\`json fenced block is also accepted) matching \`loop-output.schema.json\`:

{
  "status": "complete" | "running" | "error",
  "summary": "<concrete, non-empty summary>",
  "filesModified": ["<path>", "..."],
  "completionToken": "${completionToken}"
}

Rules:
- "complete" is a claim of verified completion. It REQUIRES "completionToken" equal to "${completionToken}".
- Use "running" while work or tool calls remain. Do not emit "complete" prematurely.
- Use "error" when blocked or failed; explain what blocks completion in "summary".
- Do not put extra keys in the JSON object. Do not wrap it in prose.
- gzal validates the object with a parser: malformed or incomplete JSON is rejected and the loop continues.`;
}

/** Resolve the on-disk location of loop-output.schema.json. */
export function resolveLoopOutputSchemaPath(packageRoot?: string): string {
  const candidates: string[] = [];
  if (packageRoot) {
    const root = resolve(packageRoot);
    for (const rel of SCHEMA_RELATIVE_CANDIDATES) {
      candidates.push(join(root, rel));
    }
    candidates.push(join(root, SCHEMA_FILE));
  }
  // Module-relative: src/structured.ts → src/schemas/…; dist/cli.js → dist/schemas/…
  candidates.push(join(MODULE_DIR, 'schemas', SCHEMA_FILE));
  candidates.push(join(MODULE_DIR, '..', 'src', 'schemas', SCHEMA_FILE));
  candidates.push(join(MODULE_DIR, '..', 'schemas', SCHEMA_FILE));

  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(
      `loop-output.schema.json not found. Looked in: ${candidates.join(', ')}` +
        (packageRoot ? ` (packageRoot=${packageRoot})` : ''),
    );
  }
  return found;
}

/** Load the JSON schema as a plain object (fresh copy each call). */
export function loadLoopOutputSchema(packageRoot?: string): Record<string, unknown> {
  const schemaPath = resolveLoopOutputSchemaPath(packageRoot);
  const raw = readFileSync(schemaPath, 'utf-8');
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid loop-output schema at ${schemaPath}: expected a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

/** Compact JSON string of the schema, ready for `claude --json-schema`. */
export function getLoopOutputSchemaJson(packageRoot?: string): string {
  return JSON.stringify(loadLoopOutputSchema(packageRoot));
}
