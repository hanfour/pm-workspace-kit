import * as fs from "node:fs";
import type { DoctorCheckResult, DoctorContext } from "../doctor";
import { printService, reloadSteps, type PrintResult } from "./launchctl";
import { SERVICE_EXIT_TIMEOUT_S, SERVICE_LABEL, installedPlist } from "./run-state";

/**
 * The parts of a LaunchAgent that decide what the gateway runs. launchd keeps
 * the definition it loaded: rewriting the plist changes only the file, and
 * `kickstart -k` restarts the loaded definition. Comparing the two is the
 * only way to see that a rewrite has not taken effect.
 */
export interface ServiceDefinition {
  /** The plist launchd loaded the job from (`launchctl print` only). */
  path?: string;
  /** The running process (`launchctl print` only; absent while the job runs nothing). */
  pid?: number;
  programArguments: string[];
  environment: Record<string, string>;
  exitTimeout?: number;
}

/**
 * Variables launchd adds to a job's environment on its own. A reload cannot
 * remove them, so their absence from the plist is not drift.
 */
export const LAUNCHD_ADDED_ENV: ReadonlySet<string> = new Set(["XPC_SERVICE_NAME", "XPC_FLAGS", "OSLogRateLimit"]);

function launchdAdded(name: string): boolean {
  return LAUNCHD_ADDED_ENV.has(name) || name.startsWith("XPC_");
}

const NAME = "service-definition";

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    // Decode ampersands last so literal entity text is not decoded twice.
    .replace(/&amp;/g, "&");
}

function strings(xml: string): string[] {
  return [...xml.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => decodeXml(m[1]));
}

export function parsePlistDefinition(xml: string): ServiceDefinition | undefined {
  const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml);
  if (!args) return undefined;
  const envBlock = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(xml)?.[1] ?? "";
  const environment: Record<string, string> = {};
  for (const m of envBlock.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)) {
    environment[decodeXml(m[1])] = decodeXml(m[2]);
  }
  const exit = /<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/.exec(xml);
  return { programArguments: strings(args[1]), environment, exitTimeout: exit ? Number(exit[1]) : undefined };
}

/**
 * Lines of the job-level block `<name> = {` … `}` in `launchctl print` output.
 * The tab anchor keeps `inherited environment` and `default environment` out.
 */
function printBlock(text: string, name: string): string[] | undefined {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^\\t${name} = \\{$`).test(l));
  if (start < 0) return undefined;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\t\}$/.test(line)) return body;
    body.push(line.trim());
  }
  return undefined;
}

export function parseLaunchctlPrint(text: string): ServiceDefinition | undefined {
  const args = printBlock(text, "arguments");
  if (!args) return undefined;
  const environment: Record<string, string> = {};
  for (const line of printBlock(text, "environment") ?? []) {
    const at = line.indexOf(" => ");
    if (at > 0) environment[line.slice(0, at)] = line.slice(at + 4);
  }
  const exit = /^\texit timeout = (\d+)$/m.exec(text);
  const loadedFrom = /^\tpath = (.+)$/m.exec(text)?.[1];
  const pid = /^\tpid = (\d+)$/m.exec(text)?.[1];
  return {
    path: loadedFrom,
    ...(pid === undefined ? {} : { pid: Number(pid) }),
    programArguments: args,
    environment,
    exitTimeout: exit ? Number(exit[1]) : undefined,
  };
}

/** One description per difference. Names variables, never their values: an operator may keep secrets there. */
export function compareServiceDefinitions(onDisk: ServiceDefinition, loaded: ServiceDefinition): string[] {
  const diffs: string[] = [];
  if (JSON.stringify(onDisk.programArguments) !== JSON.stringify(loaded.programArguments)) {
    diffs.push(`program arguments: launchd runs ${loaded.programArguments.join(" ")}; the plist says ${onDisk.programArguments.join(" ")}`);
  }
  for (const key of Object.keys(onDisk.environment)) {
    if (!(key in loaded.environment)) diffs.push(`${key} is in the plist but not in the loaded definition`);
    else if (loaded.environment[key] !== onDisk.environment[key]) diffs.push(`${key} differs`);
  }
  for (const key of Object.keys(loaded.environment)) {
    if (!(key in onDisk.environment) && !launchdAdded(key)) {
      diffs.push(`${key} is in the loaded definition but not in the plist`);
    }
  }
  // A plist without ExitTimeOut loads as launchd's default; parseLaunchctlPrint always has a value here.
  if (onDisk.exitTimeout !== undefined && onDisk.exitTimeout !== loaded.exitTimeout) {
    diffs.push(`exit timeout ${loaded.exitTimeout} s loaded; the plist says ${onDisk.exitTimeout} s`);
  }
  return diffs;
}

export interface ServiceDefinitionInput {
  /** undefined: no plist installed (unless plistError is set). */
  plistXml: string | undefined;
  /** Set when the plist exists but could not be read. */
  plistError?: string;
  print: PrintResult;
  label: string;
  uid: number;
  plistPath: string;
}

/** Differences, or a reason the comparison could not be made. */
type Comparison =
  | { kind: "not-installed" }
  | { kind: "not-loaded" }
  | { kind: "unreadable"; what: string }
  | { kind: "compared"; diffs: string[]; plistExitTimeout: number | undefined };

function compare(o: ServiceDefinitionInput): Comparison {
  if (o.plistError !== undefined) return { kind: "unreadable", what: `${o.plistPath}: ${o.plistError}` };
  if (o.plistXml === undefined) return { kind: "not-installed" };
  if (o.print.kind === "not-listed") return { kind: "not-loaded" };
  if (o.print.kind === "failed") return { kind: "unreadable", what: `the loaded definition (${o.print.reason})` };
  const printed = o.print.text;
  const onDisk = parsePlistDefinition(o.plistXml);
  if (!onDisk) return { kind: "unreadable", what: "the plist" };
  const loaded = parseLaunchctlPrint(printed);
  if (!loaded) return { kind: "unreadable", what: "the program arguments in launchctl print output" };
  if (!/^\tenvironment = \{$/m.test(printed)) {
    return { kind: "unreadable", what: "the environment in launchctl print output" };
  }
  if (loaded.exitTimeout === undefined) return { kind: "unreadable", what: "the exit timeout in launchctl print output" };
  return { kind: "compared", diffs: compareServiceDefinitions(onDisk, loaded), plistExitTimeout: onDisk.exitTimeout };
}

function reloadHint(o: ServiceDefinitionInput): string {
  return reloadSteps(o.uid, o.plistPath, o.label).join(" ");
}

export function evaluateServiceDefinition(o: ServiceDefinitionInput): DoctorCheckResult {
  const c = compare(o);
  switch (c.kind) {
    case "not-installed":
      return { name: NAME, severity: "pass", message: "no LaunchAgent installed" };
    case "not-loaded":
      return {
        name: NAME,
        severity: "warn",
        message: `${o.label} is installed but not loaded: launchd is not running the gateway`,
        hint: "pmk gateway restart bootstraps it",
      };
    case "unreadable":
      return { name: NAME, severity: "warn", message: `could not read ${c.what}; the loaded definition was not compared` };
    case "compared":
      if (c.diffs.length === 0 && c.plistExitTimeout === undefined) {
        return {
          name: NAME,
          severity: "warn",
          message: `the plist sets no ExitTimeOut, so launchd kills the gateway 5 s into its drain`,
          hint: `rewrite it with \`pmk gateway install-service --force\` (it sets ExitTimeOut ${SERVICE_EXIT_TIMEOUT_S}), then reload the LaunchAgent (this stops, then starts the gateway): ${reloadHint(o)}`,
        };
      }
      return c.diffs.length === 0
        ? { name: NAME, severity: "pass", message: "launchd runs the plist on disk" }
        : {
            name: NAME,
            severity: "warn",
            message: `the definition launchd loaded differs from the plist on disk: ${c.diffs.join("; ")}`,
            hint: `restart and activate use kickstart, which keeps the loaded definition. Reload the LaunchAgent once (this stops, then starts the gateway): ${reloadHint(o)}`,
          };
  }
}

/** Gather the comparison's inputs. `plistPath` undefined: no plist is installed, and launchctl is not asked. */
export function serviceInputFrom(o: {
  label: string;
  uid: number;
  plistPath: string | undefined;
  readFile: (p: string) => string;
  print: (uid: number, label: string) => PrintResult;
}): ServiceDefinitionInput {
  if (o.plistPath === undefined) {
    return { plistXml: undefined, print: { kind: "not-listed" }, label: o.label, uid: o.uid, plistPath: "" };
  }
  let plistXml: string | undefined;
  let plistError: string | undefined;
  try {
    plistXml = o.readFile(o.plistPath);
  } catch (error) {
    plistError = error instanceof Error ? error.message : String(error);
  }
  return { plistXml, plistError, print: o.print(o.uid, o.label), label: o.label, uid: o.uid, plistPath: o.plistPath };
}

/** Read-only: reads the plist and runs `launchctl print`, nothing else. */
export async function serviceDefinitionCheck(_ctx: DoctorContext): Promise<DoctorCheckResult> {
  const uid = process.getuid?.();
  if (uid === undefined || process.platform !== "darwin") {
    return { name: NAME, severity: "pass", message: "not macOS; no launchd service" };
  }
  return evaluateServiceDefinition(serviceInputFrom({
    label: SERVICE_LABEL,
    uid,
    plistPath: installedPlist(SERVICE_LABEL)?.plistPath,
    readFile: (p) => fs.readFileSync(p, "utf8"),
    print: (u, label) => printService(label, u),
  }));
}
