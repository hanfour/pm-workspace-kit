// The one description of `pmk gateway <action>`: the dispatcher, the argument
// check, every usage message and `pmk gateway --help` all read this table.
//
// Nothing is imported at module level. The root CLI loads this file to build
// its help text, and each handler's module is loaded only when that action runs.

/**
 * The arguments one command takes, checked before its handler runs.
 *
 * Only the tokens named in `flags` and `values` are flags; a `values` flag
 * takes the next token. Every other token is a positional, whatever it starts
 * with, because the handlers read positionals by index and accept any string
 * (an id or a scope may begin with `-`). `positionals` is the most allowed;
 * "any" is free text such as a search query.
 *
 * A bare `--` is a positional too, except where none is allowed: those
 * handlers look their flags up by name and never see it.
 */
export interface FlagSpec {
  kind: "flags";
  flags?: readonly string[];
  values?: readonly string[];
  positionals?: number | "any";
}

/**
 * An action whose first argument names a sub-action. A missing or unknown
 * sub-action goes to the handler, which lists or prints usage as before.
 */
export interface SubcommandSpec {
  kind: "subcommands";
  subcommands: Readonly<Record<string, ArgSpec>>;
}

export type ArgSpec = FlagSpec | SubcommandSpec;

export interface GatewayAction {
  name: string;
  summary: string;
  /** Usage lines, each starting with the action name (shown after `pmk gateway `). */
  usage: readonly string[];
  /** Extra line printed under the usage. */
  note?: string;
  args: ArgSpec;
  run: (rest: string[]) => void | Promise<void>;
}

const NO_ARGS: FlagSpec = { kind: "flags" };
const takes = (positionals: number): FlagSpec => ({ kind: "flags", positionals });
const FREE_TEXT: FlagSpec = { kind: "flags", positionals: "any" };

export const GATEWAY_ACTIONS: readonly GatewayAction[] = [
  {
    name: "init",
    summary: "set up Slack tokens and the mra workspace (interactive)",
    usage: ["init"],
    args: NO_ARGS,
    run: async () => (await import("./ops")).initCmd(),
  },
  {
    name: "start",
    summary: "run the bridge in the foreground",
    usage: ["start [--dry-run]"],
    args: { kind: "flags", flags: ["--dry-run"] },
    run: async (rest) => (await import("./ops")).startCmd(rest),
  },
  {
    name: "stop",
    summary: "stop the running gateway",
    usage: ["stop"],
    args: NO_ARGS,
    run: async () => (await import("./ops")).stopCmd(),
  },
  {
    name: "restart",
    summary: "restart the running gateway",
    usage: ["restart"],
    args: NO_ARGS,
    run: async () => (await import("./ops")).restartCmd(),
  },
  {
    name: "status",
    summary: "show whether the gateway is configured and running",
    usage: ["status [--json]"],
    args: { kind: "flags", flags: ["--json"] },
    run: async (rest) => (await import("./ops")).statusCmd(rest),
  },
  {
    name: "stats",
    summary: "per-user usage over the last N hours (default 168)",
    usage: ["stats [hours]"],
    args: { kind: "flags", positionals: 1 },
    run: async (rest) => (await import("./ops")).statsCmd(rest),
  },
  {
    name: "audit",
    summary: "roll up recent knowledge-loop activity (default 7 days)",
    usage: ["audit [--days N]"],
    args: { kind: "flags", values: ["--days"] },
    run: async (rest) => (await import("./ops")).auditCmd(rest),
  },
  {
    name: "doctor",
    summary: "pre-flight checks; read-only",
    usage: ["doctor [--json]"],
    args: { kind: "flags", flags: ["--json"] },
    run: async (rest) => (await import("./ops")).doctorCmd(rest),
  },
  {
    name: "audience",
    summary: "who gets which answer style",
    usage: [
      "audience list",
      "audience set <userId> <tech|pm|biz|sales|exec>",
      "audience unset <userId>",
      "audience set-channel <channelId> <tech|pm|biz|sales|exec>",
      "audience unset-channel <channelId>",
      "audience default <tech|pm|biz|sales|exec>",
      "audience example list [biz|pm]",
      "audience example add <biz|pm> <techForm> <targetForm...>",
      "audience example remove <biz|pm> <techForm>",
    ],
    args: {
      kind: "subcommands",
      subcommands: {
        list: NO_ARGS,
        set: takes(2),
        unset: takes(1),
        "set-channel": takes(2),
        "unset-channel": takes(1),
        default: takes(1),
        example: {
          kind: "subcommands",
          subcommands: { list: takes(1), add: FREE_TEXT, remove: takes(2) },
        },
      },
    },
    run: async (rest) => (await import("./audience")).audienceCmd(rest),
  },
  {
    name: "escalation",
    summary: "who is asked when the bot cannot answer",
    usage: [
      "escalation list",
      "escalation add <repo|default> <userId>",
      "escalation remove <repo|default> <userId>",
    ],
    args: {
      kind: "subcommands",
      subcommands: { list: NO_ARGS, add: takes(2), remove: takes(2) },
    },
    run: async (rest) => (await import("./escalation")).escalationCmd(rest),
  },
  {
    name: "atoms",
    summary: "review and search absorbed knowledge atoms",
    usage: [
      "atoms list [--all|--pending|--approved] [--scope <name>]",
      "atoms show <id-or-prefix>",
      "atoms search <query> [--scope <name>] [--limit N]",
      "atoms edit <id-or-prefix>",
      "atoms approve <id-or-prefix>",
      "atoms reject <id-or-prefix>",
      "atoms reindex [--scope <name>]",
      "atoms telemetry [--json] [--scope <name>]",
    ],
    args: {
      kind: "subcommands",
      subcommands: {
        list: { kind: "flags", flags: ["--all", "--pending", "--approved"], values: ["--scope"] },
        show: takes(1),
        search: { kind: "flags", values: ["--scope", "--limit"], positionals: "any" },
        edit: takes(1),
        approve: takes(1),
        reject: takes(1),
        reindex: { kind: "flags", values: ["--scope"] },
        telemetry: { kind: "flags", flags: ["--json"], values: ["--scope"] },
      },
    },
    run: async (rest) => (await import("./atoms")).atomsCmd(rest),
  },
  {
    name: "admin",
    summary: "manage who may use the Slack admin commands",
    usage: [
      "admin list",
      "admin add <userId>",
      "admin remove <userId>",
      "admin audit [N]   (last N entries from admin.log; default 20)",
    ],
    args: {
      kind: "subcommands",
      subcommands: { list: NO_ARGS, add: takes(1), remove: takes(1), audit: takes(1) },
    },
    run: async (rest) => (await import("./admin")).adminBootstrapCmd(rest),
  },
  {
    name: "demo",
    summary: "add or remove the demo atom used for a smoke test",
    usage: ["demo <seed|unseed>"],
    args: { kind: "subcommands", subcommands: { seed: NO_ARGS, unseed: NO_ARGS } },
    run: async (rest) => (await import("./ops")).demoCmd(rest),
  },
  {
    name: "install-service",
    summary: "write (or remove) the launchd service; macOS only",
    usage: ["install-service [--load] [--force]", "install-service --uninstall"],
    args: { kind: "flags", flags: ["--load", "--uninstall", "--force"] },
    run: async (rest) =>
      (await import("./service")).installServiceCmd({
        load: rest.includes("--load"),
        uninstall: rest.includes("--uninstall"),
        force: rest.includes("--force"),
      }),
  },
  {
    name: "deploy",
    summary: "build a release from a git ref and switch the service to it",
    usage: ["deploy <ref> [--repo <path>] [--no-activate]"],
    note: "<ref> is a branch, tag or full/short sha (forms like HEAD~1 are not accepted)",
    args: { kind: "flags", flags: ["--no-activate"], values: ["--repo"], positionals: 1 },
    run: async (rest) => (await import("./deploy")).deployCmd(rest),
  },
  {
    name: "activate",
    summary: "switch the service to a release that is already built",
    usage: ["activate <release>"],
    args: { kind: "flags", positionals: 1 },
    run: async (rest) => (await import("./deploy")).activateCmd(rest),
  },
  {
    name: "rollback",
    summary: "switch the service back to the previous release",
    usage: ["rollback"],
    args: NO_ARGS,
    run: async () => (await import("./deploy")).rollbackCmd(),
  },
];

const GATEWAY_COMMAND = "pmk gateway";

function findAction(name: string, table: readonly GatewayAction[]): GatewayAction | undefined {
  return table.find((a) => a.name === name);
}

function renderUsage(action: GatewayAction, command: string): string {
  const body =
    action.usage.length === 1
      ? `usage: ${command} ${action.usage[0]}`
      : ["usage:", ...action.usage.map((line) => `  ${command} ${line}`)].join("\n");
  return action.note ? `${body}\n${action.note}` : body;
}

/** The usage message of one action, as its handler prints it on a usage error. */
export function usageText(
  name: string,
  table: readonly GatewayAction[] = GATEWAY_ACTIONS,
  command = GATEWAY_COMMAND,
): string {
  const action = findAction(name, table);
  if (!action) throw new Error(`no ${command} action named '${name}'`);
  return renderUsage(action, command);
}

/** Every action with its summary, one per line, for `pmk gateway --help`. */
export function gatewayActionList(
  table: readonly GatewayAction[] = GATEWAY_ACTIONS,
  command = GATEWAY_COMMAND,
): string {
  const width = Math.max(...table.map((a) => a.name.length));
  return [
    "Actions:",
    ...table.map((a) => `  ${a.name.padEnd(width)}  ${a.summary}`),
    "",
    `Run \`${command} <action> --help\` for an action's usage.`,
  ].join("\n");
}

export type Invocation =
  | { kind: "help"; text: string }
  | { kind: "error"; message: string }
  | { kind: "run"; action: GatewayAction };

function wantsHelp(rest: readonly string[]): boolean {
  return rest.some((a) => a === "--help" || a === "-h");
}

function rejectedByFlags(spec: FlagSpec, rest: readonly string[]): string | undefined {
  const limit = spec.positionals === "any" ? Infinity : (spec.positionals ?? 0);
  let positionals = 0;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (spec.values?.includes(arg)) {
      if (++i >= rest.length) return `${arg} needs a value`;
    } else if (spec.flags?.includes(arg) || (arg === "--" && limit === 0)) {
      continue;
    } else if (++positionals > limit) {
      return `unexpected argument '${arg}'`;
    }
  }
  return undefined;
}

/** The first refused argument and the command path it was given to, if any. */
function firstRejected(
  spec: ArgSpec,
  rest: readonly string[],
  path: string,
): { path: string; reason: string } | undefined {
  if (spec.kind === "flags") {
    const reason = rejectedByFlags(spec, rest);
    return reason ? { path, reason } : undefined;
  }
  const [sub, ...args] = rest;
  if (sub === undefined || !Object.hasOwn(spec.subcommands, sub)) return undefined;
  return firstRejected(spec.subcommands[sub], args, `${path} ${sub}`);
}

/**
 * Decide what an invocation means without running it: show help, refuse it, or
 * hand it to the action. Missing required arguments stay the handler's call.
 */
export function resolveInvocation(
  name: string,
  rest: readonly string[],
  table: readonly GatewayAction[] = GATEWAY_ACTIONS,
  command = GATEWAY_COMMAND,
): Invocation {
  const action = findAction(name, table);
  if (!action) {
    return {
      kind: "error",
      message: `${command}: unknown action '${name}'. Actions: ${table.map((a) => a.name).join(", ")}.`,
    };
  }
  if (wantsHelp(rest)) return { kind: "help", text: `${action.summary}\n\n${renderUsage(action, command)}` };
  const rejected = firstRejected(action.args, rest, name);
  if (rejected) {
    return {
      kind: "error",
      message: `${command} ${rejected.path}: ${rejected.reason}. Run \`${command} ${name} --help\` for usage.`,
    };
  }
  return { kind: "run", action };
}
