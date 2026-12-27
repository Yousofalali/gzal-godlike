/**
 * gzal modes — operating mode state machine.
 *
 * Five orthogonal mode axes:
 *
 *   1. ExecutionMode    — how requests are processed
 *      - interactive   : stream directly to TUI (default)
 *      - plan          : emit plan → wait for approval → execute
 *      - ultrathink    : extended thinking budget before responding
 *
 *   2. SignatureMode    — register / persona the agent speaks in
 *      - ghazal-operational : terse, numbers-first, operational (default)
 *      - architect          : structured findings, numbered assertions
 *      - terse              : 1-sentence answers, no preamble
 *
 *   3. PermissionMode   — tool authorization gate
 *      - default      : prompt on first use of each scope
 *      - acceptEdits  : auto-accept write/edit, prompt for shell/network
 *      - auto         : pre-grant all scopes, no prompts
 *      - plan         : read-only (no write/shell/network, plan only)
 *
 *   4. OutputMode       — output format
 *      - text  : streaming prose (default)
 *      - json  : structured JSON
 *
 *   5. EffortLevel      — iteration / token budget scalar
 *      - low    : maxIterations × 0.5
 *      - normal : maxIterations × 1.0 (default)
 *      - high   : maxIterations × 2.0
 *
 * All axes are independent. The full operating mode is the ModeState record.
 */

import type { ProviderConfig } from '../types.js';
import type { GzalConfig } from '../config.js';

// ---------------------------------------------------------------------------
// Mode type definitions
// ---------------------------------------------------------------------------

export type ExecutionMode = 'interactive' | 'plan' | 'ultrathink';
export type SignatureMode = 'ghazal-operational' | 'architect' | 'terse';
export type PermissionMode = 'default' | 'acceptEdits' | 'auto' | 'plan';
export type OutputMode = 'text' | 'json';
export type EffortLevel = 'low' | 'normal' | 'high';

/**
 * Complete operating mode state.
 * This is the single source of truth for runtime behavior decisions.
 */
export interface ModeState {
  execution: ExecutionMode;
  signature: SignatureMode;
  permission: PermissionMode;
  output: OutputMode;
  effort: EffortLevel;
}

/**
 * Result of a plan-mode analysis.
 * Emitted by ModeManager.buildPlan() before the user approves.
 */
export interface PlanStep {
  id: string;
  description: string;
  toolsRequired: string[];
  estimatedTokens?: number;
  /** true = requires write/shell/network scope */
  isDestructive: boolean;
}

export interface Plan {
  task: string;
  steps: PlanStep[];
  totalEstimatedTokens: number;
  requiresDestructive: boolean;
}

/**
 * Ultrathink configuration injected into provider calls.
 */
export interface UltrathinkConfig {
  /** Extended thinking budget in tokens. */
  thinkingBudgetTokens: number;
  /** Minimum tokens to reserve for visible output after thinking. */
  minOutputTokens: number;
  /** Whether to stream thinking deltas to the TUI. */
  streamThinking: boolean;
}

/**
 * A named persona/register that affects system prompt injection and
 * response post-processing.
 */
export interface SignaturePersona {
  name: SignatureMode;
  /** Injected into the system prompt before user content. */
  systemPromptPrefix: string;
  /** Applied as a post-processing rule hint. */
  responseConstraints: string[];
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

export const DEFAULT_MODE_STATE: ModeState = {
  execution: 'interactive',
  signature: 'ghazal-operational',
  permission: 'default',
  output: 'text',
  effort: 'normal',
};

/** Ultrathink defaults — 10K thinking budget, 2K min output. */
export const DEFAULT_ULTRATHINK: UltrathinkConfig = {
  thinkingBudgetTokens: 10_000,
  minOutputTokens: 2_048,
  streamThinking: false,
};

// ---------------------------------------------------------------------------
// Signature personas — real system prompt text
// ---------------------------------------------------------------------------

export const SIGNATURE_PERSONAS: Record<SignatureMode, SignaturePersona> = {
  'ghazal-operational': {
    name: 'ghazal-operational',
    systemPromptPrefix: [
      'Register: OPERATIONAL.',
      'First sentence is the payload — setup was cut before you started writing.',
      'Never open with "I\'ll", "Let me", "I\'m currently", or process narration.',
      'Numbers before adjectives always: "247ms" not "fast", "38 GB" not "plenty".',
      'Closer rule: final sentence names the next required action or hard constraint.',
      'Banned: robust / seamless / Furthermore / In summary / Let me know if you have questions.',
    ].join('\n'),
    responseConstraints: [
      'opening-sentence-max-12-words',
      'closing-sentence-max-10-words',
      'no-process-narration',
      'numbers-before-adjectives',
    ],
  },

  'architect': {
    name: 'architect',
    systemPromptPrefix: [
      'Register: ANALYTICAL.',
      'Present findings as numbered assertions. No hedging. Sources inline.',
      'Structure: assertion → evidence → impact. No Evidence/Caveats/Suggested-next-move template.',
      'Bold for 3 words max. Tables for 3+ comparable items.',
      'Headers only in responses over 400 words.',
    ].join('\n'),
    responseConstraints: [
      'numbered-assertions',
      'no-hedging',
      'sources-inline',
      'tables-for-3-plus-items',
    ],
  },

  'terse': {
    name: 'terse',
    systemPromptPrefix: [
      'Register: TERSE.',
      'Answer in the minimum words that convey the complete fact.',
      'One sentence for simple questions. Three sentences maximum for complex ones.',
      'No preamble, no recap, no "In conclusion".',
      'If code is the answer, code only — no surrounding prose.',
    ].join('\n'),
    responseConstraints: [
      'max-3-sentences',
      'no-preamble',
      'no-recap',
      'code-only-when-appropriate',
    ],
  },
};

// ---------------------------------------------------------------------------
// Effort scalars
// ---------------------------------------------------------------------------

const EFFORT_SCALAR: Record<EffortLevel, number> = {
  low: 0.5,
  normal: 1.0,
  high: 2.0,
};

// ---------------------------------------------------------------------------
// Permission mode → allowed scopes mapping
// ---------------------------------------------------------------------------

/**
 * Scopes to pre-grant without prompting for a given PermissionMode.
 * 'default' = empty (prompt on each new scope).
 * 'auto'    = all scopes pre-granted.
 * 'plan'    = only read (no write/shell/network).
 */
export type PermissionScope = 'read' | 'write' | 'shell' | 'network';

export const PERMISSION_MODE_GRANTS: Record<PermissionMode, PermissionScope[]> = {
  default: [],
  acceptEdits: ['read', 'write'],
  auto: ['read', 'write', 'shell', 'network'],
  plan: ['read'],
};

export const PERMISSION_MODE_READONLY: Record<PermissionMode, boolean> = {
  default: false,
  acceptEdits: false,
  auto: false,
  plan: true,
};

/**
 * Case-insensitive lookup for permission mode values.
 * Handles acceptEdits / acceptedits / ACCEPTEDITS etc.
 */
const PERMISSION_MODE_CANONICAL_MAP: Map<string, PermissionMode> = new Map([
  ['default', 'default'],
  ['acceptedits', 'acceptEdits'],
  ['acceptedits', 'acceptEdits'],
  ['auto', 'auto'],
  ['plan', 'plan'],
]);

// ---------------------------------------------------------------------------
// ModeManager — the runtime state machine
// ---------------------------------------------------------------------------

/**
 * ModeManager holds and mutates the current ModeState.
 *
 * It is intentionally NOT a singleton — one instance per CLI session.
 * The TUI binds to it via the `onChange` callback.
 */
export class ModeManager {
  private state: ModeState;
  private readonly onChange: (state: ModeState) => void;

  constructor(
    initial: Partial<ModeState> = {},
    onChange: (state: ModeState) => void = () => { /* no-op */ },
  ) {
    this.state = { ...DEFAULT_MODE_STATE, ...initial };
    this.onChange = onChange;
  }

  // ---------------------------------------------------------------------------
  // Getters
  // ---------------------------------------------------------------------------

  getState(): ModeState {
    return { ...this.state };
  }

  get execution(): ExecutionMode { return this.state.execution; }
  get signature(): SignatureMode { return this.state.signature; }
  get permission(): PermissionMode { return this.state.permission; }
  get output(): OutputMode { return this.state.output; }
  get effort(): EffortLevel { return this.state.effort; }

  // ---------------------------------------------------------------------------
  // Setters — each calls onChange
  // ---------------------------------------------------------------------------

  setExecution(mode: ExecutionMode): void {
    this.state = { ...this.state, execution: mode };
    this.onChange(this.getState());
  }

  setSignature(mode: SignatureMode): void {
    this.state = { ...this.state, signature: mode };
    this.onChange(this.getState());
  }

  setPermission(mode: PermissionMode): void {
    this.state = { ...this.state, permission: mode };
    this.onChange(this.getState());
  }

  setOutput(mode: OutputMode): void {
    this.state = { ...this.state, output: mode };
    this.onChange(this.getState());
  }

  setEffort(level: EffortLevel): void {
    this.state = { ...this.state, effort: level };
    this.onChange(this.getState());
  }

  /**
   * Apply a mode patch from a CLI flag string, e.g. `--mode plan`.
   * Accepts the unified `--mode` flag that routes to the correct axis:
   *   plan | ultrathink | interactive → execution axis
   *   ghazal-operational | architect | terse → signature axis
   *   default | acceptEdits | auto → permission axis
   */
  applyFlag(modeFlag: string): void {
    const lc = modeFlag.toLowerCase();

    if (isExecutionMode(lc)) {
      this.setExecution(lc);
      // plan permission mode follows plan execution mode automatically
      if (lc === 'plan') this.setPermission('plan');
      return;
    }

    if (isSignatureMode(lc as SignatureMode)) {
      this.setSignature(lc as SignatureMode);
      return;
    }

    // Permission modes are case-insensitive: acceptEdits / acceptedits / ACCEPTEDITS all match
    const permissionCanonical = PERMISSION_MODE_CANONICAL_MAP.get(lc);
    if (permissionCanonical !== undefined) {
      this.setPermission(permissionCanonical);
      return;
    }

    if (lc === 'json') { this.setOutput('json'); return; }
    if (lc === 'text') { this.setOutput('text'); return; }
    if (lc === 'low' || lc === 'normal' || lc === 'high') {
      this.setEffort(lc as EffortLevel);
      return;
    }

    throw new Error(`Unknown mode flag: "${modeFlag}". Valid: plan|ultrathink|interactive|ghazal-operational|architect|terse|default|acceptEdits|auto|json|text|low|normal|high`);
  }

  // ---------------------------------------------------------------------------
  // Derived config — what actually changes in the request
  // ---------------------------------------------------------------------------

  /**
   * Compute effective maxIterations from the base config and current effort.
   */
  effectiveMaxIterations(baseMaxIterations: number): number {
    return Math.max(1, Math.round(baseMaxIterations * EFFORT_SCALAR[this.state.effort]));
  }

  /**
   * Return UltrathinkConfig if execution is 'ultrathink', else null.
   * Callers use this to decide whether to pass extended thinking params to the API.
   */
  ultrathinkConfig(baseMaxTokens = 16_384): UltrathinkConfig | null {
    if (this.state.execution !== 'ultrathink') return null;
    const scalar = EFFORT_SCALAR[this.state.effort];
    const minOut = DEFAULT_ULTRATHINK.minOutputTokens;
    // Available budget for thinking = total cap minus reserved output
    const maxThinking = baseMaxTokens - minOut;
    // Scale desired thinking budget by effort, but never exceed available
    const desiredThinking = Math.round(DEFAULT_ULTRATHINK.thinkingBudgetTokens * scalar);
    const thinkingBudgetTokens = Math.min(desiredThinking, maxThinking);
    return {
      thinkingBudgetTokens,
      minOutputTokens: minOut,
      streamThinking: DEFAULT_ULTRATHINK.streamThinking,
    };
  }

  /**
   * Return the active SignaturePersona.
   */
  activePersona(): SignaturePersona {
    return SIGNATURE_PERSONAS[this.state.signature];
  }

  /**
   * Inject signature prefix into a system prompt string.
   * Prepends the persona's systemPromptPrefix above the existing content.
   */
  injectPersonaIntoSystemPrompt(existing: string): string {
    const persona = this.activePersona();
    if (!persona.systemPromptPrefix) return existing;
    return `${persona.systemPromptPrefix}\n\n${existing}`;
  }

  /**
   * Return ProviderConfig overrides for the current mode.
   * Merges into the base config before each API call.
   */
  providerConfigOverrides(): Partial<ProviderConfig> {
    const overrides: Partial<ProviderConfig> = {};
    const ut = this.ultrathinkConfig();
    if (ut) {
      // Extended thinking requires enough max_tokens for thinking + output
      overrides.maxTokens = ut.thinkingBudgetTokens + ut.minOutputTokens;
      // Temperature must be 1.0 for extended thinking (Anthropic requirement)
      overrides.temperature = 1.0;
    }
    return overrides;
  }

  /**
   * Return permission scopes to pre-grant for the current permission mode.
   */
  permissionGrants(): PermissionScope[] {
    return PERMISSION_MODE_GRANTS[this.state.permission];
  }

  /**
   * Whether the current mode enforces read-only (no write/shell/network).
   */
  isReadOnly(): boolean {
    return PERMISSION_MODE_READONLY[this.state.permission];
  }

  /**
   * Build a Plan from a task string in plan-mode.
   * In plan mode, the orchestrator calls this BEFORE executing.
   * The plan is inspected by the user; on approval, execution proceeds.
   *
   * This is a deterministic heuristic decomposition — it does NOT call the AI.
   * For AI-powered planning, the orchestrator uses the plan as the first message
   * and the model refines it.
   */
  buildPlan(task: string, availableTools: string[]): Plan {
    const steps = decomposeToPlanSteps(task, availableTools);
    const totalEstimatedTokens = steps.reduce((sum, s) => sum + (s.estimatedTokens ?? 500), 0);
    const requiresDestructive = steps.some((s) => s.isDestructive);

    return {
      task,
      steps,
      totalEstimatedTokens,
      requiresDestructive,
    };
  }

  /**
   * Format the mode state as a compact status string for TUI display.
   * Example: "ULTRATHINK | architect | auto | HIGH"
   */
  statusLine(): string {
    const parts: string[] = [];

    if (this.state.execution !== 'interactive') {
      parts.push(this.state.execution.toUpperCase());
    }
    if (this.state.signature !== 'ghazal-operational') {
      parts.push(this.state.signature);
    }
    if (this.state.permission !== 'default') {
      parts.push(this.state.permission);
    }
    if (this.state.effort !== 'normal') {
      parts.push(this.state.effort.toUpperCase());
    }
    if (this.state.output !== 'text') {
      parts.push(this.state.output.toUpperCase());
    }

    return parts.length > 0 ? parts.join(' | ') : 'INTERACTIVE';
  }

  // ---------------------------------------------------------------------------
  // Serialization
  // ---------------------------------------------------------------------------

  toJSON(): ModeState {
    return this.getState();
  }

  static fromJSON(data: Partial<ModeState>): ModeManager {
    return new ModeManager(data);
  }
}

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

export function isExecutionMode(v: string): v is ExecutionMode {
  return v === 'interactive' || v === 'plan' || v === 'ultrathink';
}

export function isSignatureMode(v: string): v is SignatureMode {
  return v === 'ghazal-operational' || v === 'architect' || v === 'terse';
}

export function isPermissionMode(v: string): v is PermissionMode {
  return v === 'default' || v === 'acceptEdits' || v === 'auto' || v === 'plan';
}

export function isEffortLevel(v: string): v is EffortLevel {
  return v === 'low' || v === 'normal' || v === 'high';
}

// ---------------------------------------------------------------------------
// Plan decomposition (heuristic, no AI calls)
// ---------------------------------------------------------------------------

/**
 * Heuristic decomposition of a natural-language task into plan steps.
 * Looks for file operations, test commands, and multi-step patterns.
 * Used by plan-mode to generate the approval-required plan before execution.
 */
function decomposeToPlanSteps(task: string, availableTools: string[]): PlanStep[] {
  const steps: PlanStep[] = [];
  const lower = task.toLowerCase();

  const hasWrite = availableTools.includes('write_file') || availableTools.includes('edit_file');
  const hasBash = availableTools.includes('bash');
  const hasRead = availableTools.includes('read_file') || availableTools.includes('glob') || availableTools.includes('grep');

  let stepId = 1;
  const make = (desc: string, tools: string[], destructive: boolean, tokens = 500): PlanStep => ({
    id: `step-${stepId++}`,
    description: desc,
    toolsRequired: tools.filter((t) => availableTools.includes(t)),
    estimatedTokens: tokens,
    isDestructive: destructive,
  });

  // Always start with a read/analysis step
  if (hasRead) {
    steps.push(make('Analyze codebase: read relevant files and understand current state', ['read_file', 'glob', 'grep'], false, 800));
  }

  // Detect "fix" / "refactor" / "implement" → write step
  if (/fix|refactor|implement|add|create|update|change|modify|rewrite/.test(lower) && hasWrite) {
    steps.push(make('Apply changes: write/edit the target files', ['write_file', 'edit_file'], true, 1200));
  }

  // Detect "test" / "run" / "build" → shell step
  if (/test|run|build|check|verify|lint|typecheck/.test(lower) && hasBash) {
    steps.push(make('Verify: run type-checker and linter', ['bash'], true, 300));
  }

  // Detect "commit" / "push" → git step
  if (/commit|push|deploy/.test(lower) && hasBash) {
    steps.push(make('Version control: stage and commit changes', ['bash'], true, 200));
  }

  // If nothing matched, add a generic execute step
  if (steps.length === 0) {
    const tools = [...(hasRead ? ['read_file'] : []), ...(hasWrite ? ['write_file'] : []), ...(hasBash ? ['bash'] : [])];
    steps.push(make(`Execute: ${task.slice(0, 100)}`, tools, hasWrite || hasBash, 600));
  }

  return steps;
}

// ---------------------------------------------------------------------------
// Factory: build ModeManager from CLI flags
// ---------------------------------------------------------------------------

/**
 * Create a ModeManager from a flat CLI flags map (from cli.ts parseArgs).
 * Reads: --mode, --signature, --permission, --effort, --json flags.
 */
export function createModeManager(
  flags: Map<string, string | boolean>,
  onChange?: (state: ModeState) => void,
): ModeManager {
  const initial: Partial<ModeState> = {};

  const modeFlag = flags.get('mode') as string | undefined;
  if (modeFlag) {
    const lc = modeFlag.toLowerCase();
    if (isExecutionMode(lc)) initial.execution = lc;
    else if (isSignatureMode(lc as SignatureMode)) initial.signature = lc as SignatureMode;
    else if (isPermissionMode(lc as PermissionMode)) initial.permission = lc as PermissionMode;
  }

  const signatureFlag = flags.get('signature') as string | undefined;
  if (signatureFlag && isSignatureMode(signatureFlag)) {
    initial.signature = signatureFlag as SignatureMode;
  }

  const permissionFlag = flags.get('permission') as string | undefined;
  if (permissionFlag && isPermissionMode(permissionFlag as PermissionMode)) {
    initial.permission = permissionFlag as PermissionMode;
  }

  const effortFlag = flags.get('effort') as string | undefined;
  if (effortFlag && isEffortLevel(effortFlag)) {
    initial.effort = effortFlag as EffortLevel;
  }

  if (flags.has('json') && flags.get('json') !== false) {
    initial.output = 'json';
  }

  // plan mode auto-sets permission to plan
  if (initial.execution === 'plan' && !permissionFlag) {
    initial.permission = 'plan';
  }

  const mgr = new ModeManager(initial, onChange);
  return mgr;
}

// ---------------------------------------------------------------------------
// GzalConfig integration — apply mode overrides to a config snapshot
// ---------------------------------------------------------------------------

/**
 * Return a GzalConfig clone with mode-driven overrides applied.
 * Called by Orchestrator and cmdRun before each execution.
 */
export function applyModeToConfig(config: GzalConfig, manager: ModeManager): GzalConfig {
  const overrides = manager.providerConfigOverrides();
  const effectiveMaxIterations = manager.effectiveMaxIterations(config.maxIterations);

  return {
    ...config,
    maxIterations: effectiveMaxIterations,
    dryRun: config.dryRun || manager.isReadOnly(),
    provider: {
      ...config.provider,
      ...(overrides.maxTokens !== undefined ? { maxTokens: overrides.maxTokens } : {}),
      ...(overrides.temperature !== undefined ? { temperature: overrides.temperature } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// TUI keybind table for mode switching
// ---------------------------------------------------------------------------

/**
 * TUI keybind actions for mode switching.
 * These map ctrl+key → mode action. Consumed by App.tsx's useInput handler.
 */
export interface ModeKeybind {
  /** Ctrl+key letter */
  key: string;
  /** Human-readable action label */
  label: string;
  /** What to call on ModeManager */
  action: (mgr: ModeManager) => void;
}

export const MODE_KEYBINDS: ModeKeybind[] = [
  {
    key: 'p',
    label: 'Ctrl+P → plan mode',
    action: (mgr) => {
      if (mgr.execution === 'plan') {
        mgr.setExecution('interactive');
        mgr.setPermission('default');
      } else {
        mgr.setExecution('plan');
        mgr.setPermission('plan');
      }
    },
  },
  {
    key: 'u',
    label: 'Ctrl+U → ultrathink mode',
    action: (mgr) => {
      mgr.setExecution(mgr.execution === 'ultrathink' ? 'interactive' : 'ultrathink');
    },
  },
  {
    key: 'e',
    label: 'Ctrl+E → cycle effort (low→normal→high)',
    action: (mgr) => {
      const cycle: EffortLevel[] = ['low', 'normal', 'high'];
      const idx = cycle.indexOf(mgr.effort);
      mgr.setEffort(cycle[(idx + 1) % cycle.length]!);
    },
  },
  {
    key: 'g',
    label: 'Ctrl+G → cycle signature (ghazal→architect→terse)',
    action: (mgr) => {
      const cycle: SignatureMode[] = ['ghazal-operational', 'architect', 'terse'];
      const idx = cycle.indexOf(mgr.signature);
      mgr.setSignature(cycle[(idx + 1) % cycle.length]!);
    },
  },
  {
    key: 'a',
    label: 'Ctrl+A → cycle permission (default→acceptEdits→auto)',
    action: (mgr) => {
      const cycle: PermissionMode[] = ['default', 'acceptEdits', 'auto'];
      const idx = cycle.indexOf(mgr.permission);
      // Don't cycle to plan from here — plan is set via Ctrl+P
      const next = cycle[(idx + 1) % cycle.length]!;
      mgr.setPermission(next);
    },
  },
];
