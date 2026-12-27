/**
 * gzal TUI public API.
 *
 * src/cli.ts imports runTui() and calls it with the provider + config.
 * Everything else is internal to the tui/ directory.
 *
 * Usage:
 *   import { runTui } from './tui/index.js';
 *   await runTui(config, deps);
 */

import React from 'react';
import { render } from 'ink';
import { App } from './App.js';
import type { TuiConfig, TuiDeps, TuiMessage } from './App.js';
import type { TokenUsage } from '../types.js';

export type { TuiConfig, TuiDeps, TuiMessage };

// ---------------------------------------------------------------------------
// runTui — the single exported function
// ---------------------------------------------------------------------------

export interface RunTuiOptions {
  config: TuiConfig;
  deps: TuiDeps;
  initialMessages?: TuiMessage[];
  initialUsage?: TokenUsage;
  /** If true, disable raw mode (useful in CI / test). Default: false. */
  noRawMode?: boolean;
}

/**
 * Mount the Cybernetic rem TUI and return a promise that resolves when
 * the user quits (Ctrl+C or deps.onQuit fires).
 *
 * This is the ONLY function cli.ts needs from the tui/ lane.
 */
export async function runTui(opts: RunTuiOptions): Promise<void> {
  const { config, deps, initialMessages, initialUsage, noRawMode = false } = opts;

  return new Promise<void>((resolve) => {
    // Wrap onQuit so we resolve the promise when the app exits
    const wrappedDeps: TuiDeps = {
      ...deps,
      onQuit: () => {
        deps.onQuit?.();
        resolve();
      },
    };

    const { unmount, waitUntilExit } = render(
      React.createElement(App, {
        config,
        deps: wrappedDeps,
        initialMessages,
        initialUsage,
      }),
      {
        // stdout: process.stdout is the default
        // exitOnCtrlC is handled inside App via useInput + useApp().exit()
        patchConsole: true,
      },
    );

    // Ink's waitUntilExit resolves when the app calls exit()
    waitUntilExit()
      .then(() => resolve())
      .catch(() => resolve());
  });
}

// Re-export theme utilities for any future plugin/extension that wants
// to render consistent Cybernetic rem styled panels.
export { COLORS, shmaghLine, REM_MARK, SPINNER_FRAMES, KEYBINDS } from './theme.js';
