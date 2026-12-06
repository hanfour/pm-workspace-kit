#!/usr/bin/env node
import { Command } from "commander";
import * as dotenv from "dotenv";
import pkg from "../package.json";
import { recordFirstRun } from "./run-markers";
import { gatewayActionList } from "./commands/gateway/actions";
import { KNOWLEDGE_ACTIONS, KNOWLEDGE_COMMAND } from "./commands/knowledge/actions";
// Each command's module is loaded when that command runs, not at startup:
// importing all of them (the Claude Agent SDK among them) made every `pmk`
// invocation, `--help` included, pay for code it would never execute.

dotenv.config({ quiet: true });
// P4: stamp the first-ever pmk run (write-if-absent, failure-isolated).
recordFirstRun();

const program = new Command();

// Required for `gateway` subcommand's passThroughOptions — without
// enablePositionalOptions on the root program, commander throws at
// init time. This makes commander treat first-positional as the
// command boundary, so flags after `gateway <action>` go to the
// subcommand's handler instead of being parsed at root.
program.enablePositionalOptions();

program
  .name("pmk")
  .description(
    "pmk — pm-workspace-kit command-line interface.\n" +
      "Verbs: propose / ingest / apply / discuss / ask / debug / index / resume / worktree / tdd / explore / case / gateway.",
  )
  .version(pkg.version);

program
  .command("propose [topic]")
  .description(
    "PRD authoring → markdown file in docs/prds/. Defaults to interactive interview; pass --from / --paste / pipe stdin for one-shot drafting.",
  )
  .option("-f, --from <file>", "draft from a spec file (one-shot, no REPL)")
  .option("-p, --paste", "draft from pasted multi-line input; Ctrl-D to send")
  .option(
    "-i, --interview",
    "force interactive interview even if stdin is piped",
  )
  .action(
    async (
      topic: string | undefined,
      opts: { from?: string; paste?: boolean; interview?: boolean },
    ) => {
      (await import("./commands/propose")).proposeCommand(topic, opts);
    },
  );

program
  .command("ingest <target>")
  .description(
    "Load context: a file path, OR `mra:<repo>` / `mra:repo1,repo2` / `mra:--all` to pull PKB from a multi-repo-agent workspace.",
  )
  .action(async (target: string) => {
    (await import("./commands/ingest")).ingestCommand(target);
  });

program
  .command("explore <repo>")
  .description(
    "Delegate deep code exploration to mra (multi-repo-agent). Spawns `mra <repo> --with-deps`; auto-parks on exit.",
  )
  .action(async (repo: string) => {
    (await import("./commands/explore")).exploreCommand(repo);
  });

program
  .command("gateway <action> [args...]")
  .description(
    "Run a Slack/LINE bridge so other PMs and stakeholders can chat with pmk via the messengers they already use.",
  )
  .addHelpText("after", `\n${gatewayActionList()}`)
  // Each action checks its own arguments (see commands/gateway/actions.ts),
  // `--help` included. Without .allowUnknownOption + .passThroughOptions
  // commander would reject every --flag after the action name, forcing users
  // to type `pmk gateway atoms list -- --pending`.
  .allowUnknownOption()
  .passThroughOptions()
  .action(async (action: string, rest: string[]) => {
    await (await import("./commands/gateway")).gatewayCommand(action, rest);
  });

program
  .command("knowledge <action> [args...]")
  .description("Incident threads as evidence: which channels to read, capture threads by link, forget them.")
  .addHelpText("after", `\n${gatewayActionList(KNOWLEDGE_ACTIONS, KNOWLEDGE_COMMAND)}`)
  .allowUnknownOption()
  .passThroughOptions()
  .action(async (action: string, rest: string[]) => {
    await (await import("./commands/knowledge")).knowledgeCommand(action, rest);
  });

program
  .command("case <action> [args...]")
  .description(
    "Long-lived bug investigation: open / resume / list / show / close. State persists across sessions.",
  )
  .option("--ingest <spec>", "PKB to load (e.g. mra:erp,oss-ui-v2)")
  .option("--title <text>", "human-readable title (default: name)")
  .option("--symptom <text>", "initial symptom description")
  .option("--resolution <text>", "(close) resolution summary")
  .action(
    async (
      action: string,
      rest: string[],
      opts: {
        ingest?: string;
        title?: string;
        symptom?: string;
        resolution?: string;
      },
    ) => {
      (await import("./commands/case")).caseCommand(action, rest, opts);
    },
  );

program
  .command("apply [plan]")
  .description(
    "Execute a decomposed plan task by task. --parallel runs tasks concurrently (capped at 3) as a preview.",
  )
  .option("--parallel", "run tasks concurrently (dry-run style)")
  .option(
    "--concurrency <n>",
    "max concurrent tasks when --parallel is set (1-3, default 3)",
    (v: string) => parseInt(v, 10),
  )
  .action(
    async (
      plan: string | undefined,
      opts: { parallel?: boolean; concurrency?: number },
    ) => {
      (await import("./commands/apply")).applyCommand(plan, opts);
    },
  );

program
  .command("discuss [topic]")
  .description("Open-ended brainstorm / discussion REPL. /park <name> to save.")
  .action(async (topic?: string) => {
    (await import("./commands/discuss")).discussCommand(topic);
  });

program
  .command("ask [question...]")
  .description(
    "RAG query over your indexed docs corpus. Requires `pmk index` first.",
  )
  .action(async (words?: string[]) => {
    (await import("./commands/ask")).askCommand(words?.join(" "));
  });

program
  .command("debug [symptom...]")
  .description(
    "Systematic debugging flow (symptom → hypotheses → test one → iterate).",
  )
  .action(async (words?: string[]) => {
    (await import("./commands/debug")).debugCommand(words?.join(" "));
  });

program
  .command("index")
  .description("Build a local TF-IDF index over tracked docs (for `pmk ask`).")
  .option("--root <dir>", "override the repo root to index")
  .action(async (opts: { root?: string }) => {
    (await import("./commands/index-cmd")).indexCommand(opts);
  });

program
  .command("resume [name]")
  .description(
    "Reopen a parked session. Without a name, lists available parks.",
  )
  .action(async (name?: string) => {
    (await import("./commands/resume")).resumeCommand(name);
  });

program
  .command("worktree <action> [args...]")
  .description(
    "Thin wrapper over `git worktree add|list|remove` for parallel pmk sessions.",
  )
  .action(async (action: string, rest: string[]) => {
    (await import("./commands/worktree")).worktreeCommand(action, rest);
  });

program
  .command("tdd [feature...]")
  .description(
    "Red → Green → Refactor TDD session with phase discipline enforced.",
  )
  .action(async (words?: string[]) => {
    (await import("./commands/tdd")).tddCommand(words?.join(" "));
  });

program
  .command("demo [subcommand]")
  .description("AcmeAds vertical demo — seed | unseed | run")
  .option("--channel <id>", "Slack channel/DM id for `run`")
  .option("--dm", "force `run` into the bot DM (ignores --channel / PMK_DEMO_CHANNEL)")
  .option("--dry-run", "preview what `run` would post, without posting")
  .option("--timeout <sec>", "per-question reply timeout (default 120)")
  .action(async (subcommand: string | undefined, opts: { channel?: string; dm?: boolean; dryRun?: boolean; timeout?: string }) => {
    (await import("./commands/demo")).demoCommand(subcommand, opts);
  });

program
  .command("adoption")
  .description("adoption metrics — is anyone using this?")
  .option("--days <n>", "lookback window in days (default 7)")
  .option("--json", "emit the structured AdoptionReport")
  .action(async (opts: { days?: string; json?: boolean }) => {
    (await import("./commands/adoption")).adoptionCommand(opts);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});
