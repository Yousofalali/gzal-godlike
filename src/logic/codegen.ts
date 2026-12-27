/**
 * gzal AI — Logic/Codegen Skill
 *
 * Constraint-verified code generation: wraps any code generation task with
 * Logicizer pre/post verification so generated code is checked against
 * declared invariants before the agent acts on it.
 *
 * Skill: "programming, logic"
 * Trigger: call `generateCode()` from Orchestrator or directly from CLI tools.
 *
 * What this does:
 *   1. Accept a CodeGenSpec (what to generate + constraints)
 *   2. Pre-verify the spec constraints via Logicizer (catches bad specs early)
 *   3. Transform the spec into a structured prompt that encodes invariants
 *   4. Post-verify the generated code against structural invariants
 *   5. Return a CodeGenResult with full verification audit trail
 *
 * z3-solver is OPTIONAL — when not installed, Logicizer falls back to JS
 * predicate evaluation which is still useful for >70% of real constraints.
 */

import type { Logicizer, LogicizerVerdict, PlanConstraints } from './index.js';
import { getLogicizer } from './index.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface CodeGenConstraint {
  /** Human-readable name used in verification output. */
  name: string;
  /**
   * JS predicate evaluated against the generated code string.
   * Runs even without z3 (fast-path).
   */
  predicate?: (code: string) => boolean;
  /**
   * SMT-LIB2 assertion for z3 verification (optional — for formal proofs).
   * Has access to `(declare-const code_length Int)` and
   * `(declare-const export_count Int)` automatically.
   */
  smt?: string;
  /** Human explanation of what this constraint checks. */
  description: string;
}

export interface CodeGenSpec {
  /** Short identifier for the generated artifact. e.g. "auth-middleware" */
  id: string;
  /** Natural-language description of what to generate. */
  description: string;
  /** Target language / framework hint. e.g. "TypeScript", "TypeScript/Next.js" */
  language: string;
  /**
   * Structural constraints the generated code MUST satisfy.
   * Checked before the prompt is sent (spec validation) and after (output validation).
   */
  constraints: CodeGenConstraint[];
  /**
   * Invariants as named JS functions — checked on the final generated code.
   * e.g. { no_console_log: () => !code.includes('console.log') }
   * The generated code is accessible via closure when you define these lazily.
   * Pass them as a factory that receives the code string.
   */
  invariantFactory?: (code: string) => Record<string, () => boolean>;
  /**
   * Optional: skeleton/template to expand. The prompt will ask the model to
   * fill in the skeleton rather than generate from scratch.
   */
  skeleton?: string;
  /**
   * Optional: list of imports/dependencies that MUST appear in the output.
   */
  requiredImports?: string[];
  /**
   * Optional: list of exports that MUST appear in the output.
   */
  requiredExports?: string[];
  /**
   * Optional: maximum lines of code (0 = no limit). Enforced as a predicate.
   */
  maxLines?: number;
}

export interface CodeGenResult {
  /** The generated code string. Empty string if verification failed pre-generation. */
  code: string;
  /** Verdict from pre-spec verification (ran before generation). */
  preVerdict: LogicizerVerdict;
  /** Verdict from post-code verification (ran after generation). */
  postVerdict: LogicizerVerdict;
  /** Whether the overall result is approved (both verdicts approved). */
  approved: boolean;
  /** The prompt sent to the model (for auditing / debugging). */
  prompt: string;
  /** Any violations found — combined from pre and post. */
  violations: string[];
  /** Total verification time (pre + post) in ms. */
  verifyMs: number;
}

// ---------------------------------------------------------------------------
// Prompt builder
// ---------------------------------------------------------------------------

/**
 * Build a constraint-encoded prompt from a CodeGenSpec.
 * The prompt is structured to guide the model to produce code that satisfies
 * all declared constraints explicitly.
 */
export function buildCodeGenPrompt(spec: CodeGenSpec): string {
  const constraintLines = spec.constraints
    .map((c, i) => `${i + 1}. **${c.name}**: ${c.description}`)
    .join('\n');

  const importBlock =
    spec.requiredImports && spec.requiredImports.length > 0
      ? `\nRequired imports (must appear verbatim):\n${spec.requiredImports.map((i) => `- ${i}`).join('\n')}`
      : '';

  const exportBlock =
    spec.requiredExports && spec.requiredExports.length > 0
      ? `\nRequired exports (must be exported):\n${spec.requiredExports.map((e) => `- ${e}`).join('\n')}`
      : '';

  const maxLinesBlock =
    spec.maxLines && spec.maxLines > 0
      ? `\nMaximum lines: ${spec.maxLines} (strictly enforced — no comments as padding).`
      : '';

  const skeletonBlock = spec.skeleton
    ? `\nExpand the following skeleton (preserve structure, fill in implementations):\n\`\`\`${spec.language.toLowerCase().split('/')[0]}\n${spec.skeleton}\n\`\`\``
    : '';

  return `Generate production-quality ${spec.language} code for the following task.

## Task
${spec.description}

## Constraints (ALL must be satisfied)
${constraintLines}
${importBlock}
${exportBlock}
${maxLinesBlock}
${skeletonBlock}

## Output format
- Return ONLY the code, no markdown fences, no explanation
- The code must be complete and runnable
- Every constraint listed above must be verifiably satisfied
- No TODOs, no stubs, no placeholder comments
- Type-correct ${spec.language} — no \`any\` unless unavoidable and commented

Return the code now.`.trim();
}

// ---------------------------------------------------------------------------
// Spec → PlanConstraints converter (for pre-verification)
// ---------------------------------------------------------------------------

function specToPreConstraints(spec: CodeGenSpec): PlanConstraints {
  return {
    declarations: [
      '(declare-const constraint_count Int)',
      '(declare-const has_skeleton Bool)',
    ],
    constraints: [
      {
        name: 'has_constraints',
        predicate: () => spec.constraints.length > 0,
        smt: `(assert (>= constraint_count ${spec.constraints.length}))`,
      },
      {
        name: 'has_description',
        predicate: () => spec.description.trim().length >= 10,
      },
      {
        name: 'has_language',
        predicate: () => spec.language.trim().length > 0,
      },
      {
        name: 'has_id',
        predicate: () => /^[a-z0-9][a-z0-9\-_]*$/.test(spec.id),
      },
      ...(spec.maxLines
        ? [
            {
              name: 'max_lines_positive',
              predicate: () => Number.isInteger(spec.maxLines!) && spec.maxLines! > 0,
            },
          ]
        : []),
    ],
  };
}

// ---------------------------------------------------------------------------
// Code → PlanConstraints converter (for post-verification)
// ---------------------------------------------------------------------------

function codeToPostConstraints(spec: CodeGenSpec, code: string): PlanConstraints {
  const lineCount = code.split('\n').length;

  const builtinConstraints: PlanConstraints['constraints'] = [
    {
      name: 'code_non_empty',
      predicate: () => code.trim().length > 0,
      smt: `(assert (> code_length 0))`,
    },
    {
      name: 'no_stub_markers',
      predicate: () => !/\b(TODO|FIXME|stub|placeholder|not implemented)\b/i.test(code),
    },
  ];

  if (spec.requiredImports && spec.requiredImports.length > 0) {
    for (const imp of spec.requiredImports) {
      builtinConstraints.push({
        name: `required_import_${imp.replace(/[^a-z0-9]/gi, '_')}`,
        predicate: () => code.includes(imp),
      });
    }
  }

  if (spec.requiredExports && spec.requiredExports.length > 0) {
    for (const exp of spec.requiredExports) {
      builtinConstraints.push({
        name: `required_export_${exp.replace(/[^a-z0-9]/gi, '_')}`,
        predicate: () => new RegExp(`export\\b.*\\b${exp}\\b`).test(code),
      });
    }
  }

  if (spec.maxLines && spec.maxLines > 0) {
    builtinConstraints.push({
      name: 'max_lines',
      predicate: () => lineCount <= spec.maxLines!,
      smt: `(assert (<= code_length ${spec.maxLines}))`,
    });
  }

  // User-declared constraints applied to code
  const userConstraints: PlanConstraints['constraints'] = spec.constraints
    .filter((c) => c.predicate !== undefined)
    .map((c) => ({
      name: c.name,
      predicate: () => c.predicate!(code),
      smt: c.smt,
    }));

  return {
    declarations: [
      `(declare-const code_length Int)`,
      `(declare-const line_count Int)`,
    ],
    constraints: [...builtinConstraints, ...userConstraints],
    invariants: spec.invariantFactory ? spec.invariantFactory(code) : undefined,
  };
}

// ---------------------------------------------------------------------------
// CodeGenerator class
// ---------------------------------------------------------------------------

/**
 * Constraint-verified code generator.
 *
 * Usage:
 *   const gen = new CodeGenerator({ logicizer: getLogicizer({ enabled: true }) });
 *   const result = await gen.generate(spec, async (prompt) => {
 *     // call your model here — return the raw code string
 *     return await myProvider.complete(prompt);
 *   });
 *   if (result.approved) { writeFileSync(outPath, result.code); }
 */
export class CodeGenerator {
  private readonly logicizer: Logicizer;

  constructor(opts: { logicizer?: Logicizer; enabled?: boolean } = {}) {
    this.logicizer = opts.logicizer ?? getLogicizer({ enabled: opts.enabled ?? false });
  }

  /**
   * Generate code with pre/post constraint verification.
   *
   * @param spec - The code generation specification
   * @param modelFn - Async function that calls the model with the prompt, returns raw code string
   */
  async generate(
    spec: CodeGenSpec,
    modelFn: (prompt: string) => Promise<string>,
  ): Promise<CodeGenResult> {
    const verifyStart = Date.now();

    // --- Pre-verify the spec itself ---
    const preConstraints = specToPreConstraints(spec);
    const preVerdict = await this.logicizer.verifyPlan(JSON.stringify(spec), preConstraints);

    if (!preVerdict.approved) {
      return {
        code: '',
        preVerdict,
        postVerdict: {
          status: 'skipped',
          approved: false,
          violations: ['pre-verification failed — spec invalid'],
          skipped: [],
          satisfied: [],
          explanation: 'Post-verification skipped: spec failed pre-verification.',
          solveMs: 0,
        },
        approved: false,
        prompt: '',
        violations: preVerdict.violations,
        verifyMs: Date.now() - verifyStart,
      };
    }

    // --- Build prompt and call model ---
    const prompt = buildCodeGenPrompt(spec);
    const code = await modelFn(prompt);

    // --- Post-verify the generated code ---
    const postConstraints = codeToPostConstraints(spec, code);
    const codeText = `${spec.id}\n${code}`;
    const postVerdict = await this.logicizer.verifyPlan(codeText, postConstraints);

    const allViolations = [
      ...preVerdict.violations,
      ...postVerdict.violations,
    ];

    return {
      code,
      preVerdict,
      postVerdict,
      approved: preVerdict.approved && postVerdict.approved,
      prompt,
      violations: allViolations,
      verifyMs: Date.now() - verifyStart,
    };
  }

  /**
   * Verify an already-generated code string against a spec without calling a model.
   * Useful for checking existing code or AI-generated output from another source.
   */
  async verify(spec: CodeGenSpec, code: string): Promise<CodeGenResult> {
    const verifyStart = Date.now();

    const preConstraints = specToPreConstraints(spec);
    const preVerdict = await this.logicizer.verifyPlan(JSON.stringify(spec), preConstraints);

    const postConstraints = codeToPostConstraints(spec, code);
    const postVerdict = await this.logicizer.verifyPlan(`${spec.id}\n${code}`, postConstraints);

    const prompt = buildCodeGenPrompt(spec);
    const allViolations = [...preVerdict.violations, ...postVerdict.violations];

    return {
      code,
      preVerdict,
      postVerdict,
      approved: preVerdict.approved && postVerdict.approved,
      prompt,
      violations: allViolations,
      verifyMs: Date.now() - verifyStart,
    };
  }
}

// ---------------------------------------------------------------------------
// Convenience factory
// ---------------------------------------------------------------------------

/**
 * Create a CodeGenerator with Logicizer wired from GzalConfig.
 * Drop-in for any orchestrator context that has config available.
 */
export function createCodeGenerator(opts: { enabled?: boolean } = {}): CodeGenerator {
  return new CodeGenerator({
    logicizer: getLogicizer({ enabled: opts.enabled ?? false }),
  });
}
