/**
 * gzal AI 1.0 — Observability barrel
 *
 * Three sub-modules:
 *   logger     — structured leveled JSON+pretty logger, rotation, singleton
 *   crash      — global uncaughtException/unhandledRejection handler + crash files
 *   changelog  — git log + session activity → markdown / ChangelogEntry[]
 *   bug-report — `gzal bug` collector: version+config+logs+crash+git → markdown file
 */

// Logger
export { Logger, getLogger, initLogger } from './logger.js';
export type { LogLevel, LogEntry, LoggerOptions } from './logger.js';

// Crash handler
export {
  installCrashHandler,
  writeCrashReport,
  setCrashSession,
  listCrashFiles,
  readCrashFile,
  _resetCrashHandler,
} from './crash.js';
export type { CrashContext, CrashHandlerOptions } from './crash.js';

// Changelog
export {
  generateChangelog,
  generateChangelogMarkdown,
  entriesToMarkdown,
} from './changelog.js';
export type {
  ChangeType,
  ChangelogEntry,
  ChangelogOptions,
} from './changelog.js';

// Bug report
export { generateBugReport, cmdBug } from './bug-report.js';
export type { BugReportOptions, BugReportData } from './bug-report.js';
