import * as fs from "node:fs";
import { checkGatewayConfig, gatewayConfigPath, parseGatewayJson } from "../config";
import { GatewayConfigError } from "../config-error";
import { acquireAuthorizationLockSync, releaseAuthorizationLock } from "../authorization-lock";
import { isRecord, writeJsonFile } from "../json-store";

export interface ThreadChannel {
  channel: string;
  project: string;
}

export interface IdentifierPattern {
  kind: string;
  regex: RegExp;
}

/**
 * A part of the knowledge block that did not validate. `at` and `reason`
 * never quote the file; `detail` does (the rejected value, the RegExp
 * engine's message) and may hold a secret pasted into the wrong field.
 */
export interface ConfigProblem {
  /** The field's position, e.g. `knowledge.threadChannels[2].channel`. */
  at: string;
  reason: string;
  detail?: string;
}

export interface KnowledgeConfig {
  threadChannels: readonly ThreadChannel[];
  identifierPatterns: readonly IdentifierPattern[];
  problems: readonly ConfigProblem[];
}

/**
 * The one text of a problem. "position-only" for anything that may reach
 * Slack; "with-detail" only where the reader is on the host that holds the file.
 */
export function problemText(p: ConfigProblem, show: "position-only" | "with-detail"): string {
  const text = `${p.at} ${p.reason}`;
  return show === "with-detail" && p.detail !== undefined ? `${text}: ${p.detail}` : text;
}

function found(value: unknown): string {
  return value === undefined ? "missing" : JSON.stringify(value);
}

/** Public (C) or private (G) channel. DMs are never captured. */
const CHANNEL_ID_RE = /^[CG][A-Z0-9]{6,20}$/;

export function isThreadChannelId(value: string): boolean {
  return CHANNEL_ID_RE.test(value);
}

function parseThreadChannel(raw: unknown, at: string): ThreadChannel | ConfigProblem {
  if (!isRecord(raw)) return { at, reason: "is not an object", detail: found(raw) };
  const channel = typeof raw.channel === "string" ? raw.channel.trim() : "";
  const project = typeof raw.project === "string" ? raw.project.trim() : "";
  if (!isThreadChannelId(channel)) {
    return { at: `${at}.channel`, reason: "is not a channel id (C… or G…)", detail: found(raw.channel) };
  }
  if (!project) return { at: `${at}.project`, reason: "is not a project name", detail: found(raw.project) };
  return { channel, project };
}

function parseIdentifierPattern(raw: unknown, at: string): IdentifierPattern | ConfigProblem {
  if (!isRecord(raw)) return { at, reason: "is not an object", detail: found(raw) };
  const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
  if (!kind) return { at: `${at}.kind`, reason: "is not a kind name", detail: found(raw.kind) };
  const regex = { at: `${at}.regex`, reason: "is not a valid regular expression" };
  if (typeof raw.regex !== "string" || raw.regex === "") return { ...regex, detail: found(raw.regex) };
  try {
    return { kind, regex: new RegExp(raw.regex, "g") };
  } catch (err) {
    return { ...regex, detail: (err as Error).message };
  }
}

function typeName(v: unknown): string {
  return v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
}

function isProblem<T>(v: T | ConfigProblem): v is ConfigProblem {
  return isRecord(v) && typeof v.at === "string" && typeof v.reason === "string";
}

/** `at` must be a list when present; anything else is a problem, never an empty list. */
function partition<T extends object>(
  at: string,
  raw: unknown,
  parse: (v: unknown, at: string) => T | ConfigProblem,
): { valid: T[]; problems: ConfigProblem[]; rejected: unknown[]; notAList: boolean } {
  const valid: T[] = [];
  const problems: ConfigProblem[] = [];
  const rejected: unknown[] = [];
  if (raw !== undefined && !Array.isArray(raw)) {
    return { valid, problems: [{ at, reason: `is not a list (found ${typeName(raw)})` }], rejected, notAList: true };
  }
  (raw ?? []).forEach((entry: unknown, i: number) => {
    const parsed = parse(entry, `${at}[${i}]`);
    if (isProblem(parsed)) {
      problems.push(parsed);
      rejected.push(entry);
    } else {
      valid.push(parsed);
    }
  });
  return { valid, problems, rejected, notAList: false };
}

/** Validate the raw `knowledge` block of gateway.json. Called on every use. */
export function resolveKnowledgeConfig(raw: unknown): KnowledgeConfig {
  if (raw !== undefined && !isRecord(raw)) {
    return { threadChannels: [], identifierPatterns: [], problems: [{ at: "knowledge", reason: `is not an object (found ${typeName(raw)})` }] };
  }
  const block = raw ?? {};
  const channels = partition("knowledge.threadChannels", block.threadChannels, parseThreadChannel);
  const patterns = partition("knowledge.identifierPatterns", block.identifierPatterns, parseIdentifierPattern);
  return {
    threadChannels: channels.valid,
    identifierPatterns: patterns.valid,
    problems: [...channels.problems, ...patterns.problems],
  };
}

/**
 * Rewrite `knowledge.threadChannels` and nothing else.
 *
 * The file is parsed as plain JSON, never normalised, so fields this build
 * does not know and `{cmd}`/`{env}` secret references keep their values and
 * positions, and no secret is resolved. Entries that fail validation are kept
 * after the changed list so a typo stays visible to doctor rather than vanishing.
 * Runs under the authorization lock that `saveGatewayConfig` takes, so a
 * snapshot loaded before this write is refused when saved after it.
 */
/** A gateway.json this command will not change; the reason quotes no value, so it is the detail too. */
function unusable(reason: string): GatewayConfigError {
  return new GatewayConfigError(reason, reason);
}

export function updateThreadChannels(
  change: (current: readonly ThreadChannel[]) => readonly ThreadChannel[],
): readonly ThreadChannel[] {
  const lock = acquireAuthorizationLockSync();
  try {
    const file = gatewayConfigPath();
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`no gateway config at ${file}; run \`pmk gateway init\` first`);
      }
      throw err;
    }
    const doc = parseGatewayJson(text);
    checkGatewayConfig(doc);
    if (!isRecord(doc)) throw unusable(`${file} is not a JSON object; not changing it`);
    if (doc.knowledge !== undefined && !isRecord(doc.knowledge)) {
      throw unusable(`knowledge is not an object in ${file}; fix it by hand before changing channels`);
    }
    const knowledge = doc.knowledge ?? {};
    const current = partition("knowledge.threadChannels", knowledge.threadChannels, parseThreadChannel);
    if (current.notAList) {
      throw unusable(`knowledge.threadChannels is not a list in ${file}; fix it by hand before changing channels`);
    }
    const next = change(current.valid);
    writeJsonFile(
      file,
      { ...doc, knowledge: { ...knowledge, threadChannels: [...next, ...current.rejected] } },
      { mode: 0o600 },
    );
    return next;
  } finally {
    releaseAuthorizationLock(lock);
  }
}
