/**
 * gzal plugin system.
 * Scans ~/.gzal/plugins/ at startup, dynamic-imports each module,
 * validates against GzalPlugin interface, and merges contributions into
 * the running config (tools, CLI commands, providers, lifecycle hooks).
 *
 * Plugins are opted-in via config.plugins:[...] — a missing entry means
 * the file is scanned but never loaded. An empty plugins array = load all
 * discovered plugins.
 *
 * Plugin contract: every plugin module must export a default GzalPlugin.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { homedir } from 'node:os';
import type { Tool, ToolDefinition, ProviderConfig, Provider } from './types.js';
import type { GzalConfig } from './config.js';

// ---------------------------------------------------------------------------
// GzalPlugin interface — the public contract every plugin must satisfy
// ---------------------------------------------------------------------------

/**
 * A single CLI command contributed by a plugin.
 */
export interface PluginCommand {
  /** The command name as typed after `gzal` (e.g. "scan"). */
  name: string;
  /** One-line description shown in `gzal help`. */
  description: string;
  /**
   * Execute the command.
   * @param args  Positional arguments after the command name.
   * @param flags CLI flags map (same shape as main CLI ParsedArgs.flags).
   * @param config Merged, resolved GzalConfig at invocation time.
   * @param cwd  Resolved working directory.
   */
  execute(
    args: string[],
    flags: Map<string, string | boolean>,
    config: GzalConfig,
    cwd: string,
  ): Promise<void>;
}

/**
 * A provider factory registered by a plugin.
 * When the user sets `provider.provider` to the plugin's providerType, this
 * factory is called instead of the built-in createProvider switch.
 */
export interface PluginProviderFactory {
  /** Must match the string the user sets in config provider.provider. */
  providerType: string;
  /**
   * Instantiate a Provider from the given config.
   * The plugin owns key-fetching, validation, and error messages.
   */
  create(config: ProviderConfig): Provider;
}

/**
 * Lifecycle hooks a plugin can attach to.
 * All hooks are fire-and-forget from the host's perspective (errors are caught
 * and logged, never propagated — hooks must not crash gzal).
 */
export interface PluginHooks {
  /** Called once after all plugins have loaded. */
  onStartup?(config: GzalConfig): Promise<void>;

  /** Called immediately before the orchestrator loop begins a task. */
  onTaskStart?(task: string, config: GzalConfig, cwd: string): Promise<void>;

  /**
   * Called after the orchestrator loop finishes (any exit status).
   * Receives the final loop output as a plain object subset.
   */
  onTaskEnd?(result: {
    status: 'complete' | 'running' | 'error' | 'max_iterations';
    iterations: number;
    model: string;
  }): Promise<void>;

  /** Called before each tool execution (not called for subprocess fallback). */
  onToolCall?(toolName: string, input: Record<string, unknown>): Promise<void>;

  /** Called after each tool execution with the raw result content. */
  onToolResult?(toolName: string, content: string, isError: boolean): Promise<void>;
}

/**
 * A gzal plugin module's default export.
 *
 * @example
 * // ~/.gzal/plugins/my-plugin.js
 * const plugin = {
 *   name: 'my-plugin',
 *   version: '1.0.0',
 *   tools: [myTool],
 *   commands: [myCommand],
 *   hooks: { onStartup: async (cfg) => { ... } },
 * };
 * export default plugin;
 */
export interface GzalPlugin {
  /** Unique plugin identifier. Must match the name in config.plugins (if listed). */
  name: string;
  /** Semver string for diagnostics and future compat checks. */
  version?: string;
  /**
   * Additional Tool implementations to register in the tool registry.
   * Names must not collide with core tools (bash, read_file, write_file,
   * edit_file, glob, grep). Collisions are logged and the plugin tool is skipped.
   */
  tools?: Tool[];
  /**
   * ToolDefinition-only stubs — for plugins that want to expose tool
   * definitions to the model without providing a local executor (e.g. remote
   * tools handled by an external executor). These are merged into the
   * provider's tool list but will return an error when executed locally.
   */
  toolDefinitions?: ToolDefinition[];
  /** CLI commands contributed by this plugin. */
  commands?: PluginCommand[];
  /** Additional provider factories. */
  providers?: PluginProviderFactory[];
  /** Lifecycle hooks. */
  hooks?: PluginHooks;
}

// ---------------------------------------------------------------------------
// PluginRegistry — the runtime container
// ---------------------------------------------------------------------------

/**
 * Holds all loaded, validated plugins and exposes the merged surfaces.
 */
export class PluginRegistry {
  private readonly _plugins: GzalPlugin[] = [];
  private readonly _commands = new Map<string, PluginCommand>();
  private readonly _providerFactories = new Map<string, PluginProviderFactory>();
  private readonly _tools: Tool[] = [];
  private readonly _toolDefinitions: ToolDefinition[] = [];

  // -------------------------------------------------------------------------
  // Registration
  // -------------------------------------------------------------------------

  /** Register a validated plugin. Called by loadPlugins(). */
  register(plugin: GzalPlugin): void {
    this._plugins.push(plugin);

    // Merge tools — skip core-name collisions
    const CORE_NAMES = new Set(['bash', 'read_file', 'write_file', 'edit_file', 'glob', 'grep']);
    for (const tool of plugin.tools ?? []) {
      if (CORE_NAMES.has(tool.name)) {
        process.stderr.write(
          `[gzal:plugins] ${plugin.name}: tool "${tool.name}" collides with a core tool — skipped.\n`,
        );
        continue;
      }
      if (this._tools.some((t) => t.name === tool.name)) {
        process.stderr.write(
          `[gzal:plugins] ${plugin.name}: tool "${tool.name}" already registered — skipped.\n`,
        );
        continue;
      }
      this._tools.push(tool);
    }

    // Merge toolDefinitions
    for (const def of plugin.toolDefinitions ?? []) {
      this._toolDefinitions.push(def);
    }

    // Merge commands — last registered wins (allows override plugins)
    for (const cmd of plugin.commands ?? []) {
      if (this._commands.has(cmd.name)) {
        process.stderr.write(
          `[gzal:plugins] ${plugin.name}: command "${cmd.name}" already registered — overwriting.\n`,
        );
      }
      this._commands.set(cmd.name, cmd);
    }

    // Merge provider factories
    for (const factory of plugin.providers ?? []) {
      if (this._providerFactories.has(factory.providerType)) {
        process.stderr.write(
          `[gzal:plugins] ${plugin.name}: provider type "${factory.providerType}" already registered — overwriting.\n`,
        );
      }
      this._providerFactories.set(factory.providerType, factory);
    }
  }

  // -------------------------------------------------------------------------
  // Accessors
  // -------------------------------------------------------------------------

  /** All loaded plugin descriptors. */
  get plugins(): readonly GzalPlugin[] {
    return this._plugins;
  }

  /** All tool implementations contributed by plugins. */
  get tools(): readonly Tool[] {
    return this._tools;
  }

  /** All tool definitions (no-executor stubs) contributed by plugins. */
  get toolDefinitions(): readonly ToolDefinition[] {
    return this._toolDefinitions;
  }

  /** All CLI commands contributed by plugins. */
  get commands(): ReadonlyMap<string, PluginCommand> {
    return this._commands;
  }

  /** All provider factories contributed by plugins. */
  get providerFactories(): ReadonlyMap<string, PluginProviderFactory> {
    return this._providerFactories;
  }

  // -------------------------------------------------------------------------
  // Hook dispatch helpers (safe — never throws to caller)
  // -------------------------------------------------------------------------

  async fireStartup(config: GzalConfig): Promise<void> {
    for (const plugin of this._plugins) {
      try {
        await plugin.hooks?.onStartup?.(config);
      } catch (err) {
        process.stderr.write(
          `[gzal:plugins] ${plugin.name} onStartup error: ${String(err)}\n`,
        );
      }
    }
  }

  async fireTaskStart(task: string, config: GzalConfig, cwd: string): Promise<void> {
    for (const plugin of this._plugins) {
      try {
        await plugin.hooks?.onTaskStart?.(task, config, cwd);
      } catch (err) {
        process.stderr.write(
          `[gzal:plugins] ${plugin.name} onTaskStart error: ${String(err)}\n`,
        );
      }
    }
  }

  async fireTaskEnd(result: {
    status: 'complete' | 'running' | 'error' | 'max_iterations';
    iterations: number;
    model: string;
  }): Promise<void> {
    for (const plugin of this._plugins) {
      try {
        await plugin.hooks?.onTaskEnd?.(result);
      } catch (err) {
        process.stderr.write(
          `[gzal:plugins] ${plugin.name} onTaskEnd error: ${String(err)}\n`,
        );
      }
    }
  }

  async fireToolCall(toolName: string, input: Record<string, unknown>): Promise<void> {
    for (const plugin of this._plugins) {
      try {
        await plugin.hooks?.onToolCall?.(toolName, input);
      } catch (err) {
        process.stderr.write(
          `[gzal:plugins] ${plugin.name} onToolCall error: ${String(err)}\n`,
        );
      }
    }
  }

  async fireToolResult(toolName: string, content: string, isError: boolean): Promise<void> {
    for (const plugin of this._plugins) {
      try {
        await plugin.hooks?.onToolResult?.(toolName, content, isError);
      } catch (err) {
        process.stderr.write(
          `[gzal:plugins] ${plugin.name} onToolResult error: ${String(err)}\n`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Plugin directory resolution
// ---------------------------------------------------------------------------

/** Default plugin directory: ~/.gzal/plugins/ */
export function defaultPluginDir(): string {
  return join(homedir(), '.gzal', 'plugins');
}

/**
 * Discover plugin entry-point files in a directory.
 * Accepts: .js, .mjs, .cjs files.
 * Skips directories, dotfiles, non-module extensions.
 */
export function discoverPluginFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  return entries
    .filter((name) => {
      if (name.startsWith('.')) return false;
      return /\.(js|mjs|cjs)$/.test(name);
    })
    .map((name) => resolve(dir, name))
    .sort();
}

// ---------------------------------------------------------------------------
// Plugin validator
// ---------------------------------------------------------------------------

function isValidPlugin(candidate: unknown): candidate is GzalPlugin {
  if (!candidate || typeof candidate !== 'object') return false;
  const p = candidate as Record<string, unknown>;
  if (typeof p['name'] !== 'string' || !p['name']) return false;
  return true;
}

// ---------------------------------------------------------------------------
// loadPlugins — the main entry point
// ---------------------------------------------------------------------------

/**
 * Scan ~/.gzal/plugins/ (or a custom dir from config), import each eligible
 * file, validate the exported plugin, and register it in a new PluginRegistry.
 *
 * @param config Resolved GzalConfig. Uses config.plugins to filter which
 *               plugins to load. If config.plugins is undefined or empty,
 *               ALL discovered plugins are loaded.
 * @param pluginDir Override directory (defaults to ~/.gzal/plugins/).
 * @returns A fully-populated PluginRegistry.
 */
export async function loadPlugins(
  config: GzalConfig,
  pluginDir?: string,
): Promise<PluginRegistry> {
  const registry = new PluginRegistry();
  const dir = pluginDir ?? defaultPluginDir();
  const files = discoverPluginFiles(dir);

  if (files.length === 0) return registry;

  // config.plugins is the allowlist (undefined / empty = load all)
  const allowlist: string[] | undefined = (config as GzalConfig & { plugins?: string[] }).plugins;
  const hasAllowlist = Array.isArray(allowlist) && allowlist.length > 0;

  const verbose = config.verbose;

  for (const file of files) {
    const pluginName = basename(file).replace(/\.(js|mjs|cjs)$/, '');

    // Filter by allowlist
    if (hasAllowlist && !allowlist!.includes(pluginName)) {
      if (verbose) {
        process.stderr.write(
          `[gzal:plugins] ${pluginName}: not in config.plugins allowlist — skipped.\n`,
        );
      }
      continue;
    }

    let mod: unknown;
    try {
      // Dynamic import — works with ESM and CJS modules (NodeNext resolution)
      mod = await import(file);
    } catch (err) {
      process.stderr.write(
        `[gzal:plugins] Failed to import "${file}": ${String(err)}\n`,
      );
      continue;
    }

    // Unwrap default export (handles ESM default and CJS module.exports)
    const exported = (mod as Record<string, unknown>)['default'] ?? mod;

    if (!isValidPlugin(exported)) {
      process.stderr.write(
        `[gzal:plugins] "${file}" does not export a valid GzalPlugin (missing name string). Skipped.\n`,
      );
      continue;
    }

    registry.register(exported);

    if (verbose) {
      const toolCount = exported.tools?.length ?? 0;
      const cmdCount = exported.commands?.length ?? 0;
      const provCount = exported.providers?.length ?? 0;
      process.stderr.write(
        `[gzal:plugins] Loaded "${exported.name}"${exported.version ? ` v${exported.version}` : ''} — tools:${toolCount} commands:${cmdCount} providers:${provCount}\n`,
      );
    }
  }

  return registry;
}

// ---------------------------------------------------------------------------
// Singleton registry (module-level — shared across cli.ts and orchestrator.ts)
// ---------------------------------------------------------------------------

let _globalRegistry: PluginRegistry | null = null;

/**
 * Get the global plugin registry, loading it if not yet initialized.
 * Calling this multiple times returns the same registry after the first load.
 *
 * This is the ONLY path cli.ts (and any future orchestrator integration)
 * should use to access the registry — it guarantees a single load per process.
 */
export async function getPluginRegistry(
  config: GzalConfig,
  pluginDir?: string,
): Promise<PluginRegistry> {
  if (_globalRegistry) return _globalRegistry;
  _globalRegistry = await loadPlugins(config, pluginDir);
  await _globalRegistry.fireStartup(config);
  return _globalRegistry;
}

/**
 * Reset the global registry. Intended for tests only.
 */
export function resetPluginRegistry(): void {
  _globalRegistry = null;
}
