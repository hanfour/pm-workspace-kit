---
sidebar_position: 2
---

# Gateway onboarding (30 minutes)

The goal: from a clean checkout to **the bot answering your first
question in Slack in under 30 minutes**, without reading the source.

This is the host-side setup. Once it's done, the people you support
just DM or `@`-mention the bot — they install nothing. The full
runtime behaviour is in the [gateway lifecycle](./lifecycle)
deep-dive; this page is the install rail. The product rationale is in
[PRD-2026-0006](../prds/2026-05-gateway-onboarding-prd).

## Prerequisites

- Node.js ≥ 20, the repo cloned, `npm install` run, `npm run cli:build` done.
- A Slack workspace where you can create an app (admin or "anyone can
  create apps" enabled).
- An Anthropic API key.
- (Optional, for code-aware answers) an [`mra`](https://github.com/hanfour/multi-repo-agent)
  workspace. Without it the gateway still answers from your markdown
  PKB — see base vs. mra-enhanced value in the README.

## The six steps

Each step is budgeted at ~5 minutes.

### 1. Create the Slack app from the manifest (5 min)

1. Open [api.slack.com/apps?new_app=1](https://api.slack.com/apps?new_app=1) → **From a manifest**.
2. Pick your workspace.
3. Paste the contents of `packages/cli/src/gateway/slack/manifest.template.json`
   (or the raw URL printed by `pmk gateway init`).
4. Review → **Create**. The manifest wires all 7 bot scopes, 3 bot
   events, and Socket Mode in one shot — no manual scope-by-scope
   clicking.

### 2. Grab the two tokens (5 min)

After the app is created:

- **App-Level Token** (`xapp-...`): App settings → **Basic Information**
  → App-Level Tokens → generate one with `connections:write`. (Socket
  Mode needs it.)
- **Bot User OAuth Token** (`xoxb-...`): **OAuth & Permissions** →
  Install to Workspace → copy the bot token.

### 3. Write the config (5 min)

```bash
pmk gateway init
```

Paste both tokens when prompted, plus (optionally) your `mra` workspace
path and a default ingest spec (`mra:--all` is typical). This writes
`~/.pmk/gateway.json` at mode 0600. `init` also prompts for your
Anthropic API key so the gateway can use the direct API provider.

### 4. Pre-flight with doctor (5 min)

```bash
pmk gateway doctor
```

`doctor` is read-only — it never writes config or posts to Slack. It
checks the config file, both Slack tokens, the Anthropic key, the mra
workspace, your PKB source, channel ACLs, and that the repo-side
manifest still matches what the runtime expects. Every failure prints
a one-line hint. Fix anything red and re-run until you get:

```
Summary: N pass, … warn, 0 fail
```

`WARN`s are non-fatal (e.g. "no channels configured; bot will only
respond in DMs"). `pmk gateway doctor --json` emits the same report
for CI or a pre-start hook.

### 5. Seed + dry-run (5 min)

Seed one known atom so retrieval has something to hit:

```bash
pmk gateway demo seed
```

Then exercise the whole retrieval → LLM → escalation path **without
sending anything to Slack**:

```bash
pmk gateway start --dry-run
```

Dry-run wraps the Slack client at the outermost layer: every
`postMessage` / `reaction` is logged to stderr as `[dry-run] …`
instead of being sent, and events go to `dryrun-events-YYYY-MM.log`
so your real audit log stays clean. DM the bot in Slack — you'll see
the would-be reply printed in your terminal, nothing posted. Ctrl+C
prints a session-metrics summary. This is the step where you catch a
broken prompt or a missing mra workspace **before** a stakeholder
ever sees the bot.

### 6. Go live + first message (5 min)

```bash
pmk gateway start
```

In Slack, DM the bot (or `@`-mention it in a channel you've added via
`pmk gateway audience set-channel <channelId> <tier>`) with:

> pmk gateway 是什麼？

You should see the bot quote the demo answer. That round-trip means
the loop works. Clean up the smoke-test atom whenever you like:

```bash
pmk gateway demo unseed
```

## If something's wrong

- **Re-run `pmk gateway doctor`** — it catches the common failures
  (expired token, missing scope, unreachable mra workspace, empty PKB,
  drifted manifest) with an actionable hint each.
- **Re-run with `--dry-run`** to reproduce a misbehaving answer
  without spamming the channel.
- Token rotated or scopes changed? Re-run `pmk gateway init`, then
  `pmk gateway doctor` to confirm.

## Secrets without plaintext

By default `pmk gateway init` stores your Slack tokens and Anthropic key as literal strings in `~/.pmk/gateway.json` (mode 0600). If you want the file to carry no secret material at all — for example, so a Time Machine backup or a disk image doesn't capture a live token — you can replace any of the three secret fields with a **reference** after running `init`:

```json
{
  "slack": {
    "appToken": { "cmd": "op read op://Personal/Slack/app-token" },
    "botToken": { "env": "MY_SLACK_BOT_TOKEN" }
  },
  "apiKey": { "cmd": "vault kv get -field=value secret/anthropic/key" }
}
```

Two reference forms are supported:

- **`{ "cmd": "…" }`** — pmk runs the command via `sh -c` (10 s timeout) and uses the trimmed stdout as the secret. Any CLI secret manager that can print a value works: 1Password (`op read`), HashiCorp Vault, AWS Secrets Manager, `pass`, etc.
- **`{ "env": "VAR_NAME" }`** — pmk reads that environment variable at startup.

**Precedence** (highest wins):

| Secret | Override order |
|---|---|
| `slack.appToken` | `PMK_SLACK_APP_TOKEN` env → `{cmd}`/`{env}` reference → literal |
| `slack.botToken` | `PMK_SLACK_BOT_TOKEN` env → `{cmd}`/`{env}` reference → literal |
| `apiKey` | `ANTHROPIC_API_KEY` or `~/.pmk/config.json` apiKey → `{cmd}`/`{env}` reference → literal |

A fixed-name env override (`PMK_SLACK_APP_TOKEN` / `PMK_SLACK_BOT_TOKEN`), if set to **any** value — including an empty string — short-circuits the reference, which is then never run. (Note: an empty value is still subject to the `xapp-`/`xoxb-` format check, so it won't let the gateway start with a blank token.) Similarly, a non-empty CLI-config key means the gateway `apiKey` `{cmd}` never runs.

**Re-running `init` preserves references.** If you press Enter past a token prompt, the existing reference stays on disk unchanged. Only a newly typed literal replaces it.

**`pmk gateway doctor` shows each secret's source:**

```
[PASS] secret-sources — slack.appToken: disk=cmd effective=cmd; slack.botToken: disk=env:MY_SLACK_BOT_TOKEN effective=env:MY_SLACK_BOT_TOKEN; apiKey: disk=literal effective=literal; no literal secret sources in gateway.json
```

If a reference is the effective source but can't produce a value (command exits non-zero, env var unset), `doctor` exits 1 with a message naming the secret and exit code — never the command's output. Fix the reference and re-run `doctor` before starting the gateway.

> **Scope note:** the "no literal secret sources" note appears when none of the three secret fields is a literal string — i.e. each is either a `{cmd}`/`{env}` reference or unset. The check covers `gateway.json` only. A `~/.pmk/config.json` `apiKey` is out of scope and may still be plaintext.

## Operating the gateway

Once the bot is live you will reach for these commands to inspect it,
stop it cleanly, restart it after a config change, or keep it running
persistently as a macOS LaunchAgent.

### Three layers of state to keep straight

| State | What it means | How to check |
|---|---|---|
| **installed** | The LaunchAgent plist is on disk (`~/Library/LaunchAgents/com.pmk.gateway.plist`) | `pmk gateway install-service` wrote it |
| **loaded** | The plist is registered with launchd (`launchctl print` succeeds) | `launchctl print gui/$(id -u)/com.pmk.gateway` (note: `pmk gateway status` shows `supervised: launchd` only for a *live supervised process*, not a loaded-but-stopped service) |
| **live** | A gateway process is actually running and the Slack socket is connected | `pmk gateway status` + `/pmk admin doctor` |

A service can be installed but not loaded (e.g. after `pmk gateway stop`). A
service can be loaded but not live if launchd is between restart attempts.

`stop`, `restart`, `activate`, `rollback`, `deploy` and
`install-service --load`/`--uninstall` decide only from what they observe:

| Observed | Values |
|---|---|
| **Job** (`launchctl print`, 5 s timeout) | `absent` (exit 113, "Could not find service"); `loaded` from our plist or from another one (*foreign*), with its program arguments and pid; `unknown` (any other exit, a timeout, output that does not parse) |
| **Proc** (`runtime.json` + `ps`) | `none`; `gateway` (the pid is alive, runs `gateway start`, and the recorded start time is no earlier than 1 s before the start `ps` shows, so the record was written by the process now at that pid; no upper bound, because earlier builds recorded the start 20 s and more late); `foreign` (the pid now belongs to something else; treated as none and never signalled); `unknown` (`runtime.json` or `ps` could not be read, or the pid runs a gateway that started more than 1 s after the recorded start; never signalled, and nothing starts beside it) |
| **Plist** | `~/Library/LaunchAgents/com.pmk.gateway.plist` exists or not |

Each command changes launchd at most once, and never runs `bootout` and
`bootstrap` together. It refuses (exit 1, nothing changed) when the Job
or Proc is `unknown` or the Job is foreign, and names what it saw and
what to run. Success (`stopped`, `restarted`, `loaded`, `uninstalled`)
is reported only after it is observed; every other outcome exits 1.
Right before each `bootout`, `kickstart` or `bootstrap`, the command
reads the Job again; if it is no longer what the decision assumed (our
job loaded, or no job), it reports `changed` (1), naming what it saw,
and changes nothing more. Run `pmk gateway status`, then the command
again. Waits run on the clock: up to 70 s for launchd to unload a job, 90 s
for a launchd start to report ready, 95 s for a standalone gateway to
exit, 30 s for a spawned one to report ready.

These commands hold `~/.pmk/gateway/control.lock` while they run. A
second command refuses (exit 1) with the holder's pid. No command removes
a lock it did not create. A command that crashed or was killed leaves its
lock behind, and every later command refuses: when the holder is gone, or
the lock is empty or unreadable, the message says so and gives
`rm ~/.pmk/gateway/control.lock`. Run it only if no pmk gateway command
runs, then run the command again. An interrupted command leaves a state, never half a sequence:
`pmk gateway status` and `pmk gateway doctor` show it.

### `pmk gateway status`

Reads persisted state from disk and asks `ps` once about the pid
`runtime.json` names. No live socket access required. Works even when
the gateway is down.

```
pmk gateway status
pmk gateway status --json
```

**Example output:**

```
pmk gateway status
🟢 running (socket state not visible from here)
  running:    yes (pid 12345, phase ready)
  supervised: launchd (com.pmk.gateway)
  heartbeat:  8s ago
  uptime:    3620s
  release:    0.46.3-abcdef0 (main, built 2026-12-03T00:00:00.000Z)
  running release: 0.46.3-abcdef0
  turns/30m: 14
  last offline reason: —
  mra workspace: /Users/you/work
  live socket: use `/pmk admin doctor` in Slack
```

**Which process counts as the gateway.** `status` checks the pid the
same way `stop` and `restart` do: `ps` must show `gateway start` at that
pid, and the process must have started no later than the `startedAt` in
`runtime.json` (less 1 s, since `ps` reports whole seconds). A gateway
from an older build that recorded `startedAt` 20 s or more after it
started still counts. The `running:` line shows one of four answers:

| `running:` | Meaning | Level |
|---|---|---|
| `yes (pid N, phase P)` | the recorded gateway runs | from the heartbeat |
| `no` | no `runtime.json`, or its pid has exited | 🔴 down |
| `no (runtime.json is stale: pid N now runs another process)` | the pid was reused by a process that is not a gateway | 🔴 down |
| `cannot confirm (reason)` | `runtime.json` could not be read, `ps` failed, or the pid runs a gateway that started after `runtime.json` was written | 🟡 degraded, or 🔴 down when the heartbeat is stale; never 🟢 |

When the answer is not `yes`, `pid`, `phase`, `uptime` and the running
release are empty (`null` in `--json`).

**Why `status` never says healthy:** the CLI reads only files on disk
and the process table, and cannot see inside the live process. It can
confirm the gateway runs and the heartbeat is fresh, but cannot confirm the Slack Socket Mode
connection, so the best it reports is `running`. For a healthy verdict
you need `/pmk admin doctor`, which runs *inside* the daemon and has
direct access to the socket and watchdog state.

**Running release vs current.** `release` is what the `current` link
names; `running release` is what the live process reports. When they
differ (for example, a `deploy` interrupted before its restart),
`status` prints one warning line. It names no
command: what finishes the switch depends on what the LaunchAgent would
start, which `pmk gateway doctor` checks (the plist's entry point, and
whether the definition launchd loaded matches the plist), and on whether
the process is supervised at all (the `supervised:` line). `activate <current>`
restarts in this case: it returns `already-current` only when a ready
gateway reports that release. A process started by an older build does
not report its release.

**`--json`** prints one object: `level`, `pid`, `phase` (`starting`,
`ready`, or `null` when no process is alive), `supervised`,
`serviceLabel`, `heartbeatAgeSeconds`, `uptimeSeconds`, `release`
(`running`: a release name, `"unknown"`, or `null`; `current`: a release
name or `null`), `turnsLast30m`, `lastOfflineReason` and `mraWorkspace`.
`status` always exits 0, whatever the gateway's state: read `level`.

**Verdict legend:**

| Emoji | Level | Condition |
|---|---|---|
| 🔴 | down | no gateway at the recorded pid, or heartbeat stale (≥ 60 s) |
| 🟡 | degraded | heartbeat aging (30–60 s), the gateway could not be confirmed, or a socket problem seen by `/pmk admin doctor` |
| 🟢 | running | the recorded gateway runs + fresh heartbeat; socket state not visible from the CLI |
| 🟢 | healthy | only reachable via `/pmk admin doctor` (live socket confirmed) |

`status` never resolves `{cmd}` or `{env}` secret references in
`gateway.json` — it reads raw config for metadata only.

### `pmk gateway stop`

Stops the gateway and waits until it has.

```
pmk gateway stop
```

| Observed | What it does | Outcome (exit) |
|---|---|---|
| Job unknown or Job foreign | nothing | `unknown` / `foreign-job` (1) |
| Job loaded from our plist | `launchctl bootout` once; waits until launchd no longer lists the job and the gateway it ran (the `runtime.json` process and every pid launchd listed during the command, including one it restarted meanwhile) has exited | `stopped` (0); `stopping` (1) if not both within 70 s; `failed` (1) if bootout failed and launchd still lists the job; `standalone-running` (1) if a standalone gateway still runs |
| Job absent, Proc unknown | nothing | `unknown` (1) |
| Job absent, a launchd gateway still exiting | nothing | `stopping` (1) |
| Job absent, a standalone gateway | `SIGTERM`; waits up to 95 s for it to exit (it drains for up to 90 s; a timer forces the exit at 94 s) | `stopped` (0) or `still-running` (1) |
| Job absent, no gateway | nothing | `not-running` (0) |

After `stop` the LaunchAgent is not loaded; KeepAlive does not bring the
gateway back until `pmk gateway restart` loads it again.

### `pmk gateway restart`

Restarts the gateway and waits until a new process reports
`phase: "ready"` (Slack connected): launchd lists a pid other than the
one it listed right before the restart (any pid, if it listed none),
and `runtime.json` names that pid as ready and was written by it (Proc
`gateway`, above). For a standalone start, the pid is the spawned
child's. A kickstart that did nothing leaves the old process, which is
not confirmed however late it recorded its start. A ready record left
by an earlier process, even one whose pid was reused, does not count.

```
pmk gateway restart
```

| Observed | What it does | Outcome (exit) |
|---|---|---|
| Job unknown or Job foreign | nothing | `unknown` / `foreign-job` (1) |
| Job loaded from our plist with no pid, and a standalone gateway or an unverified process | nothing: launchd would start a second gateway | `standalone-running` / `unknown` (1) |
| Job loaded from our plist | `launchctl kickstart -k` once; waits up to 90 s, also when kickstart reported an error | `restarted` (0); `not-ready` (1), saying whether the old process still runs and is ready |
| Job absent, Proc unknown | nothing | `unknown` (1) |
| Job absent, a launchd gateway still exiting | nothing | `stopping` (1): wait for `status` to show no process |
| Job absent, plist installed, a standalone gateway | nothing: starting launchd beside it would run two bots | `standalone-running` (1): `stop` it first |
| Job absent, plist installed, no gateway | `launchctl bootstrap` once; waits up to 90 s | `restarted` (0); `not-ready` (1); `failed` (1) if bootstrap failed and launchd still does not list the job (on `Input/output error` the job was still unloading: run `restart` again) |
| Job absent, no plist, a standalone gateway | says how to start it if interrupted (`pmk gateway start`), `SIGTERM`, waits up to 95 s for the exit, only then spawns a detached `gateway start` and waits 30 s | `restarted` (0); `still-running` (1), nothing spawned; `not-ready` (1) |
| Job absent, no plist, no gateway | spawns a detached `gateway start`; waits 30 s | `restarted` (0) or `not-ready` (1) |

`kickstart -k` restarts the definition launchd loaded, not the plist on
disk; see *Applying a plist change*.

### `/pmk admin doctor` (Slack)

A Slack slash command for admins that runs **inside the live daemon** and
reports real-time socket and watchdog state. Because it executes in the
same process as the Slack connection, it can confirm what `pmk gateway status`
cannot.

```
/pmk admin doctor
```

**Example reply:**

```
🟢 *gateway healthy* — connected
• socket: connected (pong-timeouts 0, unstable 0s)
• watchdog: 0 flaps, 0 confirmed-fail
• heartbeat: 6s ago
• uptime: 3624s
• turns/30m: 14
```

The snapshot is read at command time (not captured when the daemon
started), so repeated calls always reflect the current connection state.

**DM-only, admin-restricted.** You must be in `gateway.json`'s `admins`
list to run admin commands. The first admin is bootstrapped with
`pmk gateway init`; subsequent admins are added via
`/pmk admin admins add @user`.

### `pmk gateway install-service`

Installs a macOS LaunchAgent so the gateway starts automatically at
login and restarts after crashes (KeepAlive).

```bash
# Write the plist only (inspect before loading):
pmk gateway install-service

# Write and load in one step:
pmk gateway install-service --load

# Overwrite an existing plist:
pmk gateway install-service --force

# Remove the plist and unload the service:
pmk gateway install-service --uninstall
```

**`--load`** writes the plist, then looks at launchd:

| Observed | What it does | Outcome (exit) |
|---|---|---|
| Job unknown | prints the reload steps | `written` (1) |
| Job loaded from our plist | prints the reload steps (kickstart keeps the loaded definition) | `written` (0) |
| Job loaded from another plist | says another plist holds the label; no reload steps | `written` (1) |
| Job absent, a gateway runs | says to stop it first | `written` (1) |
| Job absent, Proc unknown | nothing | `written` (1) |
| Job absent, no gateway | `launchctl enable` (changes only the override), reads the Job again, then `launchctl bootstrap` once | `loaded` (0) when launchd then lists the job; `written` (1) with a hint otherwise; `changed` (1), not bootstrapped, if the Job was no longer absent after enable |

It does not wait for the gateway; `pmk gateway status` shows when it is ready.

**`--uninstall`:**

| Observed | What it does | Outcome (exit) |
|---|---|---|
| Job unknown | nothing | `unknown` (1) |
| Job loaded from another plist | deletes our plist only and names the job left loaded | `uninstalled` (0) |
| Job loaded from our plist | `bootout` once; waits up to 70 s for the job to unload and the gateway to exit; deletes the plist | `uninstalled` (0); `stopping` (1) or `standalone-running` (1) with the plist deleted; `failed` (1) with the plist kept if bootout failed and launchd still lists the job; `changed` (1) with the plist kept |
| Job absent | deletes the plist | `uninstalled` (0) |

**Applying a plist change.** launchd keeps the definition it loaded.
Rewriting the plist changes only the file, and `restart`, `activate`
and `deploy` use `kickstart -k`, which restarts the loaded definition.
When `install-service` writes a plist while the service is loaded, it
says so and prints these steps. They stop, then start the gateway:

```bash
launchctl bootout gui/$(id -u)/com.pmk.gateway
# bootout returns while the job is still unloading: wait until launchd no longer lists it.
while launchctl print gui/$(id -u)/com.pmk.gateway >/dev/null 2>&1; do sleep 1; done
# If this says "Input/output error", the job was still unloading: run it again.
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.pmk.gateway.plist
```

Never run `bootout` and `bootstrap` back to back: bootout returns while the job is still unloading, launchd refuses the bootstrap, and the service stays down. No `pmk gateway` command does both. Without `--load`, `install-service` asks launchd with `launchctl print`
(read-only, 5 s timeout) whether the service is loaded; when it is not,
it prints the plain `launchctl bootstrap` and `launchctl enable`
commands instead. If `print` does not answer, it says so and prints the
reload steps.

`pmk gateway doctor`'s `service-definition` check compares what
`launchctl print` shows with the plist on disk (program arguments,
environment variable names, exit timeout) and warns on any difference,
with the same steps as its hint. It names variables, never their values.
Variables launchd adds itself (`XPC_SERVICE_NAME`, `XPC_FLAGS`,
`OSLogRateLimit`, any other `XPC_*`) are not differences. It also warns
when the plist exists but cannot be read, when it cannot read a piece of
the `print` output (arguments, environment, exit timeout), when the
service is installed but not loaded, and when the plist sets no
`ExitTimeOut`. It only reads: it never runs `bootout`, `bootstrap` or
`kickstart`.

**What it generates:**

- `~/Library/LaunchAgents/com.pmk.gateway.plist` with `KeepAlive: true`
  and `RunAtLoad: true`.
- `ExitTimeOut: 60`, so launchd lets the gateway finish its drain (50 s
  under launchd; a timer forces the exit at 58 s).
  Unset, launchd loads 5 s and kills it mid-drain; it loads any value
  above 60 as 60. A service installed by an
  older build picks this up only after `install-service --force` and one
  reload of the LaunchAgent (see *Applying a plist change*); `doctor`
  warns until then.
- Logs to `~/.pmk/logs/gateway.out.log` / `gateway.err.log`.
- Sets `PMK_SERVICE=launchd` and `PMK_SERVICE_LABEL=com.pmk.gateway` in
  `EnvironmentVariables` so the gateway knows it is supervised.
- `WorkingDirectory` is set to `mraWorkspace` if valid, otherwise `cwd`
  at install time — mra-ask needs this to find `.collab/repos.json`.

**No secrets in the plist.** Tokens are never written to the plist. They
stay in `~/.pmk/gateway.json` via the v0.20.0 secret-references mechanism
(`{cmd}` / `{env}` / literal). The LaunchAgent inherits `HOME` and a
sanitised `PATH`, but nothing else from your shell.

**`{env}` secret caveat.** If any of `slack.appToken`, `slack.botToken`,
or `apiKey` in `gateway.json` uses an `{env}` reference,
`install-service` will print a warning:

```
⚠️  slack.appToken is an {env:MY_APP_TOKEN} reference — the LaunchAgent
     has no such env; use a {cmd} ref / literal, or add it to the plist yourself.
```

A LaunchAgent's `EnvironmentVariables` dict is the only environment it
sees — your shell's exported variables are not inherited. Use a `{cmd}`
reference (e.g. `op read`) or a literal value instead, or add the
variable manually to the plist's `EnvironmentVariables` dict.

**Loading manually (if you did not pass `--load`):**

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.pmk.gateway.plist
launchctl enable gui/$(id -u)/com.pmk.gateway
```

### Deploying a release (v0.45.0+)

The LaunchAgent should run a release directory, not the repo's `dist`.
If the plist points into a git working tree, any `npm run cli:build` in
that checkout rewrites the running service. `install-service` warns when
it detects this.

Each release is built from a git ref into its own directory:

```
~/.pmk/releases/
  0.45.0-<sha7>/     # git archive of the ref + npm ci + build
  current -> 0.45.0-<sha7>
  previous -> 0.44.0-<sha7>
```

The plist runs `~/.pmk/releases/current/packages/cli/dist/index.js`.
Three releases are kept; `current` and `previous` are never pruned.

**Commands** (run inside the repo; `<ref>` is a branch, tag or sha):

```bash
CLI="$HOME/.pmk/releases/current/packages/cli/dist/index.js"
node "$CLI" gateway deploy v0.45.0          # build, switch current, restart, wait for ready
node "$CLI" gateway deploy v0.45.0 --no-activate   # build only
node "$CLI" gateway activate 0.45.0-<sha7>  # switch to an existing release
node "$CLI" gateway rollback                # switch back to previous
```

Call the release's own CLI as shown. A `pmk` on `PATH` that is
`npm link`ed into the repo runs whatever that checkout last built. In
zsh, keep `node` and the path as two words: `$CLI` alone as a command
is not split.

`activate`, `rollback` and `deploy` hold the control lock for the whole
switch. `activate` returns `already-current` only when `current` names
the release and a ready gateway reports it; when `current` names it but
the gateway runs another release (a switch interrupted before its
restart), it restarts. It switches only the links (`links-only`) when
launchd would not run `releases/current`: the loaded job's program
arguments decide, not the plist on disk; with no job loaded, the plist
on disk decides. Otherwise it switches the links and runs `restart`
(above). It reports `activated` only when the restarted process reports
the new release. If `restart` refused (`unknown`, `foreign-job`,
`stopping`, `standalone-running`, `changed`), it puts the links back
(on a first deploy, it removes the `current` link it created) and
reports `refused` (exit 1): nothing was changed. A restart that stops
with an error counts as a failed start, below. If the restart did not bring up
the new release, it puts the links back (only if they still name what it
wrote) and looks again: if a ready gateway still reports the previous
release it stops there (`rolled-back`, no second restart); otherwise it
restarts once more and reports `rolled-back` only when that process
reports the previous release, `failed` otherwise. Each outcome but
`refused` and `already-current` is written to the events log as
`gateway.deployed` or `gateway.rollback`, with `live` naming the release
that is running.
`pmk gateway status` shows the release. `pmk gateway doctor` has a
`release-entry` check: it warns when the plist runs code inside a git
working tree, and fails when the plist runs `releases/current` but that
link is missing.

**First-time migration from a working-tree plist:**

1. Back up the plist: `cp ~/Library/LaunchAgents/com.pmk.gateway.plist{,.pre-release-dir}`.
2. Build the first release from the repo: `npx tsx packages/cli/src/index.ts gateway deploy <ref>`.
   It only sets the links, because the service does not run `current` yet.
3. Rewrite the plist with the **same node the old plist uses**:
   `"$NODE" ~/.pmk/releases/current/packages/cli/dist/index.js gateway install-service --force`,
   where `$NODE` is `ProgramArguments[0]` from the backup. `install-service`
   writes `process.execPath` and your shell's `PATH` into the plist, so
   running it from a shell with a different node silently changes the
   service's runtime. Diff the new plist against the backup; only
   `ProgramArguments[1]` (and possibly `PATH`) should change.
4. Reload the LaunchAgent as in *Applying a plist change* (bootout,
   wait until launchd no longer lists the job, then bootstrap).
   `kickstart -k` restarts the definition launchd already loaded, which
   still names the old entry point. Do not run `deploy`, `activate`,
   `rollback` or `restart` between steps 3 and 4.
5. Check `pmk gateway doctor`: `release-entry` should pass.

**`PATH` in the plist.** Without an API key the gateway calls the
`claude` CLI, so `claude` must resolve on the plist's `PATH`. If you
install `claude` through a version manager that uses shims (Volta,
asdf), do not put the shim directory first: mra runs model commands
under a temporary `HOME`, where shims for `node` or `codex` fail. Add a
directory that contains only the `claude` binary, at the end of `PATH`.

## Reading uploaded files

Attach files to a DM or @-mention and the bot reads them as reference context for
that thread. Supported: text/markdown/code, PDF, and images (PNG/JPEG/GIF/WebP,
read via Claude vision — needs the `ANTHROPIC_API_KEY` provider). Content persists
for the whole thread; reply in the same thread to keep referencing it.

**One-time setup:** attachments need the `files:read` scope, which is new — after
updating, **reinstall the Slack app** (re-run the manifest/oauth flow) or downloads
fail with a "needs files:read" notice. Limits: 10 MB/file, 5 MB/image, 10 files per
message; images are read once and kept as a text description (pixel detail isn't
retained for follow-ups); linked Google/Box files and Office formats aren't supported.

## Reporting bugs and requesting a fix

In a DM thread where the error happened, reply `issue` or `bug`; in a channel
thread, use `@pmk issue` or `@pmk bug`. PMK reads only that thread, caps and
redacts the collected text, creates one GitHub issue, then asks the local Codex
CLI to propose a repair from an isolated checkout. A
successful repair is pushed as a branch and opened as a **draft PR**; PMK never
auto-merges or deploys it. Repeating the command in the same thread reuses the
issue and does not start a second repair while one is in progress.

Set `github.bugRepo` to the single allowed `owner/repo` target. A command may
include `owner/repo`, but it must match that host setting. Bug reports prefer
`github.token`, then fall back to `review.ghToken`; setting a bug-report token
does not change the review/approve identity. That token needs `Issues: write`,
`Contents: write` to push a repair branch, and `Pull requests: write`. Public repositories remain
blocked unless `github.allowPublicRepos` is explicitly `true`; enabling it sends
the collected thread text to a public issue. Public issue bodies redact
secret-like text, Slack IDs and Slack URLs. The flow also needs `gh` and the
Codex CLI logged in on the gateway host. If Codex is unavailable or cannot
produce a bounded diff, the issue stays open and a later `bug` reply can retry
the repair.

```jsonc
{
  "github": {
    "token": { "cmd": "gh auth token --user <github-account>" },
    "bugRepo": "owner/repo",
    "allowPublicRepos": false
  }
}
```

When `github.token` is omitted, bug reports fall back to `review.ghToken`.

The generated PR is intentionally a draft and must be reviewed and merged by a
person. An actual `/pmk issue` slash command cannot identify an error thread;
use a thread reply instead.

## Reviewing & approving PRs

Post a GitHub PR link with a trigger, or react on someone else's PR-link message:

- **`:cr: <PR url>`** (or a `:cr:` reaction) — runs an mra review and posts inline
  findings. PMK prefers MRA protocol v1: MRA creates an analysis-only artifact,
  while PMK owns the GitHub review write. New installs default to **Codex** plus
  `standard`; legacy pre-provider configs retain Claude/debate. `:cr:` never
  submits GitHub **APPROVE** by itself. When approval is enabled and a complete
  artifact has no HIGH/CRITICAL blocker, PMK stores a one-time offer in the
  Slack thread; a PMK admin can reply `approve` for that exact SHA and context.
  Only Codex protocol-v1 artifacts are approval-eligible. Claude, fallback, and
  dual remain selectable for review but do not create approve offers.
- **`:a: <PR url>`** (or a `:a:` reaction) — admin-only review plus approval
  intent. It still requires a separate thread `approve` confirmation.

A live progress bar edits itself in place while the review runs; if the gateway is
restarted mid-review it posts an interruption notice — reply `retry` in that thread
to retry an interrupted run. A PMK admin can reply `rerun` / `重跑` to intentionally
re-review an already completed same-SHA claim; prior claim history is retained.

The `review` config block (all optional, safe-by-default):

```jsonc
{
  "review": {
    "enabled": false,          // master switch for :cr: / :a:
    "approval": { "enabled": false }, // separate automatic-approval kill switch
    "allowPublicRepos": false, // default-deny: only private repos are reviewed
    "repoAllowlist": [],       // optional owner/repo allowlist (empty = all private repos)
    "expectedGhUser": "",      // abort if the posting gh identity isn't this user
    "providerMode": "codex",   // codex | claude | fallback | dual
    "strategy": "standard",    // new-install default; debate/personas are Claude-only
    "maxPrsPerTrigger": 3,
    "maxConcurrent": 2,
    "maxConcurrentPerUser": 1,
    "ghToken": "",             // pinned review token (falls back to github.token)
    "history": false,          // review with the history of the changed lines
    "providerFailover": { "to": "claude", "afterFailures": 2, "windowMinutes": 30 } // optional, off when absent
  }
}
```

With `history: true`, a review also reads which pull requests wrote the lines it
changes and what people said there, so it can tell when a change undoes a
recorded decision. Before a protocol review (the default codex provider), the
gateway runs `mra why <project> --capture-diff <base>...<head> --json` in the
review's workspace with the pinned review token. That step looks the history up on
GitHub and is stopped after 150 seconds; the progress bar shows it as
`讀取相關 PR 歷史`. The review then runs with `MRA_REVIEW_WHY=1` and reads only
what was captured. A capture that fails, runs out of time, or meets an mra without
`--capture-diff` is one line in the gateway log and nothing in Slack; the review
still runs with history and says what it could not read. On the legacy path mra
looks the history up inside the review itself. With `history` off or absent, no
capture runs and `MRA_REVIEW_WHY` is removed from the review's environment even
when the gateway's own environment sets it. The setting is read for each review,
so no restart is needed. A history capture adds `history: {captured, prs, stopped, ms}`
or `history: "failed"` to that review's `review.posted` or `review.skipped`
event; `durationMs` stays the review's own time.

With `providerFailover` set, new reviews run on claude while codex cannot be
used (rate-limited, or its CLI missing). A codex review that ends in
`provider_unavailable` counts as one failure. The gateway retries codex once
first, except when that failure is the one that opens the breaker: claude takes
the review over, so codex is not run a second time. After `afterFailures` (default 2) in a row, the last one
within `windowMinutes` (default 30), the next review starts on claude. Once the
window has passed, the next review goes to codex as a probe: a posted review
closes the breaker, another failure opens it again at once. The review that hits
the limit still fails; only the ones after it move. When that failure is the one
that opens the breaker, the gateway reruns the same PR once on claude by itself and
tells the thread ("已自動改用 claude 重跑"), so nobody has to post the link again.
That rerun is a run of its own (its own claim, slot and path), and a claude run
that fails is not rerun again. The count lives in memory, so
a gateway restart clears it. Only `providerMode: "codex"` is affected, and the
setting is read for each review.

When it starts, the gateway looks for the CLIs its review configuration can use
(`codex`, `claude`) on its own PATH. Under launchd that is the PATH in the
service's plist, which `gateway doctor` in a terminal does not see. A missing
one is logged, written as a `review.tools-missing` event (`missing: [...]`) and
sent to each admin as a DM.

claude needs a login mra can read: set `MRA_CLAUDE_CONFIG_DIR` in the gateway's
environment to pin which one.

Which path a claude review takes depends on the installed mra. An mra whose
`integration describe` lists `claude` among its providers runs claude on the
protocol path, in the same isolation as codex (an empty working directory, the
sanitized snapshot as its only other tree, no project settings or MCP servers,
read-only tools, the `sandbox-exec` profile, no GitHub token). PMK then posts the
review with the pinned token and its run marker, and a run that fails posts
nothing to the PR. An older mra lists codex alone, so claude stays on the legacy
path: mra posts the review itself as the host's `gh` account (without PMK's run
marker), and a run that fails leaves a neutral REVIEW_INCOMPLETE review on the PR.

Neither path lets an approve rest on a claude review unless
`review.approval.allowClaudeProvider` is `true` (default `false`). The isolation
says what the model could read, not how often it finds a real blocker, and that
has not been measured. With the setting off, a clean claude review says so in its
result line, and replying `approve` names the same reason. On the legacy path
approve stays impossible even with the setting on, because there is no artifact
for it to rest on. `pmk doctor` warns while the setting is on.

Admins can switch the provider from Slack DM without restarting the gateway:
`/pmk admin review provider codex`, `/pmk admin review provider claude`,
`/pmk admin review provider fallback`, or `/pmk admin review provider dual`.
Use `/pmk admin review status` to confirm the effective setting.
GitHub APPROVE publication currently has a release veto, so
`/pmk admin review approval enable` refuses to enable it. `:cr:` and `:a:`
analysis remain available. The veto can be removed only after cross-process
policy locking ships; repository readiness will still require protocol v1,
expected identity, allowlist, stale-review dismissal, and latest-push approval.

Workspace members who are **not** blocklisted can trigger `:cr:` review. GitHub
approve (`:a:` reaction/message or thread `approve`) and forced rerun are PMK-admin only;
the bot posts under its pinned gh identity (`expectedGhUser` guards against posting
as the wrong account). Private-repo default-deny and the allowlist are checked
**before** any work starts.

## Knowledge threads

Resolved incident threads ("fixed in the new version, reports from 07/14
are correct") hold answers that are in no pull request. The gateway can keep
them verbatim, from channels you list. This release sets up and captures;
answering from them comes later.

List a channel, in Slack or from the host:

```text
/invite @pmk                                   (in the channel)
/pmk admin knowledge channel acme-ads          (in the same channel; the answer arrives in your DM)
pmk knowledge channel add C0123ABCD --project acme-ads
pmk knowledge channel list
```

Adding reads a thread in the channel first and saves only when that works.
If it cannot, it names the one step: invite the bot, add the scope Slack
named (`channels:history` for public channels, `groups:history` for private
ones), or check the channel id.

Capture threads by link, or a file of links (one per line, `#` comments):

```text
pmk knowledge capture-thread https://acme.slack.com/archives/C0123ABCD/p1700000000000100
pmk knowledge capture-thread --from eval-sources.txt --project acme-ads
/pmk admin knowledge capture <link> <link>
```

Each link gets one line: `captured C0123ABCD/1700000000.000100: 12 messages, complete`,
or `blocked …` with the step that blocks it. `--project` adds a channel that
is not listed yet, after the same read check. `pmk knowledge forget-thread
<link>` (or `/pmk admin knowledge forget <link>`) deletes a capture.

`pmk gateway doctor` lists under `setup` everything still waiting on you:
listed channels the bot cannot read, scopes they need, and projects with no
repository of that name in the mra workspace.

## Where this sits in the 30-day path

Onboarding is the **Week 1** milestone in the README adoption path.
By Week 2 you run the full knowledge loop end-to-end (ask → `mra-ask`
→ escalation → absorb → reuse), walked through in the
[gateway lifecycle](./lifecycle).
