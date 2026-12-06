import * as fs from "node:fs";
import { gatewayConfigPath, GATEWAY_CONFIG_VERSION } from "../config";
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

export interface KnowledgeConfig {
  threadChannels: readonly ThreadChannel[];
  identifierPatterns: readonly IdentifierPattern[];
  /** One line per entry that did not validate, naming the entry and why. */
  problems: readonly string[];
}

/** Public (C) or private (G) channel. DMs are never captured. */
const CHANNEL_ID_RE = /^[CG][A-Z0-9]{6,20}$/;

export function isThreadChannelId(value: string): boolean {
  return CHANNEL_ID_RE.test(value);
}

function parseThreadChannel(raw: unknown): ThreadChannel | string {
  if (!isRecord(raw)) return `threadChannels entry ${JSON.stringify(raw)} is not an object`;
  const channel = typeof raw.channel === "string" ? raw.channel.trim() : "";
  const project = typeof raw.project === "string" ? raw.project.trim() : "";
  if (!isThreadChannelId(channel)) {
    return `threadChannels entry ${JSON.stringify(raw.channel)} is not a channel id (C… or G…)`;
  }
  if (!project) return `threadChannels entry ${channel} has no project name`;
  return { channel, project };
}

function parseIdentifierPattern(raw: unknown): IdentifierPattern | string {
  if (!isRecord(raw)) return `identifierPatterns entry ${JSON.stringify(raw)} is not an object`;
  const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
  if (!kind) return `identifierPatterns entry ${JSON.stringify(raw)} has no kind`;
  if (typeof raw.regex !== "string" || raw.regex === "") {
    return `identifierPatterns entry ${kind} has no regex`;
  }
  try {
    return { kind, regex: new RegExp(raw.regex, "g") };
  } catch (err) {
    return `identifierPatterns entry ${kind} has an invalid regex: ${(err as Error).message}`;
  }
}

function partition<T>(raw: unknown, parse: (v: unknown) => T | string): { valid: T[]; problems: string[]; rejected: unknown[] } {
  const valid: T[] = [];
  const problems: string[] = [];
  const rejected: unknown[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    const parsed = parse(entry);
    if (typeof parsed === "string") {
      problems.push(parsed);
      rejected.push(entry);
    } else {
      valid.push(parsed);
    }
  }
  return { valid, problems, rejected };
}

/** Validate the raw `knowledge` block of gateway.json. Called on every use. */
export function resolveKnowledgeConfig(raw: unknown): KnowledgeConfig {
  const block = isRecord(raw) ? raw : {};
  const channels = partition(block.threadChannels, parseThreadChannel);
  const patterns = partition(block.identifierPatterns, parseIdentifierPattern);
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
    const doc: unknown = JSON.parse(text);
    if (!isRecord(doc) || doc.version !== GATEWAY_CONFIG_VERSION) {
      throw new Error(`${file} is not a version ${GATEWAY_CONFIG_VERSION} gateway config; not changing it`);
    }
    const knowledge = isRecord(doc.knowledge) ? doc.knowledge : {};
    const current = partition(knowledge.threadChannels, parseThreadChannel);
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
