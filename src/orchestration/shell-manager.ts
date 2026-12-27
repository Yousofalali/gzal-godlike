/**
 * gzal orchestration — background shell manager.
 *
 * Manages long-running shell processes with:
 *   - named process registry (spawn by name, kill by name)
 *   - line-buffered stdout + stderr capture with ring-buffer (configurable maxLines)
 *   - real-time output callbacks
 *   - process lifecycle: spawn → running → exited | killed
 *   - auto-restart on crash (optional, maxRestarts cap)
 *   - timeout watchdog per process
 *   - `wait()` — await process exit
 *   - `read()` — get captured output (stdout / stderr / merged)
 *   - `send()` — write to stdin of the running process
 *
 * CLI surface: `gzal shell`
 *
 * Built on Node child_process.spawn (no execa dep) for zero extra overhead.
 * Compatible with Windows Git Bash (shell: true) and POSIX sh.
 *
 * Design:
 *   ShellManager  — registry of named ShellProcess instances
 *   ShellProcess  — single long-running process wrapper
 */

import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type ShellProcessStatus =
  | 'pending'
  | 'running'
  | 'exited'
  | 'killed'
  | 'timed_out'
  | 'restart_limit';

export interface ShellProcessOptions {
  /**
   * Shell command (passed to /bin/sh -c on POSIX, cmd /C on Windows).
   * Or an executable + args array for no-shell spawn.
   */
  command: string | string[];
  /** Working directory. Defaults to process.cwd(). */
  cwd?: string;
  /** Extra environment variables (merged into process.env). */
  env?: Record<string, string>;
  /** Max lines to buffer per stream. Default: 1000. */
  maxLines?: number;
  /** Hard timeout (ms). Process is killed after this. Default: no timeout. */
  timeoutMs?: number;
  /** Restart on non-zero exit. Default: false. */
  autoRestart?: boolean;
  /** Max auto-restarts before giving up. Default: 3. */
  maxRestarts?: number;
  /** Restart delay in ms. Default: 1000. */
  restartDelayMs?: number;
  /** Called on each stdout line. */
  onStdout?: (line: string, pid: number) => void;
  /** Called on each stderr line. */
  onStderr?: (line: string, pid: number) => void;
  /** Called when the process exits (any reason). */
  onExit?: (code: number | null, signal: string | null) => void;
}

export interface ShellLine {
  stream: 'stdout' | 'stderr';
  line: string;
  /** Monotonically increasing sequence number across both streams. */
  seq: number;
  timestamp: number;
}

export interface ShellProcessSnapshot {
  name: string;
  status: ShellProcessStatus;
  pid?: number;
  exitCode?: number | null;
  exitSignal?: string | null;
  startedAt?: number;
  exitedAt?: number;
  restarts: number;
  stdoutLines: number;
  stderrLines: number;
}

// ---------------------------------------------------------------------------
// ShellProcess — single process wrapper
// ---------------------------------------------------------------------------

export class ShellProcess extends EventEmitter {
  readonly name: string;
  private readonly opts: ShellProcessOptions;

  private proc: ChildProcess | null = null;
  private _status: ShellProcessStatus = 'pending';
  private _pid: number | undefined;
  private _exitCode: number | null = null;
  private _exitSignal: string | null = null;
  private _startedAt: number | undefined;
  private _exitedAt: number | undefined;
  private _restarts = 0;
  private _seq = 0;

  // Ring buffers
  private readonly stdoutBuf: ShellLine[] = [];
  private readonly stderrBuf: ShellLine[] = [];
  private readonly mergedBuf: ShellLine[] = [];
  private readonly maxLines: number;

  // Exit waiters
  private readonly exitWaiters: Array<() => void> = [];

  // Timeout handle
  private timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  constructor(name: string, opts: ShellProcessOptions) {
    super();
    this.name = name;
    this.opts = opts;
    this.maxLines = opts.maxLines ?? 1000;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Start the process. Idempotent if already running. */
  start(): void {
    if (this._status === 'running') return;

    const { command, cwd, env } = this.opts;
    const mergedEnv = { ...(process.env as Record<string, string>), ...(env ?? {}) };

    const isWindows = process.platform === 'win32';

    let proc: ChildProcess;
    if (Array.isArray(command)) {
      proc = spawn(command[0]!, command.slice(1), {
        cwd: cwd ?? process.cwd(),
        env: mergedEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      // Shell-wrapped for single string commands
      if (isWindows) {
        proc = spawn('cmd', ['/C', command], {
          cwd: cwd ?? process.cwd(),
          env: mergedEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
        });
      } else {
        proc = spawn('/bin/sh', ['-c', command], {
          cwd: cwd ?? process.cwd(),
          env: mergedEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
        });
      }
    }

    this.proc = proc;
    this._pid = proc.pid;
    this._status = 'running';
    this._startedAt = Date.now();
    this._exitedAt = undefined;

    // Set up timeout watchdog
    if (this.opts.timeoutMs) {
      this.timeoutHandle = setTimeout(() => {
        if (this._status === 'running') {
          this._status = 'timed_out';
          proc.kill('SIGKILL');
        }
      }, this.opts.timeoutMs);
    }

    // Wire stdout
    proc.stdout?.setEncoding('utf8');
    let stdoutRemainder = '';
    proc.stdout?.on('data', (chunk: string) => {
      const lines = (stdoutRemainder + chunk).split('\n');
      stdoutRemainder = lines.pop() ?? '';
      for (const line of lines) {
        this.appendLine('stdout', line);
        this.opts.onStdout?.(line, proc.pid ?? 0);
      }
    });
    proc.stdout?.on('end', () => {
      if (stdoutRemainder) {
        this.appendLine('stdout', stdoutRemainder);
        this.opts.onStdout?.(stdoutRemainder, proc.pid ?? 0);
        stdoutRemainder = '';
      }
    });

    // Wire stderr
    proc.stderr?.setEncoding('utf8');
    let stderrRemainder = '';
    proc.stderr?.on('data', (chunk: string) => {
      const lines = (stderrRemainder + chunk).split('\n');
      stderrRemainder = lines.pop() ?? '';
      for (const line of lines) {
        this.appendLine('stderr', line);
        this.opts.onStderr?.(line, proc.pid ?? 0);
      }
    });
    proc.stderr?.on('end', () => {
      if (stderrRemainder) {
        this.appendLine('stderr', stderrRemainder);
        this.opts.onStderr?.(stderrRemainder, proc.pid ?? 0);
        stderrRemainder = '';
      }
    });

    // Wire exit
    proc.on('exit', (code, signal) => {
      clearTimeout(this.timeoutHandle);
      this._exitCode = code;
      this._exitSignal = signal;
      this._exitedAt = Date.now();

      if (this._status === 'running') {
        this._status = 'exited';
      }

      this.opts.onExit?.(code, signal);
      this.emit('exit', { code, signal });

      // Notify waiters
      for (const resolve of this.exitWaiters.splice(0)) {
        resolve();
      }

      // Auto-restart logic
      if (
        this.opts.autoRestart &&
        this._status === 'exited' &&
        code !== 0
      ) {
        const maxRestarts = this.opts.maxRestarts ?? 3;
        if (this._restarts < maxRestarts) {
          this._restarts++;
          const delay = this.opts.restartDelayMs ?? 1000;
          setTimeout(() => this.start(), delay);
        } else {
          this._status = 'restart_limit';
          this.emit('restartLimit', { restarts: this._restarts });
        }
      }
    });

    this.emit('start', { pid: proc.pid });
  }

  /**
   * Kill the process with the given signal.
   * Default: SIGTERM. Force-kill: SIGKILL.
   */
  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    clearTimeout(this.timeoutHandle);
    if (this.proc && this._status === 'running') {
      this._status = 'killed';
      this.proc.kill(signal);
    }
  }

  /**
   * Send data to the process stdin.
   * Throws if the process is not running.
   */
  send(data: string): void {
    if (!this.proc || this._status !== 'running') {
      throw new Error(`ShellProcess "${this.name}": not running (status=${this._status})`);
    }
    this.proc.stdin?.write(data);
  }

  /** Close stdin (sends EOF). */
  closeStdin(): void {
    this.proc?.stdin?.end();
  }

  /**
   * Wait for the process to exit (any reason).
   * Resolves immediately if already exited.
   */
  wait(): Promise<void> {
    if (this._status !== 'running') return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.exitWaiters.push(resolve);
    });
  }

  // -------------------------------------------------------------------------
  // Output access
  // -------------------------------------------------------------------------

  /**
   * Return captured output lines.
   *
   * @param stream 'stdout' | 'stderr' | 'merged' (default: 'merged')
   * @param tail   If > 0, return only the last N lines.
   */
  read(stream: 'stdout' | 'stderr' | 'merged' = 'merged', tail = 0): ShellLine[] {
    let buf: ShellLine[];
    switch (stream) {
      case 'stdout': buf = this.stdoutBuf; break;
      case 'stderr': buf = this.stderrBuf; break;
      default:       buf = this.mergedBuf; break;
    }
    if (tail > 0 && buf.length > tail) {
      return buf.slice(buf.length - tail);
    }
    return [...buf];
  }

  /**
   * Return output as a single string (newline-joined).
   *
   * @param stream 'stdout' | 'stderr' | 'merged'
   * @param tail   If > 0, take only the last N lines.
   */
  readText(stream: 'stdout' | 'stderr' | 'merged' = 'merged', tail = 0): string {
    return this.read(stream, tail)
      .map((l) => l.line)
      .join('\n');
  }

  // -------------------------------------------------------------------------
  // Introspection
  // -------------------------------------------------------------------------

  get status(): ShellProcessStatus { return this._status; }
  get pid(): number | undefined { return this._pid; }
  get exitCode(): number | null { return this._exitCode; }
  get exitSignal(): string | null { return this._exitSignal; }
  get restarts(): number { return this._restarts; }
  get isRunning(): boolean { return this._status === 'running'; }

  snapshot(): ShellProcessSnapshot {
    return {
      name: this.name,
      status: this._status,
      pid: this._pid,
      exitCode: this._exitCode,
      exitSignal: this._exitSignal,
      startedAt: this._startedAt,
      exitedAt: this._exitedAt,
      restarts: this._restarts,
      stdoutLines: this.stdoutBuf.length,
      stderrLines: this.stderrBuf.length,
    };
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  private appendLine(stream: 'stdout' | 'stderr', line: string): void {
    const entry: ShellLine = {
      stream,
      line,
      seq: ++this._seq,
      timestamp: Date.now(),
    };

    const targetBuf = stream === 'stdout' ? this.stdoutBuf : this.stderrBuf;
    targetBuf.push(entry);
    this.mergedBuf.push(entry);

    // Trim ring buffers
    if (targetBuf.length > this.maxLines) {
      targetBuf.splice(0, targetBuf.length - this.maxLines);
    }
    if (this.mergedBuf.length > this.maxLines * 2) {
      this.mergedBuf.splice(0, this.mergedBuf.length - this.maxLines * 2);
    }

    this.emit('line', entry);
  }
}

// ---------------------------------------------------------------------------
// ShellManager — registry of named ShellProcess instances
// ---------------------------------------------------------------------------

/**
 * Registry for multiple long-running shell processes.
 * Processes are named for easy lookup, start/stop, and output access.
 *
 * @example
 * const mgr = new ShellManager({ defaultCwd: '/repo' });
 * await mgr.start('server', 'npm run dev', { timeoutMs: 60_000 });
 * await mgr.start('watcher', 'npx tsc --watch');
 * // ... later:
 * const log = mgr.read('server', 'stdout', 50);
 * await mgr.kill('server');
 */
export class ShellManager {
  private readonly procs = new Map<string, ShellProcess>();
  private readonly defaultCwd: string;

  constructor(opts: { defaultCwd?: string } = {}) {
    this.defaultCwd = opts.defaultCwd ?? process.cwd();
  }

  /**
   * Start a named process.
   *
   * If a process with the same name is already running, returns it unchanged
   * (idempotent).
   *
   * If a process with the same name has previously exited, creates a new one
   * and replaces the old registration.
   */
  start(
    name: string,
    command: string | string[],
    opts: Omit<ShellProcessOptions, 'command'> = {},
  ): ShellProcess {
    const existing = this.procs.get(name);
    if (existing?.isRunning) return existing;

    const proc = new ShellProcess(name, {
      command,
      cwd: opts.cwd ?? this.defaultCwd,
      ...opts,
    });

    proc.start();
    this.procs.set(name, proc);
    return proc;
  }

  /**
   * Kill a named process and wait for it to exit.
   * No-op if the process is not found or already exited.
   */
  async kill(name: string, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
    const proc = this.procs.get(name);
    if (!proc || !proc.isRunning) return;
    proc.kill(signal);
    await proc.wait();
  }

  /**
   * Kill ALL managed processes and wait for them to exit.
   */
  async killAll(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
    await Promise.all(
      Array.from(this.procs.values())
        .filter((p) => p.isRunning)
        .map((p) => {
          p.kill(signal);
          return p.wait();
        }),
    );
  }

  /**
   * Get a process by name.
   * Returns undefined if not registered.
   */
  get(name: string): ShellProcess | undefined {
    return this.procs.get(name);
  }

  /**
   * Convenience: read text output from a named process.
   */
  read(
    name: string,
    stream: 'stdout' | 'stderr' | 'merged' = 'merged',
    tail = 0,
  ): ShellLine[] {
    return this.procs.get(name)?.read(stream, tail) ?? [];
  }

  /**
   * Convenience: read text output from a named process.
   */
  readText(
    name: string,
    stream: 'stdout' | 'stderr' | 'merged' = 'merged',
    tail = 0,
  ): string {
    return this.procs.get(name)?.readText(stream, tail) ?? '';
  }

  /**
   * Wait for a named process to exit.
   * Resolves immediately if not running.
   */
  wait(name: string): Promise<void> {
    return this.procs.get(name)?.wait() ?? Promise.resolve();
  }

  /**
   * Send text to a process's stdin.
   */
  send(name: string, data: string): void {
    const proc = this.procs.get(name);
    if (!proc) throw new Error(`ShellManager: no process named "${name}"`);
    proc.send(data);
  }

  /** List all registered process names. */
  names(): string[] {
    return Array.from(this.procs.keys());
  }

  /** Snapshots of all registered processes. */
  snapshots(): ShellProcessSnapshot[] {
    return Array.from(this.procs.values()).map((p) => p.snapshot());
  }

  /** Count of currently running processes. */
  get runningCount(): number {
    return Array.from(this.procs.values()).filter((p) => p.isRunning).length;
  }
}
