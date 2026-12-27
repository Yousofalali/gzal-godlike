/**
 * gzal core tool registry.
 * Implements the Tool interface from types.ts for: bash, read_file, write_file,
 * edit_file, glob, grep.
 *
 * All tools are cross-platform (node: builtins + execa for bash).
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { execa } from 'execa';
import type { Tool, ToolContext } from '../types.js';

// Local result shape — toolCallId is NOT required here; Executioner adds it
type ToolExecResult = { content: string; isError?: boolean; metadata?: Record<string, unknown> };

// ---------------------------------------------------------------------------
// Anti-slop guard — patterns that indicate placeholder/stub code
// ---------------------------------------------------------------------------

const SLOP_PATTERNS = [
  /\/\/\s*TODO/i,
  /\/\/\s*implement later/i,
  /\/\*\s*\.\.\.existing/i,
  /PLACEHOLDER/i,
  /\/\/\s*STUB/i,
];

function detectSlop(content: string): string | null {
  for (const pattern of SLOP_PATTERNS) {
    if (pattern.test(content)) {
      return `Anti-slop violation: ${pattern} found in content. Write complete implementations.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// bash tool
// ---------------------------------------------------------------------------

export const bashTool: Tool = {
  name: 'bash',
  description:
    'Execute a shell command. Returns stdout + stderr. ' +
    'Use for: npm/npx commands, git read operations, file system queries. ' +
    'Destructive commands (rm -rf, force-push, chmod 777) are blocked.',
  inputSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Shell command to execute',
      },
      cwd: {
        type: 'string',
        description: 'Working directory override (defaults to agent CWD)',
      },
      timeout: {
        type: 'number',
        description: 'Timeout in milliseconds. Default: 60000 (60s)',
      },
    },
    required: ['command'],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    const command = input['command'] as string;
    const workDir = (input['cwd'] as string | undefined) ?? ctx.cwd;
    const timeout = (input['timeout'] as number | undefined) ?? 60_000;

    // Safety guard — block destructive patterns
    const BLOCKED = [
      /rm\s+-rf\s+\//,
      /git push --force(?!-with-lease)/,
      /chmod\s+777/,
      /git reset --hard/,
      /DROP TABLE/i,
      /TRUNCATE TABLE/i,
    ];
    for (const pattern of BLOCKED) {
      if (pattern.test(command)) {
        return {
          content: `BLOCKED: Command matches safety pattern: ${pattern}. Use a safer alternative.`,
          isError: true,
        };
      }
    }

    try {
      const result = await execa('sh', ['-c', command], {
        cwd: resolve(workDir),
        timeout,
        reject: false,
        all: true,
      });

      const output = result.all ?? result.stdout ?? '';
      const isError = result.exitCode !== 0;

      return {
        content: output || (isError ? result.stderr : '(no output)'),
        isError,
        metadata: {
          exitCode: result.exitCode,
          command,
          cwd: workDir,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: `Error executing command: ${message}`,
        isError: true,
        metadata: { command, cwd: workDir },
      };
    }
  },
};

// ---------------------------------------------------------------------------
// read_file tool
// ---------------------------------------------------------------------------

export const readFileTool: Tool = {
  name: 'read_file',
  description:
    'Read a file from disk. Returns its content as text. ' +
    'For files > 2000 lines, use offset + limit to read in chunks.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Absolute or CWD-relative path to the file',
      },
      offset: {
        type: 'number',
        description: 'Line number to start reading from (0-indexed). Default: 0',
      },
      limit: {
        type: 'number',
        description: 'Max lines to read. Default: 2000',
      },
    },
    required: ['path'],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    const rawPath = input['path'] as string;
    const filePath = resolve(ctx.cwd, rawPath);
    const offset = (input['offset'] as number | undefined) ?? 0;
    const limit = (input['limit'] as number | undefined) ?? 2000;

    if (!existsSync(filePath)) {
      return {
        content: `File not found: ${filePath}`,
        isError: true,
      };
    }

    try {
      const raw = readFileSync(filePath, 'utf-8');
      const lines = raw.split('\n');
      const total = lines.length;
      const slice = lines.slice(offset, offset + limit);
      const content = slice
        .map((line, i) => `${offset + i + 1}\t${line}`)
        .join('\n');

      const truncated = offset + limit < total;
      const meta = truncated
        ? `\n[File has ${total} lines. Showing lines ${offset + 1}–${Math.min(offset + limit, total)}. Use offset=${offset + limit} to continue.]`
        : '';

      return {
        content: content + meta,
        metadata: { path: filePath, totalLines: total, offset, limit },
      };
    } catch (err) {
      return {
        content: `Error reading file: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

// ---------------------------------------------------------------------------
// write_file tool
// ---------------------------------------------------------------------------

export const writeFileTool: Tool = {
  name: 'write_file',
  description:
    'Write content to a file. Creates parent directories if needed. ' +
    'Will overwrite existing content. Use edit_file for targeted changes.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Absolute or CWD-relative path to write to',
      },
      content: {
        type: 'string',
        description: 'Full file content to write',
      },
    },
    required: ['path', 'content'],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    if (ctx.readOnly) {
      return { content: 'BLOCKED: write_file is disabled in read-only mode.', isError: true };
    }

    const rawPath = input['path'] as string;
    const content = input['content'] as string;

    // Block .env writes
    if (/\.env($|\.)/.test(rawPath)) {
      return {
        content: 'BLOCKED: Writing to .env files is not allowed. Set secrets via Railway/env.',
        isError: true,
      };
    }

    // Anti-slop check
    const slopError = detectSlop(content);
    if (slopError) {
      return { content: slopError, isError: true };
    }

    const filePath = resolve(ctx.cwd, rawPath);

    try {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, content, 'utf-8');
      return {
        content: `Written: ${relative(ctx.cwd, filePath)} (${content.length} bytes)`,
        metadata: { path: filePath, bytes: content.length },
      };
    } catch (err) {
      return {
        content: `Error writing file: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

// ---------------------------------------------------------------------------
// edit_file tool
// ---------------------------------------------------------------------------

export const editFileTool: Tool = {
  name: 'edit_file',
  description:
    'Replace a specific string in a file. Exact-match replacement. ' +
    'old_string must appear exactly once in the file. ' +
    'Re-reads the file before editing to prevent stale-context failures.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Absolute or CWD-relative path to edit',
      },
      old_string: {
        type: 'string',
        description: 'Exact string to find and replace (must be unique in the file)',
      },
      new_string: {
        type: 'string',
        description: 'Replacement string',
      },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    if (ctx.readOnly) {
      return { content: 'BLOCKED: edit_file is disabled in read-only mode.', isError: true };
    }

    const rawPath = input['path'] as string;
    const oldStr = input['old_string'] as string;
    const newStr = input['new_string'] as string;

    if (/\.env($|\.)/.test(rawPath)) {
      return {
        content: 'BLOCKED: Editing .env files is not allowed.',
        isError: true,
      };
    }

    const slopError = detectSlop(newStr);
    if (slopError) {
      return { content: slopError, isError: true };
    }

    const filePath = resolve(ctx.cwd, rawPath);

    if (!existsSync(filePath)) {
      return { content: `File not found: ${filePath}`, isError: true };
    }

    try {
      const current = readFileSync(filePath, 'utf-8');

      const occurrences = current.split(oldStr).length - 1;
      if (occurrences === 0) {
        return {
          content: `old_string not found in ${relative(ctx.cwd, filePath)}. The file may have changed — re-read it before editing.`,
          isError: true,
        };
      }
      if (occurrences > 1) {
        return {
          content: `old_string appears ${occurrences} times in ${relative(ctx.cwd, filePath)}. Provide more context to make it unique.`,
          isError: true,
        };
      }

      const updated = current.replace(oldStr, newStr);
      writeFileSync(filePath, updated, 'utf-8');

      return {
        content: `Edited: ${relative(ctx.cwd, filePath)}`,
        metadata: { path: filePath, oldLength: current.length, newLength: updated.length },
      };
    } catch (err) {
      return {
        content: `Error editing file: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

// ---------------------------------------------------------------------------
// glob tool
// ---------------------------------------------------------------------------

export const globTool: Tool = {
  name: 'glob',
  description:
    'Find files matching a glob pattern. Returns sorted list of matching paths. ' +
    'Cross-platform via Node native fs.',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Glob pattern, e.g. "**/*.ts", "src/**/*.tsx"',
      },
      cwd: {
        type: 'string',
        description: 'Base directory (defaults to agent CWD)',
      },
    },
    required: ['pattern'],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    const pattern = input['pattern'] as string;
    const baseDir = (input['cwd'] as string | undefined) ?? ctx.cwd;
    const resolvedBase = resolve(ctx.cwd, baseDir);

    try {
      // Use execa to run a cross-platform glob via node
      const script = `
        import { glob } from 'node:fs/promises';
        import { relative } from 'node:path';
        const results = [];
        for await (const f of glob(${JSON.stringify(pattern)}, { cwd: ${JSON.stringify(resolvedBase)} })) {
          results.push(f);
        }
        results.sort();
        process.stdout.write(results.join('\\n'));
      `;

      const result = await execa(
        process.execPath,
        ['--input-type=module', '--eval', script],
        { cwd: resolvedBase, reject: false },
      );

      if (result.exitCode !== 0) {
        // Fallback: use find via bash
        const findResult = await execa('sh', ['-c', `find . -path "./${pattern}" 2>/dev/null | sort`], {
          cwd: resolvedBase,
          reject: false,
        });
        const paths = (findResult.stdout ?? '').trim();
        return {
          content: paths || '(no matches)',
          metadata: { pattern, cwd: resolvedBase },
        };
      }

      const paths = (result.stdout ?? '').trim();
      return {
        content: paths || '(no matches)',
        metadata: { pattern, cwd: resolvedBase },
      };
    } catch (err) {
      return {
        content: `Error running glob: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

// ---------------------------------------------------------------------------
// grep tool
// ---------------------------------------------------------------------------

export const grepTool: Tool = {
  name: 'grep',
  description:
    'Search file contents for a regex pattern. Returns matching lines with file:line context. ' +
    'Note: this is text search, NOT AST-aware. Use for simple pattern matching only.',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Regular expression pattern to search for',
      },
      path: {
        type: 'string',
        description: 'File or directory to search in (defaults to agent CWD)',
      },
      glob: {
        type: 'string',
        description: 'Glob filter for files, e.g. "*.ts". Only used when path is a directory.',
      },
      case_insensitive: {
        type: 'string',
        description: 'Set to "true" for case-insensitive search',
      },
      context_lines: {
        type: 'number',
        description: 'Lines of context to show before and after each match. Default: 0',
      },
    },
    required: ['pattern'],
  },
  async execute(input, ctx): Promise<ToolExecResult> {
    const pattern = input['pattern'] as string;
    const searchPath = (input['path'] as string | undefined) ?? '.';
    const globFilter = input['glob'] as string | undefined;
    const caseFlag = (input['case_insensitive'] as string | undefined) === 'true' ? '-i' : '';
    const contextLines = (input['context_lines'] as number | undefined) ?? 0;

    const resolvedPath = resolve(ctx.cwd, searchPath);

    // Build a grep/ripgrep command
    let cmd: string;
    if (globFilter) {
      const extFlag = globFilter.startsWith('*.') ? `--include="${globFilter}"` : `--include="${globFilter}"`;
      cmd = `grep -rn ${caseFlag} ${extFlag} -C ${contextLines} ${JSON.stringify(pattern)} ${JSON.stringify(resolvedPath)} 2>/dev/null | head -500`;
    } else {
      cmd = `grep -rn ${caseFlag} -C ${contextLines} ${JSON.stringify(pattern)} ${JSON.stringify(resolvedPath)} 2>/dev/null | head -500`;
    }

    try {
      const result = await execa('sh', ['-c', cmd], {
        cwd: ctx.cwd,
        reject: false,
      });

      const output = (result.stdout ?? '').trim();
      return {
        content: output || '(no matches)',
        metadata: { pattern, path: resolvedPath },
      };
    } catch (err) {
      return {
        content: `Error running grep: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export const CORE_TOOLS: Tool[] = [
  bashTool,
  readFileTool,
  writeFileTool,
  editFileTool,
  globTool,
  grepTool,
];

/**
 * Get a tool by name from the registry.
 */
export function getTool(name: string): Tool | undefined {
  return CORE_TOOLS.find((t) => t.name === name);
}

/**
 * Canonical alias map: maps Claude-Code / PascalCase tool names (used in
 * imported configs and the README) onto gzal's actual snake_case tool names.
 * Without this, an allowedTools entry like "Read" would never match the
 * "read_file" tool and the agent would silently lose that capability.
 */
const TOOL_ALIASES: Record<string, string> = {
  read: 'read_file',
  write: 'write_file',
  edit: 'edit_file',
  multiedit: 'multi_edit',
  applypatch: 'apply_patch',
  bash: 'bash',
  shell: 'bash',
  glob: 'glob',
  grep: 'grep',
  search: 'grep',
  ls: 'list_dir',
  listdir: 'list_dir',
  webfetch: 'web_fetch',
  websearch: 'web_search',
  fetch: 'web_fetch',
  http: 'http_request',
  httprequest: 'http_request',
  todowrite: 'todo_write',
  todo: 'todo_write',
  runtests: 'run_tests',
  test: 'run_tests',
  git: 'git',
  astgrep: 'ast_grep',
};

/** Normalize an allowedTools token to a canonical tool name (alias-aware). */
function canonicalToolName(token: string): string {
  const base = token.replace(/\(.*$/, '').trim().toLowerCase().replace(/[_\s-]/g, '');
  return TOOL_ALIASES[base] ?? token.replace(/\(.*$/, '').trim().toLowerCase();
}

/**
 * Get the subset of tools whose names match the allowedTools config.
 * allowedTools entries can be exact names, PascalCase CC names ("Read"),
 * or "toolName(pattern)" style ("Bash(npm run *)"). Matching is alias-aware
 * so Claude-Code-style configs work unmodified.
 * An empty allowedTools list means "all tools in the registry".
 */
export function filterTools(allowedTools: string[], registry: Tool[] = CORE_TOOLS): Tool[] {
  if (allowedTools.length === 0) return registry;

  const allowed = new Set(allowedTools.map(canonicalToolName));
  return registry.filter((tool) => allowed.has(tool.name.toLowerCase()));
}

// Full tool registry: CORE_TOOLS + EXTRA_TOOLS. Assembled HERE (where CORE_TOOLS
// is defined) importing EXTRA_TOOLS from extra.ts — one-directional dependency,
// no init-time cycle.
import { EXTRA_TOOLS } from './extra.js';
export { EXTRA_TOOLS };
export const ALL_TOOLS: Tool[] = [...CORE_TOOLS, ...EXTRA_TOOLS];
