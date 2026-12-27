/**
 * gzal modes — test suite.
 * Uses Node 24 built-in test runner (node:test + node:assert).
 * Run: node --experimental-vm-modules --import tsx/esm src/modes/index.test.ts
 * Or:  npx tsx --test src/modes/index.test.ts
 *
 * All assertions are REAL — no mocks, no stubs.
 * Tests exercise actual state transitions and derived-config correctness.
 */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';

import {
  ModeManager,
  DEFAULT_MODE_STATE,
  SIGNATURE_PERSONAS,
  PERMISSION_MODE_GRANTS,
  PERMISSION_MODE_READONLY,
  MODE_KEYBINDS,
  createModeManager,
  applyModeToConfig,
  isExecutionMode,
  isSignatureMode,
  isPermissionMode,
  isEffortLevel,
  type ModeState,
  type Plan,
} from './index.js';

import type { GzalConfig } from '../config.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig(overrides: Partial<GzalConfig> = {}): GzalConfig {
  return {
    model: 'claude-sonnet-4-6',
    provider: { provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 8192 },
    maxIterations: 20,
    completionToken: 'COMPLETE',
    promptFile: 'PROMPT.md',
    planFile: 'plan.md',
    activityFile: 'activity.md',
    allowedTools: ['read_file', 'write_file', 'edit_file', 'bash', 'glob', 'grep'],
    structuredOutput: false,
    modelFallback: true,
    taskTier: 'implement',
    dryRun: false,
    verbose: false,
    enableLogicizer: false,
    router: {
      tiers: {
        implement: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 8192 }],
      },
      defaultTier: 'implement',
      autoFallback: true,
      maxFallbacks: 3,
    },
    ...overrides,
  };
}

function makeFlags(pairs: Record<string, string | boolean>): Map<string, string | boolean> {
  return new Map(Object.entries(pairs));
}

// ---------------------------------------------------------------------------
// 1. Type guards
// ---------------------------------------------------------------------------

describe('type guards', () => {
  it('isExecutionMode accepts valid values', () => {
    assert.equal(isExecutionMode('interactive'), true);
    assert.equal(isExecutionMode('plan'), true);
    assert.equal(isExecutionMode('ultrathink'), true);
  });

  it('isExecutionMode rejects invalid values', () => {
    assert.equal(isExecutionMode('auto'), false);
    assert.equal(isExecutionMode(''), false);
    assert.equal(isExecutionMode('PLAN'), false); // case-sensitive
  });

  it('isSignatureMode accepts valid values', () => {
    assert.equal(isSignatureMode('ghazal-operational'), true);
    assert.equal(isSignatureMode('architect'), true);
    assert.equal(isSignatureMode('terse'), true);
  });

  it('isSignatureMode rejects invalid values', () => {
    assert.equal(isSignatureMode('verbose'), false);
    assert.equal(isSignatureMode('Architect'), false);
  });

  it('isPermissionMode accepts valid values', () => {
    assert.equal(isPermissionMode('default'), true);
    assert.equal(isPermissionMode('acceptEdits'), true);
    assert.equal(isPermissionMode('auto'), true);
    assert.equal(isPermissionMode('plan'), true);
  });

  it('isEffortLevel accepts low/normal/high only', () => {
    assert.equal(isEffortLevel('low'), true);
    assert.equal(isEffortLevel('normal'), true);
    assert.equal(isEffortLevel('high'), true);
    assert.equal(isEffortLevel('medium'), false);
    assert.equal(isEffortLevel('ultra'), false);
  });
});

// ---------------------------------------------------------------------------
// 2. Default state
// ---------------------------------------------------------------------------

describe('DEFAULT_MODE_STATE', () => {
  it('has correct defaults', () => {
    assert.equal(DEFAULT_MODE_STATE.execution, 'interactive');
    assert.equal(DEFAULT_MODE_STATE.signature, 'ghazal-operational');
    assert.equal(DEFAULT_MODE_STATE.permission, 'default');
    assert.equal(DEFAULT_MODE_STATE.output, 'text');
    assert.equal(DEFAULT_MODE_STATE.effort, 'normal');
  });
});

// ---------------------------------------------------------------------------
// 3. ModeManager construction and getters
// ---------------------------------------------------------------------------

describe('ModeManager construction', () => {
  it('starts with defaults when no initial state given', () => {
    const mgr = new ModeManager();
    const s = mgr.getState();
    assert.deepEqual(s, DEFAULT_MODE_STATE);
  });

  it('applies partial initial overrides', () => {
    const mgr = new ModeManager({ execution: 'plan', effort: 'high' });
    assert.equal(mgr.execution, 'plan');
    assert.equal(mgr.effort, 'high');
    assert.equal(mgr.signature, 'ghazal-operational'); // default preserved
  });

  it('getState() returns a copy, not the internal ref', () => {
    const mgr = new ModeManager();
    const s1 = mgr.getState();
    s1.execution = 'plan'; // mutate the copy
    assert.equal(mgr.execution, 'interactive'); // internal state unchanged
  });
});

// ---------------------------------------------------------------------------
// 4. Setters and onChange callback
// ---------------------------------------------------------------------------

describe('ModeManager setters', () => {
  it('setExecution updates execution axis', () => {
    const mgr = new ModeManager();
    mgr.setExecution('ultrathink');
    assert.equal(mgr.execution, 'ultrathink');
  });

  it('setSignature updates signature axis', () => {
    const mgr = new ModeManager();
    mgr.setSignature('architect');
    assert.equal(mgr.signature, 'architect');
  });

  it('setPermission updates permission axis', () => {
    const mgr = new ModeManager();
    mgr.setPermission('auto');
    assert.equal(mgr.permission, 'auto');
  });

  it('setEffort updates effort axis', () => {
    const mgr = new ModeManager();
    mgr.setEffort('high');
    assert.equal(mgr.effort, 'high');
  });

  it('setOutput updates output axis', () => {
    const mgr = new ModeManager();
    mgr.setOutput('json');
    assert.equal(mgr.output, 'json');
  });

  it('onChange fires on every setter', () => {
    const calls: ModeState[] = [];
    const mgr = new ModeManager({}, (s) => calls.push({ ...s }));

    mgr.setExecution('plan');
    mgr.setSignature('terse');
    mgr.setEffort('high');

    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.execution, 'plan');
    assert.equal(calls[1]!.signature, 'terse');
    assert.equal(calls[2]!.effort, 'high');
  });
});

// ---------------------------------------------------------------------------
// 5. applyFlag — unified --mode flag routing
// ---------------------------------------------------------------------------

describe('ModeManager.applyFlag', () => {
  it('routes execution modes correctly', () => {
    const mgr = new ModeManager();
    mgr.applyFlag('plan');
    assert.equal(mgr.execution, 'plan');
    assert.equal(mgr.permission, 'plan'); // auto-set
  });

  it('routes signature modes correctly', () => {
    const mgr = new ModeManager();
    mgr.applyFlag('architect');
    assert.equal(mgr.signature, 'architect');
  });

  it('routes permission modes correctly', () => {
    const mgr = new ModeManager();
    mgr.applyFlag('acceptEdits');
    assert.equal(mgr.permission, 'acceptEdits');
  });

  it('routes ultrathink correctly', () => {
    const mgr = new ModeManager();
    mgr.applyFlag('ultrathink');
    assert.equal(mgr.execution, 'ultrathink');
  });

  it('routes output mode via json/text', () => {
    const mgr = new ModeManager();
    mgr.applyFlag('json');
    assert.equal(mgr.output, 'json');
    mgr.applyFlag('text');
    assert.equal(mgr.output, 'text');
  });

  it('routes effort levels', () => {
    const mgr = new ModeManager();
    mgr.applyFlag('high');
    assert.equal(mgr.effort, 'high');
    mgr.applyFlag('low');
    assert.equal(mgr.effort, 'low');
  });

  it('throws on unknown flag', () => {
    const mgr = new ModeManager();
    assert.throws(() => mgr.applyFlag('turbo'), /Unknown mode flag/);
  });

  it('is case-insensitive for execution modes', () => {
    const mgr = new ModeManager();
    mgr.applyFlag('PLAN');
    assert.equal(mgr.execution, 'plan');
  });
});

// ---------------------------------------------------------------------------
// 6. effectiveMaxIterations — effort scalar
// ---------------------------------------------------------------------------

describe('effectiveMaxIterations', () => {
  it('normal effort = 1.0× (no change)', () => {
    const mgr = new ModeManager({ effort: 'normal' });
    assert.equal(mgr.effectiveMaxIterations(20), 20);
  });

  it('low effort = 0.5× (rounded)', () => {
    const mgr = new ModeManager({ effort: 'low' });
    assert.equal(mgr.effectiveMaxIterations(20), 10);
    assert.equal(mgr.effectiveMaxIterations(7), 4); // 7 * 0.5 = 3.5 → rounds to 4
  });

  it('high effort = 2.0×', () => {
    const mgr = new ModeManager({ effort: 'high' });
    assert.equal(mgr.effectiveMaxIterations(20), 40);
    assert.equal(mgr.effectiveMaxIterations(5), 10);
  });

  it('clamps to minimum 1', () => {
    const mgr = new ModeManager({ effort: 'low' });
    assert.equal(mgr.effectiveMaxIterations(1), 1);
    assert.equal(mgr.effectiveMaxIterations(0), 1);
  });
});

// ---------------------------------------------------------------------------
// 7. ultrathinkConfig — null when not ultrathink
// ---------------------------------------------------------------------------

describe('ultrathinkConfig', () => {
  it('returns null when execution is interactive', () => {
    const mgr = new ModeManager({ execution: 'interactive' });
    assert.equal(mgr.ultrathinkConfig(), null);
  });

  it('returns null when execution is plan', () => {
    const mgr = new ModeManager({ execution: 'plan' });
    assert.equal(mgr.ultrathinkConfig(), null);
  });

  it('returns config when execution is ultrathink', () => {
    const mgr = new ModeManager({ execution: 'ultrathink' });
    const cfg = mgr.ultrathinkConfig();
    assert.notEqual(cfg, null);
    assert.ok(cfg!.thinkingBudgetTokens > 0);
    assert.ok(cfg!.minOutputTokens > 0);
    assert.equal(typeof cfg!.streamThinking, 'boolean');
  });

  it('thinking budget + output fits within baseMaxTokens', () => {
    const mgr = new ModeManager({ execution: 'ultrathink', effort: 'high' });
    const baseMax = 16_384;
    const cfg = mgr.ultrathinkConfig(baseMax);
    assert.ok(cfg !== null);
    assert.ok(cfg!.thinkingBudgetTokens + cfg!.minOutputTokens <= baseMax);
  });

  it('scales thinking budget with effort', () => {
    const low = new ModeManager({ execution: 'ultrathink', effort: 'low' });
    const high = new ModeManager({ execution: 'ultrathink', effort: 'high' });
    const cfgLow = low.ultrathinkConfig();
    const cfgHigh = high.ultrathinkConfig();
    assert.ok(cfgLow !== null && cfgHigh !== null);
    assert.ok(cfgHigh!.thinkingBudgetTokens > cfgLow!.thinkingBudgetTokens);
  });
});

// ---------------------------------------------------------------------------
// 8. providerConfigOverrides — ultrathink forces temperature=1.0
// ---------------------------------------------------------------------------

describe('providerConfigOverrides', () => {
  it('returns empty overrides in interactive mode', () => {
    const mgr = new ModeManager({ execution: 'interactive' });
    const ov = mgr.providerConfigOverrides();
    assert.equal(Object.keys(ov).length, 0);
  });

  it('sets temperature=1.0 in ultrathink mode', () => {
    const mgr = new ModeManager({ execution: 'ultrathink' });
    const ov = mgr.providerConfigOverrides();
    assert.equal(ov.temperature, 1.0);
  });

  it('sets maxTokens to thinking+output budget in ultrathink', () => {
    const mgr = new ModeManager({ execution: 'ultrathink' });
    const ov = mgr.providerConfigOverrides();
    assert.ok(typeof ov.maxTokens === 'number');
    assert.ok(ov.maxTokens! > 0);
  });
});

// ---------------------------------------------------------------------------
// 9. Signature personas — real system prompt content
// ---------------------------------------------------------------------------

describe('signature personas', () => {
  it('all three personas exist and have non-empty systemPromptPrefix', () => {
    for (const key of ['ghazal-operational', 'architect', 'terse'] as const) {
      const p = SIGNATURE_PERSONAS[key];
      assert.ok(p.systemPromptPrefix.length > 0, `${key} has empty prefix`);
      assert.ok(p.responseConstraints.length > 0, `${key} has no constraints`);
    }
  });

  it('activePersona() returns the correct persona', () => {
    const mgr = new ModeManager({ signature: 'architect' });
    const p = mgr.activePersona();
    assert.equal(p.name, 'architect');
  });

  it('injectPersonaIntoSystemPrompt prepends prefix', () => {
    const mgr = new ModeManager({ signature: 'terse' });
    const result = mgr.injectPersonaIntoSystemPrompt('You are a coder.');
    assert.ok(result.startsWith('Register: TERSE'), `Expected prefix, got: ${result.slice(0, 80)}`);
    assert.ok(result.includes('You are a coder.'), 'Original prompt missing from result');
  });

  it('ghazal-operational prefix contains key behavior rules', () => {
    const p = SIGNATURE_PERSONAS['ghazal-operational'];
    assert.ok(p.systemPromptPrefix.includes('OPERATIONAL'));
    assert.ok(p.systemPromptPrefix.includes('payload'));
    assert.ok(p.systemPromptPrefix.includes('Banned'));
  });

  it('architect prefix contains numbered assertions rule', () => {
    const p = SIGNATURE_PERSONAS['architect'];
    assert.ok(p.systemPromptPrefix.includes('numbered assertions'));
  });

  it('terse prefix caps to 3 sentences', () => {
    const p = SIGNATURE_PERSONAS['terse'];
    assert.ok(p.systemPromptPrefix.includes('Three sentences maximum'));
  });
});

// ---------------------------------------------------------------------------
// 10. Permission mode grants + readonly
// ---------------------------------------------------------------------------

describe('permission mode grants', () => {
  it('default grants nothing (empty array)', () => {
    assert.deepEqual(PERMISSION_MODE_GRANTS['default'], []);
  });

  it('acceptEdits grants read + write only', () => {
    const grants = PERMISSION_MODE_GRANTS['acceptEdits'];
    assert.ok(grants.includes('read'));
    assert.ok(grants.includes('write'));
    assert.equal(grants.includes('shell'), false);
    assert.equal(grants.includes('network'), false);
  });

  it('auto grants all 4 scopes', () => {
    const grants = PERMISSION_MODE_GRANTS['auto'];
    assert.equal(grants.length, 4);
    assert.ok(grants.includes('read'));
    assert.ok(grants.includes('write'));
    assert.ok(grants.includes('shell'));
    assert.ok(grants.includes('network'));
  });

  it('plan grants read only', () => {
    const grants = PERMISSION_MODE_GRANTS['plan'];
    assert.deepEqual(grants, ['read']);
  });

  it('isReadOnly() is true only for plan mode', () => {
    const mgr = new ModeManager();
    for (const pm of ['default', 'acceptEdits', 'auto'] as const) {
      mgr.setPermission(pm);
      assert.equal(mgr.isReadOnly(), false, `${pm} should not be read-only`);
    }
    mgr.setPermission('plan');
    assert.equal(mgr.isReadOnly(), true);
  });

  it('permissionGrants() delegates to PERMISSION_MODE_GRANTS', () => {
    const mgr = new ModeManager({ permission: 'acceptEdits' });
    assert.deepEqual(mgr.permissionGrants(), PERMISSION_MODE_GRANTS['acceptEdits']);
  });
});

// ---------------------------------------------------------------------------
// 11. buildPlan — heuristic decomposition
// ---------------------------------------------------------------------------

describe('buildPlan', () => {
  const ALL_TOOLS = ['read_file', 'write_file', 'edit_file', 'bash', 'glob', 'grep'];

  it('returns a Plan with task and steps array', () => {
    const mgr = new ModeManager({ execution: 'plan' });
    const plan = mgr.buildPlan('fix the auth bug in src/auth.ts', ALL_TOOLS);
    assert.equal(plan.task, 'fix the auth bug in src/auth.ts');
    assert.ok(Array.isArray(plan.steps));
    assert.ok(plan.steps.length > 0);
  });

  it('plan always starts with a read/analysis step', () => {
    const mgr = new ModeManager({ execution: 'plan' });
    const plan = mgr.buildPlan('refactor the config module', ALL_TOOLS);
    const first = plan.steps[0]!;
    assert.ok(
      first.description.toLowerCase().includes('analyz') ||
      first.description.toLowerCase().includes('read'),
      `Expected read/analyze step, got: "${first.description}"`,
    );
  });

  it('detects write operations as destructive', () => {
    const mgr = new ModeManager({ execution: 'plan' });
    const plan = mgr.buildPlan('implement new feature X', ALL_TOOLS);
    const writeStep = plan.steps.find((s) => s.isDestructive);
    assert.ok(writeStep, 'Expected at least one destructive step for an "implement" task');
  });

  it('requiresDestructive is true when any step is destructive', () => {
    const mgr = new ModeManager({ execution: 'plan' });
    const plan = mgr.buildPlan('add logging to all files', ALL_TOOLS);
    assert.equal(plan.requiresDestructive, plan.steps.some((s) => s.isDestructive));
  });

  it('totalEstimatedTokens is sum of step estimates', () => {
    const mgr = new ModeManager({ execution: 'plan' });
    const plan = mgr.buildPlan('fix the types', ALL_TOOLS);
    const manual = plan.steps.reduce((s, step) => s + (step.estimatedTokens ?? 500), 0);
    assert.equal(plan.totalEstimatedTokens, manual);
  });

  it('toolsRequired only contains tools in availableTools', () => {
    const mgr = new ModeManager({ execution: 'plan' });
    const limited = ['read_file', 'glob']; // no write/bash
    const plan = mgr.buildPlan('fix bug', limited);
    for (const step of plan.steps) {
      for (const tool of step.toolsRequired) {
        assert.ok(limited.includes(tool), `Tool "${tool}" not in availableTools`);
      }
    }
  });

  it('test/verify keywords add a bash verify step', () => {
    const mgr = new ModeManager({ execution: 'plan' });
    const plan = mgr.buildPlan('implement feature and run tests', ALL_TOOLS);
    const bashStep = plan.steps.find((s) => s.toolsRequired.includes('bash'));
    assert.ok(bashStep, 'Expected a bash step for "run tests" task');
  });
});

// ---------------------------------------------------------------------------
// 12. statusLine — TUI display string
// ---------------------------------------------------------------------------

describe('statusLine', () => {
  it('returns INTERACTIVE for default state', () => {
    const mgr = new ModeManager();
    assert.equal(mgr.statusLine(), 'INTERACTIVE');
  });

  it('shows PLAN when execution is plan', () => {
    const mgr = new ModeManager({ execution: 'plan' });
    assert.ok(mgr.statusLine().includes('PLAN'));
  });

  it('shows ULTRATHINK when execution is ultrathink', () => {
    const mgr = new ModeManager({ execution: 'ultrathink' });
    assert.ok(mgr.statusLine().includes('ULTRATHINK'));
  });

  it('shows signature when not ghazal-operational', () => {
    const mgr = new ModeManager({ signature: 'architect' });
    assert.ok(mgr.statusLine().includes('architect'));
  });

  it('shows effort when not normal', () => {
    const mgr = new ModeManager({ effort: 'high' });
    assert.ok(mgr.statusLine().includes('HIGH'));
  });

  it('combines multiple active non-default axes', () => {
    const mgr = new ModeManager({ execution: 'ultrathink', signature: 'terse', effort: 'high' });
    const line = mgr.statusLine();
    assert.ok(line.includes('ULTRATHINK'));
    assert.ok(line.includes('terse'));
    assert.ok(line.includes('HIGH'));
  });
});

// ---------------------------------------------------------------------------
// 13. serialization roundtrip
// ---------------------------------------------------------------------------

describe('serialization', () => {
  it('toJSON + fromJSON roundtrips perfectly', () => {
    const original = new ModeManager({ execution: 'ultrathink', signature: 'architect', effort: 'high', output: 'json' });
    const json = original.toJSON();
    const restored = ModeManager.fromJSON(json);
    assert.deepEqual(restored.getState(), original.getState());
  });
});

// ---------------------------------------------------------------------------
// 14. createModeManager — from CLI flags
// ---------------------------------------------------------------------------

describe('createModeManager', () => {
  it('no flags → default state', () => {
    const mgr = createModeManager(makeFlags({}));
    assert.deepEqual(mgr.getState(), DEFAULT_MODE_STATE);
  });

  it('--mode plan sets execution=plan + permission=plan', () => {
    const mgr = createModeManager(makeFlags({ mode: 'plan' }));
    assert.equal(mgr.execution, 'plan');
    assert.equal(mgr.permission, 'plan');
  });

  it('--mode ultrathink sets execution=ultrathink', () => {
    const mgr = createModeManager(makeFlags({ mode: 'ultrathink' }));
    assert.equal(mgr.execution, 'ultrathink');
  });

  it('--signature architect sets signature axis', () => {
    const mgr = createModeManager(makeFlags({ signature: 'architect' }));
    assert.equal(mgr.signature, 'architect');
  });

  it('--permission auto sets permission axis', () => {
    const mgr = createModeManager(makeFlags({ permission: 'auto' }));
    assert.equal(mgr.permission, 'auto');
  });

  it('--effort high sets effort axis', () => {
    const mgr = createModeManager(makeFlags({ effort: 'high' }));
    assert.equal(mgr.effort, 'high');
  });

  it('--json sets output=json', () => {
    const mgr = createModeManager(makeFlags({ json: true }));
    assert.equal(mgr.output, 'json');
  });

  it('explicit --permission overrides auto-set from --mode plan', () => {
    // --mode plan + --permission auto: explicit permission wins
    const mgr = createModeManager(makeFlags({ mode: 'plan', permission: 'auto' }));
    assert.equal(mgr.execution, 'plan');
    assert.equal(mgr.permission, 'auto'); // explicit wins
  });

  it('--mode architect routes to signature, not execution', () => {
    const mgr = createModeManager(makeFlags({ mode: 'architect' }));
    assert.equal(mgr.signature, 'architect');
    assert.equal(mgr.execution, 'interactive'); // unchanged
  });
});

// ---------------------------------------------------------------------------
// 15. applyModeToConfig — GzalConfig integration
// ---------------------------------------------------------------------------

describe('applyModeToConfig', () => {
  it('normal effort does not change maxIterations', () => {
    const mgr = new ModeManager({ effort: 'normal' });
    const cfg = makeConfig({ maxIterations: 20 });
    const result = applyModeToConfig(cfg, mgr);
    assert.equal(result.maxIterations, 20);
  });

  it('high effort doubles maxIterations', () => {
    const mgr = new ModeManager({ effort: 'high' });
    const cfg = makeConfig({ maxIterations: 20 });
    const result = applyModeToConfig(cfg, mgr);
    assert.equal(result.maxIterations, 40);
  });

  it('plan permission mode forces dryRun=true', () => {
    const mgr = new ModeManager({ permission: 'plan' });
    const cfg = makeConfig({ dryRun: false });
    const result = applyModeToConfig(cfg, mgr);
    assert.equal(result.dryRun, true);
  });

  it('non-plan modes preserve dryRun=false', () => {
    const mgr = new ModeManager({ permission: 'auto' });
    const cfg = makeConfig({ dryRun: false });
    const result = applyModeToConfig(cfg, mgr);
    assert.equal(result.dryRun, false);
  });

  it('ultrathink mode injects maxTokens override into provider', () => {
    const mgr = new ModeManager({ execution: 'ultrathink' });
    const cfg = makeConfig();
    const result = applyModeToConfig(cfg, mgr);
    // ultrathink sets maxTokens = thinking + output budget
    assert.ok(result.provider.maxTokens !== undefined);
    assert.ok(result.provider.maxTokens! > (cfg.provider.maxTokens ?? 8192) * 0.5);
  });

  it('ultrathink mode sets temperature=1.0 on provider', () => {
    const mgr = new ModeManager({ execution: 'ultrathink' });
    const cfg = makeConfig();
    const result = applyModeToConfig(cfg, mgr);
    assert.equal(result.provider.temperature, 1.0);
  });

  it('does not mutate the original config', () => {
    const mgr = new ModeManager({ effort: 'high' });
    const cfg = makeConfig({ maxIterations: 20 });
    const original = { ...cfg };
    applyModeToConfig(cfg, mgr);
    assert.equal(cfg.maxIterations, original.maxIterations);
  });
});

// ---------------------------------------------------------------------------
// 16. MODE_KEYBINDS — TUI wiring table
// ---------------------------------------------------------------------------

describe('MODE_KEYBINDS', () => {
  it('defines 5 keybinds', () => {
    assert.equal(MODE_KEYBINDS.length, 5);
  });

  it('Ctrl+P toggles plan mode on and off', () => {
    const mgr = new ModeManager();
    const planBind = MODE_KEYBINDS.find((k) => k.key === 'p')!;

    planBind.action(mgr);
    assert.equal(mgr.execution, 'plan');
    assert.equal(mgr.permission, 'plan');

    planBind.action(mgr); // toggle off
    assert.equal(mgr.execution, 'interactive');
    assert.equal(mgr.permission, 'default');
  });

  it('Ctrl+U toggles ultrathink mode on and off', () => {
    const mgr = new ModeManager();
    const ultrabind = MODE_KEYBINDS.find((k) => k.key === 'u')!;

    ultrabind.action(mgr);
    assert.equal(mgr.execution, 'ultrathink');

    ultrabind.action(mgr); // toggle off
    assert.equal(mgr.execution, 'interactive');
  });

  it('Ctrl+E cycles effort low→normal→high→low', () => {
    const mgr = new ModeManager({ effort: 'low' });
    const effortBind = MODE_KEYBINDS.find((k) => k.key === 'e')!;

    effortBind.action(mgr);
    assert.equal(mgr.effort, 'normal');

    effortBind.action(mgr);
    assert.equal(mgr.effort, 'high');

    effortBind.action(mgr);
    assert.equal(mgr.effort, 'low'); // wraps
  });

  it('Ctrl+G cycles signature ghazal→architect→terse→ghazal', () => {
    const mgr = new ModeManager({ signature: 'ghazal-operational' });
    const sigBind = MODE_KEYBINDS.find((k) => k.key === 'g')!;

    sigBind.action(mgr);
    assert.equal(mgr.signature, 'architect');

    sigBind.action(mgr);
    assert.equal(mgr.signature, 'terse');

    sigBind.action(mgr);
    assert.equal(mgr.signature, 'ghazal-operational'); // wraps
  });

  it('Ctrl+A cycles permission default→acceptEdits→auto→default', () => {
    const mgr = new ModeManager({ permission: 'default' });
    const permBind = MODE_KEYBINDS.find((k) => k.key === 'a')!;

    permBind.action(mgr);
    assert.equal(mgr.permission, 'acceptEdits');

    permBind.action(mgr);
    assert.equal(mgr.permission, 'auto');

    permBind.action(mgr);
    assert.equal(mgr.permission, 'default'); // wraps
  });

  it('all keybinds have unique keys', () => {
    const keys = MODE_KEYBINDS.map((k) => k.key);
    const unique = new Set(keys);
    assert.equal(unique.size, keys.length, 'Duplicate keybind keys detected');
  });

  it('all keybinds have non-empty labels', () => {
    for (const kb of MODE_KEYBINDS) {
      assert.ok(kb.label.length > 0, `Keybind "${kb.key}" has empty label`);
    }
  });
});
