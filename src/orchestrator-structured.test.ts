/**
 * Orchestrator structured-output branch tests (P0 Slice C).
 *
 * Entirely hermetic: a deterministic fake Provider returns scripted responses;
 * no Claude/Anthropic/OpenAI API calls, no network, no paid tokens.
 */

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, type GzalConfig } from './config.js';
import { Orchestrator } from './orchestrator.js';
import type { Message, Provider, ProviderConfig, StreamChunk, CompletionResponse, ToolCall } from './types.js';

interface ScriptedResponse {
  content: string;
  toolCalls?: ToolCall[];
  stopReason?: string;
  isComplete?: boolean;
  model?: string;
}

interface ProviderCall {
  messages: Message[];
  options?: Partial<ProviderConfig>;
}

function makeScriptedProvider(responses: ScriptedResponse[]): {
  provider: Provider;
  calls: ProviderCall[];
} {
  const calls: ProviderCall[] = [];
  let index = 0;
  const provider: Provider = {
    name: 'fake',
    model: 'fake-model',
    providerType: 'anthropic',
    async complete(messages: Message[], options?: Partial<ProviderConfig>): Promise<CompletionResponse> {
      calls.push({ messages, options });
      const response = responses[Math.min(index, responses.length - 1)]!;
      index++;
      return {
        content: response.content,
        toolCalls: response.toolCalls ?? [],
        usage: { inputTokens: 10, outputTokens: 5 },
        model: response.model ?? 'fake-model',
        stopReason: response.stopReason ?? 'stop_sequence',
        isComplete: response.isComplete,
      };
    },
    async *stream(): AsyncIterable<StreamChunk> {
      // Not used by Orchestrator (non-streaming complete()).
    },
    async healthCheck(): Promise<string | null> {
      return null;
    },
  };
  return { provider, calls };
}

const ENV_KEYS = ['HOME', 'USERPROFILE', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GZAL_MODEL', 'GZAL_DRY_RUN'];
const savedEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];

function isolateEnv(): string {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  const home = mkdtempSync(join(tmpdir(), 'gzal-orch-home-'));
  tempDirs.push(home);
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  return home;
}

function makeTempDir(prefix = 'gzal-orch-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv.has(key)) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  savedEnv.clear();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
});

function makeConfig(cwd: string, overrides: Partial<GzalConfig> = {}): GzalConfig {
  const base = loadConfig(cwd);
  return {
    ...base,
    dryRun: false,
    verbose: false,
    enableLogicizer: false,
    structuredOutput: true,
    completionToken: 'COMPLETE',
    maxIterations: 3,
    allowedTools: ['write_file'],
    ...overrides,
  };
}

function lastUserContent(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === 'user') {
      return typeof message.content === 'string'
        ? message.content
        : message.content
            .map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
            .join('\n');
    }
  }
  return '';
}

describe('Orchestrator structured output', () => {
  test('plain text COMPLETE is not trusted; a valid JSON contract completes the loop', async () => {
    isolateEnv();
    const cwd = makeTempDir();
    const { provider, calls } = makeScriptedProvider([
      // Old string-match triggers: completionToken in prose + end_turn + isComplete.
      { content: 'All done. COMPLETE', stopReason: 'end_turn', isComplete: true },
      {
        content: JSON.stringify({
          status: 'complete',
          summary: 'Shipped the typed loop contract.',
          filesModified: ['docs/out.md'],
          completionToken: 'COMPLETE',
        }),
        stopReason: 'end_turn',
      },
    ]);
    const orchestrator = new Orchestrator({
      config: makeConfig(cwd),
      cwd,
      task: 'ship the typed loop contract',
      provider,
    });
    const output = await orchestrator.run();

    assert.equal(output.status, 'complete');
    assert.equal(output.iterations, 2);
    assert.equal(output.summary, 'Shipped the typed loop contract.');
    assert.deepEqual(output.filesModified, ['docs/out.md']);
    assert.equal(output.completionToken, 'COMPLETE');
    assert.equal(calls.length, 2);

    // Second model call received the correction for the rejected first answer.
    const correction = lastUserContent(calls[1]!.messages);
    assert.match(correction, /\[structured-output\]/);
    assert.match(correction, /no JSON object found/);

    // The structured contract is present in the system prompt.
    assert.match(String(calls[0]!.options?.systemPrompt), /Structured output contract \(REQUIRED\)/);
    assert.match(String(calls[0]!.options?.systemPrompt), /"completionToken": "COMPLETE"/);
  });

  test('running structured output never counts as complete; loop ends at max_iterations', async () => {
    isolateEnv();
    const cwd = makeTempDir();
    const { provider, calls } = makeScriptedProvider([
      { content: '{"status":"running","summary":"still working"}' },
    ]);
    const orchestrator = new Orchestrator({
      config: makeConfig(cwd, { maxIterations: 2 }),
      cwd,
      task: 'keep running',
      provider,
    });
    const output = await orchestrator.run();

    assert.equal(output.status, 'max_iterations');
    assert.equal(output.iterations, 2);
    assert.equal(output.completionToken, undefined);
    assert.equal(output.summary, 'still working');
    assert.equal(calls.length, 2);
  });

  test('a complete status with the wrong token is rejected and corrected', async () => {
    isolateEnv();
    const cwd = makeTempDir();
    const { provider, calls } = makeScriptedProvider([
      {
        content: JSON.stringify({
          status: 'complete',
          summary: 'premature',
          completionToken: 'WRONG',
        }),
      },
    ]);
    const orchestrator = new Orchestrator({
      config: makeConfig(cwd, { maxIterations: 2 }),
      cwd,
      task: 'need the right token',
      provider,
    });
    const output = await orchestrator.run();

    assert.equal(output.status, 'max_iterations');
    assert.equal(output.iterations, 2);
    assert.equal(output.completionToken, undefined);
    assert.match(lastUserContent(calls[1]!.messages), /completionToken mismatch/);
  });

  test('tool calls execute, then a structured turn completes and merges files', async () => {
    isolateEnv();
    const cwd = makeTempDir();
    const { provider, calls } = makeScriptedProvider([
      {
        content: 'Writing the file now.',
        toolCalls: [
          {
            id: 'call-1',
            name: 'write_file',
            arguments: { path: 'hello.txt', content: 'hello from structured test\n' },
          },
        ],
        stopReason: 'tool_use',
      },
      {
        content:
          '```json\n' +
          JSON.stringify({
            status: 'complete',
            summary: 'Wrote hello.txt and verified the structured handoff.',
            filesModified: ['hello.txt', 'docs/report.md'],
            completionToken: 'COMPLETE',
          }) +
          '\n```',
        stopReason: 'end_turn',
      },
    ]);
    const config = makeConfig(cwd);
    const orchestrator = new Orchestrator({
      config,
      cwd,
      task: 'write hello.txt',
      provider,
    });
    const output = await orchestrator.run();

    assert.equal(output.status, 'complete');
    assert.equal(output.iterations, 2);
    assert.equal(output.summary, 'Wrote hello.txt and verified the structured handoff.');
    assert.equal(existsSync(join(cwd, 'hello.txt')), true);
    assert.equal(readFileSync(join(cwd, 'hello.txt'), 'utf-8'), 'hello from structured test\n');
    // Tool-tracked file and structured reported file are merged + deduped.
    assert.deepEqual(output.filesModified, ['hello.txt', 'docs/report.md']);
    assert.equal(calls.length, 2);
    assert.match(lastUserContent(calls[1]!.messages), /\[OK\]|\[ERROR\]/);
  });

  test('structured error status is terminal and keeps the summary', async () => {
    isolateEnv();
    const cwd = makeTempDir();
    const { provider, calls } = makeScriptedProvider([
      {
        content: JSON.stringify({
          status: 'error',
          summary: 'Blocked: missing repository credentials.',
        }),
      },
    ]);
    const orchestrator = new Orchestrator({
      config: makeConfig(cwd, { maxIterations: 5 }),
      cwd,
      task: 'do blocked work',
      provider,
    });
    const output = await orchestrator.run();

    assert.equal(output.status, 'error');
    assert.equal(output.iterations, 1);
    assert.equal(output.summary, 'Blocked: missing repository credentials.');
    assert.equal(output.completionToken, undefined);
    assert.equal(calls.length, 1);
  });

  test('non-structured mode keeps legacy COMPLETE-token completion', async () => {
    isolateEnv();
    const cwd = makeTempDir();
    const { provider } = makeScriptedProvider([
      { content: 'All done. COMPLETE', stopReason: 'end_turn' },
    ]);
    const orchestrator = new Orchestrator({
      config: makeConfig(cwd, { structuredOutput: false }),
      cwd,
      task: 'legacy mode',
      provider,
    });
    const output = await orchestrator.run();

    assert.equal(output.status, 'complete');
    assert.equal(output.iterations, 1);
    assert.match(output.summary, /All done\. COMPLETE/);
  });
});
