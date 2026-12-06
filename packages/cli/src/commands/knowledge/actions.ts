// The one description of `pmk knowledge <action>`, read by the dispatcher, the
// argument check, every usage message and `pmk knowledge --help`. Same table
// shape and argument rules as `pmk gateway`; handlers load only when run.
import type { FlagSpec, GatewayAction } from "../gateway/actions";

export const KNOWLEDGE_COMMAND = "pmk knowledge";

const NO_ARGS: FlagSpec = { kind: "flags" };

export const KNOWLEDGE_ACTIONS: readonly GatewayAction[] = [
  {
    name: "channel",
    summary: "which Slack channels incident threads are captured from",
    usage: [
      "channel add <channel id|message link> --project <project>",
      "channel remove <channel id|message link>",
      "channel list",
    ],
    note: "add first checks that the bot can read a thread there, and saves only if it can",
    args: {
      kind: "subcommands",
      subcommands: {
        add: { kind: "flags", values: ["--project"], positionals: 1 },
        remove: { kind: "flags", positionals: 1 },
        list: NO_ARGS,
      },
    },
    run: async (rest) => (await import("./handlers")).channelCmd(rest),
  },
  {
    name: "capture-thread",
    summary: "capture Slack threads by link, one result line per link",
    usage: ["capture-thread <link>... [--from <file>] [--project <project>]"],
    note: "--from reads one link per line (# starts a comment); --project adds an unlisted channel once the bot can read it",
    args: { kind: "flags", values: ["--from", "--project"], positionals: "any" },
    run: async (rest) => (await import("./handlers")).captureCmd(rest),
  },
  {
    name: "forget-thread",
    summary: "delete a captured thread",
    usage: ["forget-thread <link>"],
    args: { kind: "flags", positionals: 1 },
    run: async (rest) => (await import("./handlers")).forgetCmd(rest),
  },
];
