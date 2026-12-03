import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

// Installed before loading the candidate. No model process or socket may start.
export function installOfflineGuard({ allowReadback = true } = {}) {
  const restores = [];
  const replace = (object, key, replacement) => {
    const original = object[key];
    object[key] = replacement;
    restores.push(() => { object[key] = original; });
    return original;
  };
  const denied = () => { throw Error('offline replay forbids network or model subprocess'); };
  for (const [object, keys] of [[net, ['connect', 'createConnection']], [net.Socket.prototype, ['connect']],
    [http, ['request', 'get']], [https, ['request', 'get']], [childProcess, ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'fork']]]) {
    for (const key of keys) replace(object, key, denied);
  }
  replace(globalThis, 'fetch', denied);
  const readback = fileURLToPath(new URL('./continuity-readback.mjs', import.meta.url));
  const originalExec = replace(childProcess, 'execFileSync', (binary, args, options) => {
    if (!allowReadback || binary !== process.execPath || args.length !== 4 || args[0] !== '--import' || args[2] !== readback) return denied();
    return originalExec(binary, args, options);
  });
  // Prove no hidden dependency on the old temporary capture or native helper.
  for (const key of ['readFileSync', 'openSync', 'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'realpathSync']) {
    const original = fs[key];
    const guarded = function (target, ...args) {
      const value = target instanceof URL ? fileURLToPath(target) : String(target);
      if (/^\/(?:private\/)?tmp\/pmk-continuity(?:-|\/)/.test(value) || /\/(?:codex-chat\.mjs|transport\.json)$/.test(value)) {
        throw Error('forbidden historical temporary/native transport read: ' + value);
      }
      return original.call(this, target, ...args);
    };
    Object.assign(guarded, original);
    replace(fs, key, guarded);
  }
  syncBuiltinESMExports();
  return () => { restores.reverse().forEach(restore => restore()); syncBuiltinESMExports(); };
}
