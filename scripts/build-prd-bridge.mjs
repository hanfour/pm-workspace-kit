#!/usr/bin/env node
import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const output = args.length === 2 && args[0] === '--out' ? resolve(args[1]) : join(root, 'packages/cli/dist/prd-resource');
if (args.length && !(args.length === 2 && args[0] === '--out')) throw new Error('Usage: node scripts/build-prd-bridge.mjs [--out directory]');
const outfile = join(output, 'prd-bridge.cjs');
await mkdir(output, { recursive: true });
await build({ entryPoints: [join(root, 'packages/cli/src/prd/bridge.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node22', logLevel: 'silent' });
const digest = createHash('sha256');
for (const name of ['types', 'format', 'files', 'storage', 'index', 'bridge']) {
  digest.update(await readFile(join(root, `packages/cli/src/prd/${name}.ts`)));
}
digest.update(await readFile(join(root, 'packages/shared/src/index.ts')));
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
await writeFile(join(output, 'manifest.json'), JSON.stringify({ protocolVersion: 1, pmkVersion: pkg.version, sourceSha256: digest.digest('hex'), bundleSha256: createHash('sha256').update(await readFile(outfile)).digest('hex') }, null, 2) + '\n');
process.stdout.write(`PRD bridge built: ${outfile}\n`);
