import * as fs from "node:fs";
import { println } from "../../io";
import { cliActor } from "../../gateway/admin-log";
import { loadGatewayConfig } from "../../gateway/config";
import {
  addChannel,
  captureLinks,
  forgetLink,
  listChannels,
  parseLinkFile,
  removeChannel,
  type KnowledgeOpsDeps,
  type OpResult,
} from "../../gateway/knowledge-threads/operations";
import { createKnowledgeWebClient } from "../../gateway/knowledge-threads/slack-api";
import { usageText } from "../gateway/actions";
import { KNOWLEDGE_ACTIONS, KNOWLEDGE_COMMAND } from "./actions";

export interface KnowledgeCliIo {
  print: (line: string) => void;
  /** Mark the run failed (exit 1) without ending the process. */
  fail: () => void;
  ops: () => KnowledgeOpsDeps;
}

function defaultIo(): KnowledgeCliIo {
  return {
    print: println,
    fail: () => { process.exitCode = 1; },
    ops: () => {
      const token = loadGatewayConfig().slack.botToken;
      if (!token) throw new Error("no Slack bot token in ~/.pmk/gateway.json; run `pmk gateway init` first");
      return { client: createKnowledgeWebClient(token), surface: "cli", actor: cliActor() };
    },
  };
}

/** Split argv into positionals and the values of the named value flags. */
function parseArgs(rest: readonly string[], valueFlags: readonly string[]): { positionals: string[]; values: Map<string, string> } {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    if (valueFlags.includes(rest[i]) && i + 1 < rest.length) values.set(rest[i], rest[++i]);
    else positionals.push(rest[i]);
  }
  return { positionals, values };
}

function usage(io: KnowledgeCliIo, action: string): void {
  io.print(usageText(action, KNOWLEDGE_ACTIONS, KNOWLEDGE_COMMAND));
  io.fail();
}

function report(io: KnowledgeCliIo, result: OpResult): void {
  io.print(result.text);
  if (!result.ok) io.fail();
}

export async function channelCmd(rest: string[], io: KnowledgeCliIo = defaultIo()): Promise<void> {
  const [sub, ...args] = rest;
  const { positionals, values } = parseArgs(args, ["--project"]);
  switch (sub) {
    case "add": {
      const project = values.get("--project");
      if (positionals.length !== 1 || !project) return usage(io, "channel");
      return report(io, await addChannel(io.ops(), positionals[0], project));
    }
    case "remove":
      if (positionals.length !== 1) return usage(io, "channel");
      return report(io, await removeChannel(io.ops(), positionals[0]));
    case "list":
      return report(io, listChannels(io.ops()));
    default:
      return usage(io, "channel");
  }
}

export async function captureCmd(rest: string[], io: KnowledgeCliIo = defaultIo()): Promise<void> {
  const { positionals, values } = parseArgs(rest, ["--from", "--project"]);
  const links = [...positionals];
  const from = values.get("--from");
  if (from) {
    let text: string;
    try {
      text = fs.readFileSync(from, "utf8");
    } catch (err) {
      io.print(`cannot read ${from}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
      return io.fail();
    }
    links.push(...parseLinkFile(text));
  }
  if (links.length === 0) return usage(io, "capture-thread");
  const result = await captureLinks(io.ops(), links, values.get("--project"));
  for (const line of result.lines) io.print(line);
  if (links.length > 1) io.print(`${links.length - result.failed} captured, ${result.failed} blocked`);
  if (result.failed > 0) io.fail();
}

export async function forgetCmd(rest: string[], io: KnowledgeCliIo = defaultIo()): Promise<void> {
  if (rest.length !== 1) return usage(io, "forget-thread");
  report(io, await forgetLink(io.ops(), rest[0]));
}
