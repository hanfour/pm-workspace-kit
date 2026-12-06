import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

export interface JsonReadDiagnostic {
  file: string;
  reason: "read" | "parse" | "schema";
  code?: string;
  backup?: string;
}

const diagnosed = new Map<string, { signature: string; at: number }>();

function diagnose(file: string, reason: JsonReadDiagnostic["reason"], error: unknown,
  report: (diagnostic: JsonReadDiagnostic) => void): void {
  const diagnostic: JsonReadDiagnostic = { file, reason };
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code) diagnostic.code = code;
  let signature = `${reason}:${code}`;
  try {
    const stat = fs.statSync(file);
    signature += `:${stat.mtimeMs}:${stat.size}`;
  } catch { /* unreadable metadata is itself covered by the diagnostic */ }
  const previous = diagnosed.get(file);
  if (previous?.signature === signature && Date.now() - previous.at < 60_000) return;
  if (reason !== "read" && previous?.signature !== signature) {
    try {
      const backup = `${file}.corrupt-${randomUUID()}`;
      fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(backup, 0o600);
      diagnostic.backup = backup;
    } catch { /* report the failure even when a backup cannot be written */ }
  }
  if (diagnosed.size >= 512) diagnosed.delete(diagnosed.keys().next().value!);
  diagnosed.set(file, { signature, at: Date.now() });
  try { report(diagnostic); } catch { /* diagnostics must not crash the daemon */ }
}

/**
 * Single-document JSON persistence helpers shared by the gateway's
 * read-modify-write state files (session-store's session.json /
 * meta.json / escalation markers, etc.).
 *
 * Before this module each loader hand-rolled
 * `JSON.parse(fs.readFileSync(...)) as T` with inconsistent
 * corrupt-tolerance (some threw, some returned undefined) and zero
 * shape validation — directly the "never trust file content" gap the
 * review flagged. `readJsonFile` centralises both: a missing,
 * unreadable, unparseable, or shape-invalid file returns `undefined`, so
 * one bad file cannot crash the daemon. Missing files are quiet; other
 * failures are diagnosed and corrupt documents are preserved before reuse.
 *
 * This module is deliberately storage-only: it takes absolute paths and
 * knows nothing about gateway layout, so it stays trivially testable and
 * reusable.
 */

/**
 * Read + parse + validate a single JSON document. Returns `undefined`
 * when the file is missing, unreadable, not valid JSON, or fails
 * `validate`. The `validate` guard is what makes the return type sound:
 * callers get a `T` they can trust, not a blind `as T` cast.
 */
export function readJsonFile<T>(
  file: string,
  validate: (value: unknown) => value is T,
  onDiagnostic: (diagnostic: JsonReadDiagnostic) => void = (d) =>
    console.warn(`[pmk] JSON state ${d.reason} failed: ${d.file}${d.code ? ` (${d.code})` : ""}${d.backup ? `; preserved ${d.backup}` : ""}`),
): T | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") diagnose(file, "read", error, onDiagnostic);
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    diagnose(file, "parse", error, onDiagnostic);
    return undefined;
  }
  try { if (validate(parsed)) return parsed; } catch { /* invalid shape */ }
  diagnose(file, "schema", undefined, onDiagnostic);
  return undefined;
}

/**
 * Write a JSON document atomically, creating parent directories as needed.
 * Matches the pre-existing on-disk format exactly: 2-space indent, no
 * trailing newline. `mode` (e.g. 0o600 for secrets) is applied to the temp
 * file before it is published, so the document is never briefly world-readable.
 *
 * Atomic because a plain `writeFileSync` truncates the target in place: a
 * process killed mid-write (SIGKILL, power loss, a launchd restart) leaves a
 * half-written document, and `readJsonFile` then collapses it to `undefined` —
 * the state is silently gone rather than loudly broken. Every caller here is
 * daemon state that outlives a single run (session.json, meta.json, escalation
 * markers, run-state.json).
 *
 * Mechanics: write a sibling temp file in the SAME directory (rename is only
 * atomic within one filesystem), fsync it so the bytes are durable before they
 * become reachable, then rename over the target. A reader either sees the whole
 * old document or the whole new one. Mirrors `writeOfferAtomic` in
 * review-approval.ts, which already held this bar.
 */
export function writeJsonFile(
  file: string,
  value: unknown,
  opts: { mode?: number } = {},
): void {
  publishJson(file, value, opts, (tmp) => fs.renameSync(tmp, file));
}

/**
 * Create a JSON document only if none exists, atomically: the same durable
 * temp file as writeJsonFile, published by a hard link, which fails with
 * EEXIST instead of replacing. A crash before the link leaves no document; a
 * crash after it leaves a whole one. Returns false when the document existed.
 */
export function createJsonFile(
  file: string,
  value: unknown,
  opts: { mode?: number } = {},
): boolean {
  try {
    publishJson(file, value, opts, (tmp) => fs.linkSync(tmp, file));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

function publishJson(
  file: string,
  value: unknown,
  opts: { mode?: number },
  publish: (tmp: string) => void,
): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const json = JSON.stringify(value, null, 2);
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`,
  );
  try {
    // "wx" — never clobber a temp name; the pid+random suffix makes a
    // collision a genuine bug rather than something to silently overwrite.
    const fd = fs.openSync(tmp, "wx", opts.mode);
    try {
      fs.writeFileSync(fd, json, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // openSync's mode is subject to umask; re-assert it so a restrictive
    // request (0o600 for secrets) is exact rather than best-effort.
    if (opts.mode !== undefined) fs.chmodSync(tmp, opts.mode);
    publish(tmp);
  } finally {
    // After a rename the temp name is gone; after a link it is a second name
    // for the published document. Either way the target is what remains.
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* temp already gone or undeletable — nothing further to do */
    }
  }
}

/** Narrow an unknown to a plain (non-array, non-null) object. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
