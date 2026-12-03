#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const workspaces = process.argv.includes('--desktop')
  ? ['shared', 'llm']
  : ['shared', 'rag', 'llm', 'cli'];
for (const workspace of workspaces) {
  const npmCli = process.env.npm_execpath;
  execFileSync(npmCli ? process.execPath : 'npm',
    [...(npmCli ? [npmCli] : []), 'run', 'build', `--workspace=@pmk/${workspace}`],
    { cwd: root, stdio: 'inherit', shell: !npmCli && process.platform === 'win32' });
}
