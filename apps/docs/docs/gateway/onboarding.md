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
These distinctions drive the `stop` and `restart` decision trees below.

### `pmk gateway status`

Reads persisted state from disk — no live socket access required. Works
even when the gateway is down.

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

**Why `status` never says healthy:** the CLI reads only files on disk
and cannot see inside the live process. It can confirm the pid is alive
and the heartbeat is fresh, but cannot confirm the Slack Socket Mode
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
does not help here: it sees `current` already in place and does not
restart. A process started by an older build does not report its release.

**`--json`** prints one object: `level`, `pid`, `phase` (`starting`,
`ready`, or `null` when no process is alive), `supervised`,
`serviceLabel`, `heartbeatAgeSeconds`, `uptimeSeconds`, `release`
(`running`: a release name, `"unknown"`, or `null`; `current`: a release
name or `null`), `turnsLast30m`, `lastOfflineReason` and `mraWorkspace`.
`status` always exits 0, whatever the gateway's state: read `level`.

**Verdict legend:**

| Emoji | Level | Condition |
|---|---|---|
| 🔴 | down | pid dead or heartbeat stale (≥ 60 s) |
| 🟡 | degraded | heartbeat aging (30–60 s), or a socket problem seen by `/pmk admin doctor` |
| 🟢 | running | pid alive + fresh heartbeat; socket state not visible from the CLI |
| 🟢 | healthy | only reachable via `/pmk admin doctor` (live socket confirmed) |

`status` never resolves `{cmd}` or `{env}` secret references in
`gateway.json` — it reads raw config for metadata only.

### `pmk gateway stop`

Stops the gateway cleanly. Auto-detects whether the process is
supervised by launchd and takes the appropriate path.

```
pmk gateway stop
```

**Decision tree:**

1. **launchd-supervised** (run-state says `supervised: launchd`, or the
   service is currently loaded) → `launchctl bootout gui/<uid>/com.pmk.gateway`
   — launchd tears down the unit; KeepAlive is suspended until next load.
2. **Not running, no plist loaded** → prints "gateway is not running."
   with no side effects.
3. **Standalone process** → sends `SIGTERM` then polls every second for
   up to 95 seconds, confirming the pid is gone. A standalone gateway
   drains in-flight turns for up to 90 s and is forced to exit at 94 s.

If a plist is installed on disk but is already booted-out, `stop` does
not issue a redundant `bootout`.

### `pmk gateway restart`

Restarts the gateway. Like `stop`, it auto-detects the supervision mode.

```
pmk gateway restart
```

**Decision tree:**

1. **Service loaded in launchd** → `launchctl kickstart -k gui/<uid>/com.pmk.gateway`
   (terminates the old unit and starts fresh in one step).
2. **Plist installed but NOT loaded** → `launchctl bootstrap gui/<uid> <plist>`
   (RunAtLoad brings it up). `kickstart` on an unloaded service would error —
   this is why `restart` uses `bootstrap` here, not `kickstart`.
3. **Standalone** → `SIGTERM` the live process, then spawns a detached
   `gateway start`, then polls the run-state file until the new process
   writes `phase: "ready"` — confirming Slack is connected, not just
   that the process started (`phase: "starting"` is written earlier and
   must not be mistaken for success). Times out after 15 s with a hint
   to check `~/.pmk/logs/gateway.err.log`.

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

Never run `bootout` and `bootstrap` back to back: bootout returns while the job is still unloading, launchd refuses the bootstrap, and the service stays down. `install-service` asks launchd with `launchctl print`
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
  under launchd; the process is forced to exit at 58 s).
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

After a switch, `deploy` waits up to 90 s (the plist's 60 s exit
timeout plus 30 s to connect) for a new process to report `ready`. If none does, it restores the links and restarts the previous
release. Each outcome is written to the events log as `gateway.deployed`
or `gateway.rollback`, with `live` naming the release that is running.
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
    "ghToken": ""              // pinned review token (falls back to github.token)
  }
}
```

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

## Where this sits in the 30-day path

Onboarding is the **Week 1** milestone in the README adoption path.
By Week 2 you run the full knowledge loop end-to-end (ask → `mra-ask`
→ escalation → absorb → reuse), walked through in the
[gateway lifecycle](./lifecycle).
