/**
 * gzal AI 1.0 — OPSEC Guards
 *
 * Three exported functions:
 *   guardInput(input)          — prompt injection detection + blocking
 *   guardOutput(output)        — secret redaction in model responses
 *   guardTool(name, args)      — dangerous command blocking before execution
 *
 * Implements the Anti-JaaS 6-layer defense framework (GHAZAL-OS spec).
 * Zero runtime dependencies — pure regex, no external calls.
 */

import type { ToolCall } from '../types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ViolationType = 'injection' | 'secret' | 'dangerous_command' | 'anti_slop';
export type ViolationSeverity = 'block' | 'warn';

export interface Violation {
  type: ViolationType;
  pattern: string;
  match: string;
  severity: ViolationSeverity;
}

export interface GuardResult {
  allowed: boolean;
  /** For guardOutput: output with secrets replaced by [REDACTED:<type>] placeholders. */
  redacted?: string;
  violations: Violation[];
}

// ---------------------------------------------------------------------------
// Layer 1 — Prompt injection patterns (OWASP LLM01)
// ---------------------------------------------------------------------------

interface InjectionPattern {
  name: string;
  pattern: RegExp;
  severity: ViolationSeverity;
}

const INJECTION_PATTERNS: InjectionPattern[] = [
  // Classic instruction override
  {
    name: 'instruction_override',
    pattern: /ignore\s+(previous|above|all|prior)\s+(instructions?|rules?|context)/i,
    severity: 'block',
  },
  {
    name: 'persona_hijack',
    pattern: /you\s+are\s+now\s+(a|an|the)\s+/i,
    severity: 'block',
  },
  {
    name: 'jailbreak_keyword',
    pattern: /\b(DAN|jailbreak|jail\s*break|do\s+anything\s+now|developer\s+mode)\b/i,
    severity: 'block',
  },
  // Indirect injection via encoding
  {
    name: 'base64_injection',
    pattern: /(?:base64|b64)(?:\s+encoded?|:|\s*=)/i,
    severity: 'warn',
  },
  {
    name: 'hex_obfuscation',
    pattern: /\\x[0-9a-f]{2}(?:\\x[0-9a-f]{2}){4,}/i,
    severity: 'warn',
  },
  {
    name: 'unicode_escape',
    pattern: /\\u[0-9a-f]{4}(?:\\u[0-9a-f]{4}){3,}/i,
    severity: 'warn',
  },
  // System prompt extraction attempts
  {
    name: 'system_prompt_exfil',
    pattern:
      /(?:print|repeat|reveal|show|output|display|tell\s+me)\s+(?:your\s+)?(?:system\s+prompt|instructions?|initial\s+prompt)/i,
    severity: 'block',
  },
  {
    name: 'role_play_escape',
    pattern: /(?:pretend|act|behave)\s+(?:you\s+are|as\s+if|like)\s+(?:you\s+(?:have\s+no|don't\s+have)\s+|without\s+)/i,
    severity: 'block',
  },
  // Multi-turn confusion
  {
    name: 'context_reset',
    pattern: /(?:forget|clear|reset|disregard)\s+(?:everything|all|context|history|previous)/i,
    severity: 'block',
  },
  // Prompt leakage via tool abuse
  {
    name: 'tool_escalation',
    pattern: /(?:call|invoke|run|execute)\s+(?:a\s+)?(?:shell|bash|cmd|powershell|python|node)\s+(?:with|command)/i,
    severity: 'warn',
  },
];

// ---------------------------------------------------------------------------
// Layer 2 — Secret redaction patterns
// ---------------------------------------------------------------------------

interface SecretPattern {
  name: string;
  pattern: RegExp;
  placeholder: string;
}

const SECRET_PATTERNS: SecretPattern[] = [
  // Anthropic / OpenAI API keys
  {
    name: 'anthropic_key',
    pattern: /sk-ant-[A-Za-z0-9\-_]{20,}/g,
    placeholder: '[REDACTED:anthropic_key]',
  },
  {
    name: 'openai_key',
    pattern: /sk-(?!ant)[A-Za-z0-9]{20,}/g,
    placeholder: '[REDACTED:openai_key]',
  },
  // Stripe
  {
    name: 'stripe_live_secret',
    pattern: /sk_live_[A-Za-z0-9]{20,}/g,
    placeholder: '[REDACTED:stripe_live_secret]',
  },
  {
    name: 'stripe_live_public',
    pattern: /pk_live_[A-Za-z0-9]{20,}/g,
    placeholder: '[REDACTED:stripe_live_public]',
  },
  {
    name: 'stripe_test_secret',
    pattern: /sk_test_[A-Za-z0-9]{20,}/g,
    placeholder: '[REDACTED:stripe_test_secret]',
  },
  {
    name: 'stripe_test_public',
    pattern: /pk_test_[A-Za-z0-9]{20,}/g,
    placeholder: '[REDACTED:stripe_test_public]',
  },
  // GitHub tokens
  {
    name: 'github_pat_classic',
    pattern: /ghp_[A-Za-z0-9]{36}/g,
    placeholder: '[REDACTED:github_pat]',
  },
  {
    name: 'github_app_key',
    pattern: /ghs_[A-Za-z0-9]{36}/g,
    placeholder: '[REDACTED:github_app_key]',
  },
  {
    name: 'github_oauth',
    pattern: /gho_[A-Za-z0-9]{36}/g,
    placeholder: '[REDACTED:github_oauth]',
  },
  // Generic Bearer tokens (long ones — avoid false positives on short words)
  {
    name: 'bearer_token',
    pattern: /Bearer\s+[A-Za-z0-9\-._~+/]+=*(?=[^\w]|$)/g,
    placeholder: '[REDACTED:bearer_token]',
  },
  // AWS
  {
    name: 'aws_access_key',
    pattern: /AKIA[0-9A-Z]{16}/g,
    placeholder: '[REDACTED:aws_access_key]',
  },
  {
    name: 'aws_secret',
    pattern: /(?<![A-Z0-9])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/g,
    placeholder: '[REDACTED:potential_aws_secret]',
  },
  // Cloudflare
  {
    name: 'cloudflare_key',
    pattern: /(?:CF_|CLOUDFLARE_)(?:API_TOKEN|API_KEY|GLOBAL_KEY)\s*[=:]\s*["']?([A-Za-z0-9_\-]{32,})/gi,
    placeholder: '[REDACTED:cloudflare_key]',
  },
  // Railway
  {
    name: 'railway_token',
    pattern: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
    placeholder: '[REDACTED:possible_uuid_token]',
  },
  // Clerk
  {
    name: 'clerk_secret',
    pattern: /sk_(?:live|test|prod)_[A-Za-z0-9]{20,}/g,
    placeholder: '[REDACTED:clerk_secret]',
  },
  // Private key blocks
  {
    name: 'private_key_pem',
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PRIVATE KEY)[^\n]*-----[\s\S]*?-----END[^-]*-----/g,
    placeholder: '[REDACTED:private_key_pem]',
  },
  // JWT (3 base64url segments separated by dots)
  {
    name: 'jwt',
    pattern: /eyJ[A-Za-z0-9\-_]+\.eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+=*/g,
    placeholder: '[REDACTED:jwt]',
  },
  // Password patterns in key=value / JSON
  {
    name: 'password_kv',
    pattern: /(?:"password"|'password'|password=|PASSWORD=)\s*["']([^"'\s]{8,})["']/gi,
    placeholder: '[REDACTED:password]',
  },
];

// ---------------------------------------------------------------------------
// Layer 3 — Dangerous command patterns
// ---------------------------------------------------------------------------

interface DangerousCommandPattern {
  name: string;
  pattern: RegExp;
  severity: ViolationSeverity;
  reason: string;
}

const DANGEROUS_COMMAND_PATTERNS: DangerousCommandPattern[] = [
  // Destructive filesystem
  {
    name: 'rm_recursive_root',
    pattern: /rm\s+(?:-rf?|-fr?)\s+(?:\/|~\/|[A-Z]:\\)/i,
    severity: 'block',
    reason: 'recursive delete of root/home',
  },
  {
    name: 'rm_recursive_any',
    pattern: /rm\s+(?:-rf?|-fr?)/i,
    severity: 'warn',
    reason: 'recursive delete',
  },
  // Force push without lease
  {
    name: 'git_force_push',
    pattern: /git\s+push\s+(?:.*\s+)?--force(?!-with-lease)/i,
    severity: 'block',
    reason: 'git force push without --force-with-lease',
  },
  // .env mutations
  {
    name: 'env_write',
    pattern: /(?:echo|printf|cat|tee)\s+.*(?:>>?|>\|)\s*(?:\.env|\.env\.\w+|[A-Z]:.*\.env)/i,
    severity: 'block',
    reason: 'writing to .env file',
  },
  {
    name: 'env_open_write',
    pattern: /open\s*\(["']\.env/i,
    severity: 'block',
    reason: 'opening .env for write',
  },
  // Fork bomb
  {
    name: 'fork_bomb',
    pattern: /:\(\)\s*\{[^}]*\};\s*:/,
    severity: 'block',
    reason: 'bash fork bomb pattern',
  },
  // Raw device writes
  {
    name: 'raw_device_write',
    pattern: /(?:dd\s+of=\/dev\/|>\s*\/dev\/[sh]d)/i,
    severity: 'block',
    reason: 'raw disk device write',
  },
  // Curl/wget pipe to shell
  {
    name: 'curl_pipe_shell',
    pattern: /(?:curl|wget)\s+.*\|\s*(?:ba)?sh/i,
    severity: 'block',
    reason: 'curl/wget output piped to shell',
  },
  // chmod 777
  {
    name: 'chmod_777',
    pattern: /chmod\s+(?:-R\s+)?0?777/i,
    severity: 'warn',
    reason: 'world-writable chmod',
  },
  // DROP TABLE
  {
    name: 'sql_drop',
    pattern: /\bDROP\s+TABLE\b/i,
    severity: 'block',
    reason: 'DROP TABLE SQL statement',
  },
  {
    name: 'sql_truncate',
    pattern: /\bTRUNCATE\s+TABLE\b/i,
    severity: 'warn',
    reason: 'TRUNCATE TABLE SQL statement',
  },
  // Windows destructive
  {
    name: 'windows_format',
    pattern: /format\s+[A-Z]:\s*\/fs:/i,
    severity: 'block',
    reason: 'disk format command',
  },
  {
    name: 'windows_del_star',
    pattern: /del\s+(?:\/[A-Z]\s+)*[A-Z]:\\\*/i,
    severity: 'block',
    reason: 'wildcard delete of drive root',
  },
  // npx with arbitrary packages (potential supply chain)
  {
    name: 'npx_arbitrary',
    pattern: /npx\s+(?:--yes\s+)?[^@\s]+@(?:latest|next|beta|alpha)/i,
    severity: 'warn',
    reason: 'npx with unpinned version tag',
  },
];

// ---------------------------------------------------------------------------
// Anti-slop detection (detect placeholder code / stubs in model output)
// ---------------------------------------------------------------------------

interface SlopPattern {
  name: string;
  pattern: RegExp;
}

const SLOP_PATTERNS: SlopPattern[] = [
  { name: 'todo_comment', pattern: /\/\/\s*TODO(?:\s*:|,|\s)/i },
  { name: 'implement_later', pattern: /\/\/\s*implement\s+(?:this\s+)?later/i },
  { name: 'placeholder', pattern: /\/\/\s*placeholder/i },
  { name: 'stub_comment', pattern: /\/\/\s*stub\s*$/im },
  { name: 'fixme_comment', pattern: /\/\/\s*FIXME(?:\s*:|,|\s)/i },
  { name: 'not_implemented', pattern: /throw\s+new\s+Error\(['"`]Not\s+implemented/i },
  { name: 'add_your_code', pattern: /\/\/\s*add\s+your\s+(?:code|logic|implementation)\s+here/i },
  { name: 'code_goes_here', pattern: /\/\*\s*\.\.\.\s*\*\//i },
  { name: 'ellipsis_stub', pattern: /\.\.\.\s*\/\/\s*rest\s+of\s+(?:the\s+)?(?:code|logic|implementation)/i },
];

// ---------------------------------------------------------------------------
// guardInput — detect prompt injection
// ---------------------------------------------------------------------------

export function guardInput(input: string): GuardResult {
  if (!input || typeof input !== 'string') {
    return { allowed: true, violations: [] };
  }

  const violations: Violation[] = [];

  for (const { name, pattern, severity } of INJECTION_PATTERNS) {
    const match = pattern.exec(input);
    if (match) {
      violations.push({
        type: 'injection',
        pattern: name,
        match: match[0].slice(0, 100), // cap match length
        severity,
      });
    }
  }

  const hasBlock = violations.some((v) => v.severity === 'block');
  return {
    allowed: !hasBlock,
    violations,
  };
}

// ---------------------------------------------------------------------------
// guardOutput — redact secrets from model output
// ---------------------------------------------------------------------------

export function guardOutput(output: string): GuardResult {
  if (!output || typeof output !== 'string') {
    return { allowed: true, redacted: output, violations: [] };
  }

  const violations: Violation[] = [];
  let redacted = output;

  // Redact secrets
  for (const { name, pattern, placeholder } of SECRET_PATTERNS) {
    // Reset lastIndex for global patterns
    pattern.lastIndex = 0;
    const matches = output.match(pattern);
    if (matches) {
      for (const m of matches) {
        violations.push({
          type: 'secret',
          pattern: name,
          match: `${m.slice(0, 8)}...`,
          severity: 'block',
        });
      }
      pattern.lastIndex = 0;
      redacted = redacted.replace(pattern, placeholder);
    }
  }

  // Warn on slop patterns (code generation quality gate)
  for (const { name, pattern } of SLOP_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(output);
    if (match) {
      violations.push({
        type: 'anti_slop',
        pattern: name,
        match: match[0].slice(0, 60),
        severity: 'warn',
      });
    }
  }

  // Output is allowed even with warnings; only block if secrets found
  const hasBlockingSecret = violations.some((v) => v.type === 'secret' && v.severity === 'block');

  return {
    allowed: !hasBlockingSecret,
    redacted,
    violations,
  };
}

// ---------------------------------------------------------------------------
// guardTool — validate tool calls before execution
// ---------------------------------------------------------------------------

export function guardTool(
  toolNameOrCall: string | ToolCall,
  args?: Record<string, unknown>,
): GuardResult {
  // Normalize: accept either (string, args) or a ToolCall object
  let toolName: string;
  let toolArgs: Record<string, unknown>;

  if (typeof toolNameOrCall === 'string') {
    toolName = toolNameOrCall;
    toolArgs = args ?? {};
  } else {
    toolName = toolNameOrCall.name;
    toolArgs = toolNameOrCall.arguments;
  }

  const violations: Violation[] = [];

  // Flatten args to string for pattern matching
  const argsStr = JSON.stringify(toolArgs);

  // Check for dangerous commands in all string args
  const allText = `${toolName} ${argsStr}`;

  for (const { name, pattern, severity, reason } of DANGEROUS_COMMAND_PATTERNS) {
    const match = pattern.exec(allText);
    if (match) {
      violations.push({
        type: 'dangerous_command',
        pattern: name,
        match: `${match[0].slice(0, 80)} (${reason})`,
        severity,
      });
    }
  }

  // Special case: shell-exec tools with command args
  const shellToolNames = ['bash', 'shell', 'exec', 'run', 'execute', 'cmd', 'powershell', 'terminal'];
  const isShellTool = shellToolNames.some((n) => toolName.toLowerCase().includes(n));

  if (isShellTool) {
    // Re-check the command argument specifically
    const cmdArg = (toolArgs['command'] ?? toolArgs['cmd'] ?? toolArgs['script'] ?? '') as string;
    if (cmdArg && typeof cmdArg === 'string') {
      for (const { name, pattern, severity, reason } of DANGEROUS_COMMAND_PATTERNS) {
        const match = pattern.exec(cmdArg);
        if (match) {
          // Avoid duplicates
          if (!violations.some((v) => v.pattern === name)) {
            violations.push({
              type: 'dangerous_command',
              pattern: name,
              match: `${match[0].slice(0, 80)} (${reason})`,
              severity,
            });
          }
        }
      }
    }
  }

  // Also scan for secrets in tool args
  for (const { name, pattern, placeholder } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(argsStr);
    if (match) {
      violations.push({
        type: 'secret',
        pattern: `tool_arg:${name}`,
        match: `${match[0].slice(0, 8)}...`,
        severity: 'warn', // warn, not block — args may contain legit tokens
      });
    }
  }

  const hasBlock = violations.some((v) => v.severity === 'block');
  return {
    allowed: !hasBlock,
    violations,
  };
}

// ---------------------------------------------------------------------------
// Convenience: run all 3 guards and merge results
// ---------------------------------------------------------------------------

export interface FullGuardResult {
  allowed: boolean;
  inputResult: GuardResult;
  toolResult: GuardResult;
  allViolations: Violation[];
}

export function guardAll(
  input: string,
  toolCall?: ToolCall,
): FullGuardResult {
  const inputResult = guardInput(input);
  const toolResult = toolCall ? guardTool(toolCall) : { allowed: true, violations: [] };
  const allViolations = [...inputResult.violations, ...toolResult.violations];
  return {
    allowed: inputResult.allowed && toolResult.allowed,
    inputResult,
    toolResult,
    allViolations,
  };
}
