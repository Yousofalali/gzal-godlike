/**
 * gzal init — animated onboarding wizard.
 *
 * Generates gzal.config.json + PROMPT.md skeleton, checks ANTHROPIC_API_KEY,
 * detects available providers via healthCheck(), explains tiers.
 *
 * Uses Ink + ink-spinner + ink-text-input.
 * Exports run() — the CLI wires it as: case 'init': await run(cwd);
 */

import React, { useState, useEffect, useCallback } from 'react';
import { render, Box, Text, useApp } from 'ink';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { COLORS, SHMAGH_UNIT, REM_MARK } from '../tui/theme.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type WizardStep =
  | 'intro'
  | 'api_key'
  | 'provider_check'
  | 'tier_explain'
  | 'prompt_skeleton'
  | 'write_config'
  | 'done'
  | 'error';

interface ProviderStatus {
  name: string;
  label: string;
  status: 'pending' | 'ok' | 'fail' | 'skip';
  latencyMs?: number;
  error?: string;
}

interface WizardState {
  step: WizardStep;
  apiKey: string;
  apiKeySource: 'env' | 'input' | 'none';
  providers: ProviderStatus[];
  errorMsg: string;
  configWritten: boolean;
  promptWritten: boolean;
}

// ---------------------------------------------------------------------------
// ASCII shmagh banner — 60-char width intro block
// ---------------------------------------------------------------------------

const BANNER_WIDTH = 60;

function shmaghBanner(width: number): string {
  const unit = SHMAGH_UNIT; // '◇─◈─'
  const reps = Math.ceil(width / unit.length);
  return (unit.repeat(reps) + '◇').slice(0, width);
}

const INTRO_LINES = [
  shmaghBanner(BANNER_WIDTH),
  `  ${REM_MARK}  GZL  —  by Steadywrk Labs  ·  onboarding wizard`,
  shmaghBanner(BANNER_WIDTH),
  '',
  '  Sovereign cross-platform coding agent.',
  '  This wizard writes gzal.config.json + PROMPT.md',
  '  and verifies your AI provider connections.',
  '',
];

// ---------------------------------------------------------------------------
// Tier reference table
// ---------------------------------------------------------------------------

const TIER_ROWS = [
  { tier: 'architecture', model: 'claude-opus-4-8', use: 'Deep refactors, system design' },
  { tier: 'implement',    model: 'claude-sonnet-4-6', use: 'Features, bug fixes (default)' },
  { tier: 'guard',        model: 'claude-haiku-4-5', use: 'Lint, type-check, fast gates' },
  { tier: 'research',     model: 'claude-sonnet-4-6', use: 'Web research, analysis' },
  { tier: 'auto',         model: '(heuristic)',      use: 'gzal picks tier from task' },
];

// ---------------------------------------------------------------------------
// Config + PROMPT.md generators
// ---------------------------------------------------------------------------

function buildConfig(apiKey: string): Record<string, unknown> {
  return {
    model: 'claude-sonnet-4-6',
    provider: {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      ...(apiKey ? { apiKey } : {}),
    },
    maxIterations: 20,
    maxBudgetUsd: 5.0,
    completionToken: 'COMPLETE',
    promptFile: 'PROMPT.md',
    planFile: 'plan.md',
    activityFile: 'activity.md',
    allowedTools: [
      'Read',
      'Write',
      'Edit',
      'Bash(npm run *)',
      'Bash(git diff *)',
      'Bash(git status)',
      'Glob',
      'Grep',
    ],
    structuredOutput: false,
    modelFallback: true,
    taskTier: 'implement',
    verbose: false,
    dryRun: false,
    router: {
      tiers: {
        architecture: [
          { provider: 'anthropic', model: 'claude-opus-4-8', maxTokens: 8192 },
          { provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 8192 },
        ],
        implement: [
          { provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 8192 },
          { provider: 'anthropic', model: 'claude-haiku-4-5', maxTokens: 4096 },
        ],
        guard: [
          { provider: 'anthropic', model: 'claude-haiku-4-5', maxTokens: 2048 },
        ],
        research: [
          { provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 8192 },
          { provider: 'anthropic', model: 'claude-haiku-4-5', maxTokens: 4096 },
        ],
        auto: [
          { provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 8192 },
        ],
      },
      defaultTier: 'implement',
      autoFallback: true,
      maxFallbacks: 3,
    },
  };
}

const PROMPT_MD_SKELETON = `# Task

Describe your task here. Be specific: what files to modify, what the
expected outcome is, and any constraints (no breaking changes, keep types
consistent, etc.).

## Acceptance criteria

- [ ] All changed files compile with zero TypeScript errors
- [ ] Tests pass (or new tests added covering the change)
- [ ] No regressions in adjacent modules
- [ ] Output: COMPLETE

## Context

Add any relevant context: architecture decisions, related files, prior work.
`;

// ---------------------------------------------------------------------------
// Provider health check — lazy-loads the real AnthropicProvider
// ---------------------------------------------------------------------------

async function checkAnthropicHealth(apiKey: string): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const t0 = Date.now();
  try {
    const { AnthropicProvider } = await import('../providers/anthropic.js');
    const provider = new AnthropicProvider({
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      apiKey: apiKey || undefined,
      maxTokens: 16,
    });
    const err = await provider.healthCheck();
    const latencyMs = Date.now() - t0;
    if (err) return { ok: false, latencyMs, error: err };
    return { ok: true, latencyMs };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - t0, error: e instanceof Error ? e.message : String(e) };
  }
}

async function checkOllamaHealth(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const t0 = Date.now();
  try {
    const { HttpBaseProvider } = await import('../providers/http-base.js');
    const provider = new HttpBaseProvider({
      provider: 'ollama',
      model: 'llama3.1',
      baseUrl: 'http://localhost:11434/v1',
      maxTokens: 16,
    });
    const err = await provider.healthCheck();
    const latencyMs = Date.now() - t0;
    if (err) return { ok: false, latencyMs, error: err };
    return { ok: true, latencyMs };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - t0, error: e instanceof Error ? e.message : String(e) };
  }
}

// ---------------------------------------------------------------------------
// Ink Wizard component
// ---------------------------------------------------------------------------

interface WizardProps {
  cwd: string;
  onDone: (success: boolean) => void;
}

function Wizard({ cwd, onDone }: WizardProps): React.ReactElement {
  const { exit } = useApp();

  const envKey = process.env['ANTHROPIC_API_KEY'] ?? '';

  const [state, setState] = useState<WizardState>({
    step: 'intro',
    apiKey: envKey,
    apiKeySource: envKey ? 'env' : 'none',
    providers: [
      { name: 'anthropic', label: 'Anthropic (Claude)', status: 'pending' },
      { name: 'ollama',    label: 'Ollama (local)',     status: 'pending' },
    ],
    errorMsg: '',
    configWritten: false,
    promptWritten: false,
  });

  // ── step: intro — auto-advance after 1.2 s ──────────────────────────────
  useEffect(() => {
    if (state.step !== 'intro') return;
    const t = setTimeout(() => {
      setState(s => ({
        ...s,
        step: envKey ? 'provider_check' : 'api_key',
        apiKeySource: envKey ? 'env' : 'none',
      }));
    }, 1200);
    return () => clearTimeout(t);
  }, [state.step, envKey]);

  // ── step: provider_check — run health checks ────────────────────────────
  useEffect(() => {
    if (state.step !== 'provider_check') return;

    let cancelled = false;

    (async () => {
      // Anthropic
      const ant = await checkAnthropicHealth(state.apiKey);
      if (cancelled) return;
      setState(s => ({
        ...s,
        providers: s.providers.map(p =>
          p.name === 'anthropic'
            ? { ...p, status: ant.ok ? 'ok' : 'fail', latencyMs: ant.latencyMs, error: ant.error }
            : p
        ),
      }));

      // Ollama — best-effort, non-blocking skip on fail
      const oll = await checkOllamaHealth();
      if (cancelled) return;
      setState(s => ({
        ...s,
        providers: s.providers.map(p =>
          p.name === 'ollama'
            ? { ...p, status: oll.ok ? 'ok' : 'skip', latencyMs: oll.latencyMs, error: oll.error }
            : p
        ),
        step: 'tier_explain',
      }));
    })();

    return () => { cancelled = true; };
  }, [state.step, state.apiKey]);

  // ── step: write_config ───────────────────────────────────────────────────
  useEffect(() => {
    if (state.step !== 'write_config') return;

    try {
      const configPath = join(cwd, 'gzal.config.json');
      const promptPath = join(cwd, 'PROMPT.md');

      // Write gzal.config.json (never overwrite existing without confirmation —
      // but wizard only fires once; overwrite is acceptable on re-init)
      writeFileSync(configPath, JSON.stringify(buildConfig(state.apiKey), null, 2) + '\n', 'utf-8');

      // Write PROMPT.md only if not already present
      const promptWritten = !existsSync(promptPath);
      if (promptWritten) {
        writeFileSync(promptPath, PROMPT_MD_SKELETON, 'utf-8');
      }

      // Also write to ~/.gzal/config.json as the global fallback
      const homeDir = homedir();
      const homeGzalDir = join(homeDir, '.gzal');
      try {
        mkdirSync(homeGzalDir, { recursive: true });
        writeFileSync(join(homeGzalDir, 'config.json'), JSON.stringify(buildConfig(state.apiKey), null, 2) + '\n', 'utf-8');
      } catch {
        // Non-fatal — CWD config is primary
      }

      setState(s => ({ ...s, configWritten: true, promptWritten, step: 'done' }));
    } catch (e) {
      setState(s => ({
        ...s,
        errorMsg: e instanceof Error ? e.message : String(e),
        step: 'error',
      }));
    }
  }, [state.step, state.apiKey, cwd]);

  // ── done / error — exit Ink ──────────────────────────────────────────────
  useEffect(() => {
    if (state.step === 'done') {
      const t = setTimeout(() => { exit(); onDone(true); }, 800);
      return () => clearTimeout(t);
    }
    if (state.step === 'error') {
      const t = setTimeout(() => { exit(); onDone(false); }, 800);
      return () => clearTimeout(t);
    }
  }, [state.step, exit, onDone]);

  // ── key handlers ─────────────────────────────────────────────────────────
  const handleApiKeySubmit = useCallback((value: string) => {
    const trimmed = value.trim();
    if (!trimmed) {
      // Skipped — proceed without a key (user may rely on env later)
      setState(s => ({ ...s, step: 'provider_check', apiKeySource: 'none' }));
      return;
    }
    setState(s => ({ ...s, apiKey: trimmed, apiKeySource: 'input', step: 'provider_check' }));
  }, []);

  const handleTierContinue = useCallback(() => {
    setState(s => ({ ...s, step: 'prompt_skeleton' }));
  }, []);

  const handlePromptContinue = useCallback(() => {
    setState(s => ({ ...s, step: 'write_config' }));
  }, []);

  // ── render ────────────────────────────────────────────────────────────────
  return (
    <Box flexDirection="column" paddingX={1}>

      {/* Banner — always visible */}
      {INTRO_LINES.map((line, i) => (
        <Text key={i} color={COLORS.amber}>{line}</Text>
      ))}

      {/* INTRO */}
      {state.step === 'intro' && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={COLORS.amberBright}>
            <Spinner type="dots" />
            {'  '}
            <Text color={COLORS.textPrimary}>Starting wizard…</Text>
          </Text>
        </Box>
      )}

      {/* API KEY INPUT */}
      {state.step === 'api_key' && (
        <Box flexDirection="column" marginTop={1} gap={1}>
          <Text color={COLORS.yellow}>
            {'⚠'}  ANTHROPIC_API_KEY not found in environment.
          </Text>
          <Text color={COLORS.textSecondary}>
            Paste your key (or press Enter to skip — set it later in env):
          </Text>
          <Box>
            <Text color={COLORS.amber}>{'sk-ant-… '}</Text>
            <TextInput
              value={state.apiKey}
              onChange={v => setState(s => ({ ...s, apiKey: v }))}
              onSubmit={handleApiKeySubmit}
              mask="*"
              placeholder="sk-ant-api03-…"
            />
          </Box>
          <Text color={COLORS.textDim}>Press Enter to confirm · empty Enter to skip</Text>
        </Box>
      )}

      {/* PROVIDER CHECK */}
      {state.step === 'provider_check' && (
        <Box flexDirection="column" marginTop={1} gap={1}>
          <Text color={COLORS.amberBright}>Checking provider connections…</Text>
          {state.providers.map(p => (
            <Box key={p.name} gap={2}>
              {p.status === 'pending' && (
                <Text color={COLORS.amber}><Spinner type="dots" /></Text>
              )}
              {p.status === 'ok' && (
                <Text color={COLORS.green}>✓</Text>
              )}
              {(p.status === 'fail' || p.status === 'skip') && (
                <Text color={p.status === 'fail' ? COLORS.red : COLORS.textDim}>
                  {p.status === 'fail' ? '✗' : '–'}
                </Text>
              )}
              <Text color={COLORS.textPrimary}>{p.label}</Text>
              {p.status === 'ok' && p.latencyMs !== undefined && (
                <Text color={COLORS.textSecondary}>{p.latencyMs}ms</Text>
              )}
              {p.status === 'fail' && p.error && (
                <Text color={COLORS.red}>{p.error.slice(0, 60)}</Text>
              )}
              {p.status === 'skip' && (
                <Text color={COLORS.textDim}>(not running — optional)</Text>
              )}
            </Box>
          ))}
        </Box>
      )}

      {/* TIER EXPLAIN */}
      {state.step === 'tier_explain' && (
        <Box flexDirection="column" marginTop={1} gap={1}>
          <Text color={COLORS.amberBright}>Task tiers — how gzal routes models:</Text>
          <Box flexDirection="column" marginTop={1}>
            {TIER_ROWS.map(row => (
              <Box key={row.tier} gap={2}>
                <Text color={COLORS.amber} bold>{row.tier.padEnd(14)}</Text>
                <Text color={COLORS.textSecondary}>{row.model.padEnd(24)}</Text>
                <Text color={COLORS.textPrimary}>{row.use}</Text>
              </Box>
            ))}
          </Box>
          <Box marginTop={1}>
            <Text color={COLORS.textDim}>
              Set tier per-run: <Text color={COLORS.amber}>gzal run --task-tier architecture "…"</Text>
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text color={COLORS.textSecondary}>Press Enter to continue ›</Text>
          </Box>
          <TextInput value="" onChange={() => undefined} onSubmit={handleTierContinue} placeholder="" />
        </Box>
      )}

      {/* PROMPT SKELETON */}
      {state.step === 'prompt_skeleton' && (
        <Box flexDirection="column" marginTop={1} gap={1}>
          <Text color={COLORS.amberBright}>PROMPT.md skeleton</Text>
          <Text color={COLORS.textSecondary}>
            gzal loop reads PROMPT.md from your project root.
            Edit it with your task before running <Text color={COLORS.amber}>gzal loop</Text>.
          </Text>
          <Box borderStyle="round" borderColor={COLORS.border} padding={1} marginTop={1} flexDirection="column">
            <Text color={COLORS.textDim}># Task</Text>
            <Text color={COLORS.textDim}>Describe your task here…</Text>
            <Text color={COLORS.textDim}></Text>
            <Text color={COLORS.textDim}>## Acceptance criteria</Text>
            <Text color={COLORS.textDim}>- [ ] tsc clean</Text>
            <Text color={COLORS.textDim}>- [ ] tests pass</Text>
            <Text color={COLORS.textDim}>- [ ] Output: COMPLETE</Text>
          </Box>
          <Box marginTop={1}>
            <Text color={COLORS.textSecondary}>Press Enter to write config and finish ›</Text>
          </Box>
          <TextInput value="" onChange={() => undefined} onSubmit={handlePromptContinue} placeholder="" />
        </Box>
      )}

      {/* WRITING */}
      {state.step === 'write_config' && (
        <Box marginTop={1}>
          <Text color={COLORS.amber}><Spinner type="dots" /></Text>
          <Text color={COLORS.textPrimary}>{'  Writing gzal.config.json…'}</Text>
        </Box>
      )}

      {/* DONE */}
      {state.step === 'done' && (
        <Box flexDirection="column" marginTop={1} gap={1}>
          <Text color={COLORS.green}>{'✓ '}gzal initialised.</Text>
          <Text color={COLORS.textPrimary}>  gzal.config.json  — written to {cwd}</Text>
          {state.promptWritten && (
            <Text color={COLORS.textPrimary}>  PROMPT.md         — skeleton written</Text>
          )}
          <Box marginTop={1}>
            <Text color={COLORS.textDim}>Next: edit PROMPT.md, then run <Text color={COLORS.amber}>gzal loop</Text></Text>
          </Box>
          <Box marginTop={1}>
            <Text color={COLORS.amber}>{shmaghBanner(BANNER_WIDTH)}</Text>
          </Box>
        </Box>
      )}

      {/* ERROR */}
      {state.step === 'error' && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={COLORS.red}>{'✗ Init failed: '}{state.errorMsg}</Text>
          <Text color={COLORS.textDim}>Fix the error above and re-run <Text color={COLORS.amber}>gzal init</Text>.</Text>
        </Box>
      )}

    </Box>
  );
}

// ---------------------------------------------------------------------------
// Public API — run()
// ---------------------------------------------------------------------------

/**
 * Entry point called by cli.ts:
 *   case 'init': await run(cwd); break;
 */
export async function run(cwd: string = process.cwd()): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const { unmount } = render(
      <Wizard cwd={cwd} onDone={(success) => {
        unmount();
        if (success) resolve();
        else reject(new Error('gzal init: wizard exited with error'));
      }} />,
      { exitOnCtrlC: true },
    );
  });
}
