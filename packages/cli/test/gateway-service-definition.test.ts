import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { buildPlist } from "../src/commands/gateway/service";
import {
  compareServiceDefinitions,
  evaluateServiceDefinition,
  serviceInputFrom,
  parseLaunchctlPrint,
  parsePlistDefinition,
} from "../src/gateway/service-control/service-definition";

const plist = (distEntry = "/r/current/index.js", home = "/Users/x") =>
  buildPlist({ nodePath: "/usr/bin/node", distEntry, home, workingDir: "/ws" });

function printed(o: { args?: string[]; env?: Record<string, string>; exitTimeout?: number | null } = {}): string {
  const args = o.args ?? ["/usr/bin/node", "/r/current/index.js", "gateway", "start"];
  const env = o.env ?? {
    PMK_SERVICE: "launchd",
    PMK_SERVICE_LABEL: "com.pmk.gateway",
    HOME: "/Users/x",
    PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
    XPC_SERVICE_NAME: "com.pmk.gateway",
    OSLogRateLimit: "64",
  };
  return [
    "gui/501/com.pmk.gateway = {",
    "\tactive count = 1",
    "\tpath = /Users/x/Library/LaunchAgents/com.pmk.gateway.plist",
    "\tstate = running",
    "\tpid = 4242",
    "",
    "\tprogram = /usr/bin/node",
    "\targuments = {",
    ...args.map((a) => `\t\t${a}`),
    "\t}",
    "",
    "\tinherited environment = {",
    "\t\tSSH_AUTH_SOCK => /private/tmp/agent",
    "\t}",
    "",
    "\tdefault environment = {",
    "\t\tPATH => /usr/bin:/bin:/usr/sbin:/sbin",
    "\t}",
    "",
    "\tenvironment = {",
    ...Object.entries(env).map(([k, v]) => `\t\t${k} => ${v}`),
    "\t}",
    "",
    ...(o.exitTimeout === null ? [] : [`\texit timeout = ${o.exitTimeout ?? 60}`]),
    "}",
  ].join("\n");
}

describe("service definition parsing", () => {
  it("reads program arguments, environment and exit timeout from the generated plist", () => {
    const def = parsePlistDefinition(plist("/a&b/index.js"));
    assert.deepEqual(def?.programArguments, ["/usr/bin/node", "/a&b/index.js", "gateway", "start"]);
    assert.equal(def?.environment.PMK_SERVICE, "launchd");
    assert.equal(def?.environment.HOME, "/Users/x");
    assert.equal(def?.exitTimeout, 60);
  });

  it("reads the loaded job's own environment, not the inherited or default one", () => {
    const def = parseLaunchctlPrint(printed());
    assert.deepEqual(def?.programArguments, ["/usr/bin/node", "/r/current/index.js", "gateway", "start"]);
    assert.equal(def?.environment.PATH, process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin");
    assert.equal(def?.environment.SSH_AUTH_SOCK, undefined);
    assert.equal(def?.exitTimeout, 60);
  });

  it("output without an arguments block cannot be read", () => {
    assert.equal(parseLaunchctlPrint("gui/501/com.pmk.gateway = {\n}"), undefined);
  });
});

describe("compareServiceDefinitions", () => {
  it("in sync: no differences (launchd's own XPC_SERVICE_NAME is ignored)", () => {
    assert.deepEqual(compareServiceDefinitions(parsePlistDefinition(plist())!, parseLaunchctlPrint(printed())!), []);
  });

  it("names a changed entry point, a changed or missing variable, and the exit timeout, never a value", () => {
    const loaded = parseLaunchctlPrint(printed({
      args: ["/usr/bin/node", "/repo/dist/index.js", "gateway", "start"],
      env: { PMK_SERVICE: "launchd", HOME: "/Users/x", PATH: "/old", SECRET_TOKEN: "s3cret" },
      exitTimeout: 20,
    }))!;
    const diffs = compareServiceDefinitions(parsePlistDefinition(plist())!, loaded);
    const text = diffs.join("\n");
    assert.match(text, /program arguments/);
    assert.match(text, /PATH/);
    assert.match(text, /PMK_SERVICE_LABEL/);
    assert.match(text, /SECRET_TOKEN/);
    assert.match(text, /exit timeout 20 s.*60 s/);
    assert.doesNotMatch(text, /s3cret|\/old/);
  });
});

describe("launchd-added variables", () => {
  it("OSLogRateLimit and XPC_* that launchd adds are never drift; a user-set extra is", () => {
    const base = { PMK_SERVICE: "launchd", PMK_SERVICE_LABEL: "com.pmk.gateway", HOME: "/Users/x", PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin" };
    const quiet = parseLaunchctlPrint(printed({ env: { ...base, OSLogRateLimit: "64", XPC_SERVICE_NAME: "com.pmk.gateway", XPC_FLAGS: "0x0" } }))!;
    assert.deepEqual(compareServiceDefinitions(parsePlistDefinition(plist())!, quiet), []);
    const extra = parseLaunchctlPrint(printed({ env: { ...base, MY_TOKEN_REF: "x" } }))!;
    assert.deepEqual(compareServiceDefinitions(parsePlistDefinition(plist())!, extra), ["MY_TOKEN_REF is in the loaded definition but not in the plist"]);
  });
});

describe("evaluateServiceDefinition (doctor)", () => {
  it("no plist: pass", () => {
    assert.equal(evaluateServiceDefinition({ plistXml: undefined, print: { kind: "not-listed" }, label: "com.pmk.gateway", uid: 501, plistPath: "/p" }).severity, "pass");
  });

  it("plist installed but not loaded: warn", () => {
    const r = evaluateServiceDefinition({ plistXml: plist(), print: { kind: "not-listed" }, label: "com.pmk.gateway", uid: 501, plistPath: "/p" });
    assert.equal(r.severity, "warn");
    assert.match(r.message, /not loaded/);
  });

  it("drift: warn with the steps that reload safely, never bootout && bootstrap", () => {
    const r = evaluateServiceDefinition({ plistXml: plist(), print: { kind: "printed", text: printed({ exitTimeout: 20 }) }, label: "com.pmk.gateway", uid: 501, plistPath: "/p" });
    assert.equal(r.severity, "warn");
    assert.match(r.message, /differs/);
    const hint = r.hint ?? "";
    assert.match(hint, /launchctl bootout gui\/501\/com\.pmk\.gateway/);
    assert.match(hint, /wait until `launchctl print gui\/501\/com\.pmk\.gateway` reports the service is not found/);
    assert.match(hint, /launchctl bootstrap gui\/501 \/p.*Input\/output error/);
    assert.doesNotMatch(hint, /bootout[^\n]*&&[^\n]*bootstrap/);
  });

  it("launchctl print did not answer: warn naming why, not 'not loaded'", () => {
    const r = evaluateServiceDefinition({ plistXml: plist(), print: { kind: "failed", reason: "launchctl print did not return within 5s" }, label: "com.pmk.gateway", uid: 501, plistPath: "/p" });
    assert.equal(r.severity, "warn");
    assert.match(r.message, /did not return within 5s/);
    assert.doesNotMatch(r.message, /not loaded/);
  });

  it("in sync: pass", () => {
    const r = evaluateServiceDefinition({ plistXml: plist(), print: { kind: "printed", text: printed() }, label: "com.pmk.gateway", uid: 501, plistPath: "/p" });
    assert.equal(r.severity, "pass");
  });

  it("arguments and environment parse but the exit timeout is missing: warn naming that piece", () => {
    const r = evaluateServiceDefinition({ plistXml: plist(), print: { kind: "printed", text: printed({ exitTimeout: null }) }, label: "com.pmk.gateway", uid: 501, plistPath: "/p" });
    assert.equal(r.severity, "warn");
    assert.match(r.message, /could not read the exit timeout/);
  });

  it("no environment block: warn naming that piece", () => {
    const out = printed().replace(/\tenvironment = \{[^}]*\}\n/, "");
    const r = evaluateServiceDefinition({ plistXml: plist(), print: { kind: "printed", text: out }, label: "com.pmk.gateway", uid: 501, plistPath: "/p" });
    assert.equal(r.severity, "warn");
    assert.match(r.message, /could not read the environment/);
  });

  it("a plist without ExitTimeOut, loaded as written: warn that launchd cuts the drain short", () => {
    const oldPlist = plist().replace(/\s*<!--[^>]*-->\s*<key>ExitTimeOut<\/key><integer>60<\/integer>/, "");
    const r = evaluateServiceDefinition({ plistXml: oldPlist, print: { kind: "printed", text: printed({ exitTimeout: 5 }) }, label: "com.pmk.gateway", uid: 501, plistPath: "/p" });
    assert.equal(r.severity, "warn");
    assert.match(r.message, /no ExitTimeOut/);
    assert.match(r.message, /5 s/);
    assert.match(r.hint ?? "", /install-service --force/);
    assert.match(r.hint ?? "", /launchctl bootout gui\/501\/com\.pmk\.gateway/);
    assert.doesNotMatch(r.hint ?? "", /bootout[^\n]*&&[^\n]*bootstrap/);
  });

  it("launchctl print names the plist it loaded from", () => {
    assert.equal(parseLaunchctlPrint(printed())?.path, "/Users/x/Library/LaunchAgents/com.pmk.gateway.plist");
  });

  it("unparseable launchctl output: warn, not a false pass", () => {
    const r = evaluateServiceDefinition({ plistXml: plist(), print: { kind: "printed", text: "garbage" }, label: "com.pmk.gateway", uid: 501, plistPath: "/p" });
    assert.equal(r.severity, "warn");
    assert.match(r.message, /could not read/);
  });
});

describe("serviceInputFrom: reading the plist", () => {
  const printing = () => ({ kind: "printed" as const, text: "gui/501/com.pmk.gateway = {\n}" });

  it("a plist that exists but cannot be read is a warning naming the error, not 'not installed'", () => {
    const input = serviceInputFrom({
      label: "com.pmk.gateway", uid: 501, plistPath: "/p/com.pmk.gateway.plist",
      readFile: () => { throw Object.assign(new Error("EACCES: permission denied, open '/p/com.pmk.gateway.plist'"), { code: "EACCES" }); },
      print: printing,
    });
    const r = evaluateServiceDefinition(input);
    assert.equal(r.severity, "warn");
    assert.match(r.message, /could not read \/p\/com\.pmk\.gateway\.plist: EACCES/);
  });

  it("no plist at all: pass, and launchctl is not asked", () => {
    const r = evaluateServiceDefinition(serviceInputFrom({
      label: "com.pmk.gateway", uid: 501, plistPath: undefined,
      readFile: () => { assert.fail("must not read"); },
      print: () => { assert.fail("must not print"); },
    }));
    assert.equal(r.severity, "pass");
  });
});
