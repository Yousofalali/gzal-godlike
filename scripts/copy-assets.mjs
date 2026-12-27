#!/usr/bin/env node
/**
 * Copy runtime assets (JSON schemas) into dist/ after tsup builds the CLI.
 * The built dist/cli.js resolves `schemas/loop-output.schema.json` relative to
 * itself for the `claude -p --json-schema` fallback.
 */

import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const srcSchemas = join(root, 'src', 'schemas');
const distSchemas = join(root, 'dist', 'schemas');

if (!existsSync(srcSchemas)) {
  console.error(`copy-assets: missing ${srcSchemas}`);
  process.exit(1);
}

mkdirSync(distSchemas, { recursive: true });
cpSync(srcSchemas, distSchemas, { recursive: true });
console.log(`copy-assets: copied ${srcSchemas} -> ${distSchemas}`);
