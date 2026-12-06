# Gateway service commands from a state model

Issue #138. Commands: `stop`, `restart`, `activate` (and `rollback`, which is `activate`), `install-service --load`, `install-service --uninstall`.

## Goal

An operator or agent running these commands is never left with the service down without being told, never gets two bots on the Slack connection, never sees success that did not happen, and can interrupt any command and read the state that remains.

## The premise this design changes

The parked branch put a `bootout` and a `bootstrap` in one command (reload). Every failure between the two (a bootout that returns while the job is still unloading, a bootstrap refused with `Input/output error`, a timeout, an interrupt) left the service down, and each review round found one more such state. Here **a command changes launchd at most once**. Reloading a changed plist stays the hand-run steps that `doctor` and `install-service` print (bootout, wait until `launchctl print` reports the service gone, bootstrap). An interrupted command leaves a state, never a half-done sequence.

## What is observed

Success and every decision come from observation, never from a launchctl exit code alone.

```
Job   = absent                         launchctl print exits 113 ("Could not find service"), measured
      | loaded { path, args, pid? }    print succeeded and parsed: path = plist it was loaded from,
                                       args = the program arguments launchd will run, pid when running
      | unknown { reason }             any other exit, a timeout, or output that does not parse

Proc  = none                           no runtime.json, or its pid is not alive
      | gateway { pid, startedAt, phase, supervised, release? }
                                       runtime.json pid alive AND `ps -o lstart=,command=` shows it runs
                                       `gateway start` AND startedAt is from 1 s before to 16 s after
                                       the start ps shows
      | foreign { pid }                pid alive but ps shows a command other than `gateway start` (pid reuse)
      | unknown                        runtime.json cannot be read or parsed, ps cannot answer, or the pid
                                       runs `gateway start` but started at another time than recorded

Plist = ours                           ~/Library/LaunchAgents/com.pmk.gateway.plist exists
      | none
```

`ps` reports the start floored to the second, so a process's own start falls in the second after the ps time; 1 s of slack covers clock rounding the other way. The window extends 15 s further because earlier builds stamped startedAt after loading config, later than the process start: without it, rollback or recovery to such a build could never confirm it ready. A gateway that reuses the pid within those 15 s of the recorded start is accepted as that gateway: not guarded.

Measured `launchctl print` exits on macOS: 113 for a label not loaded (`Could not find service`), 112 for a missing domain, 64 for a malformed argument. Only 113 is `absent`. `ps -o lstart=` follows the locale, so it is run with `LC_ALL=C`.

`Job.loaded` is **ours** when `path` equals the installed plist path, **foreign** otherwise (another HOME, a test, a second checkout).

`Proc.foreign` is treated as `none` for every decision, and is never signalled. `Proc.unknown` is never signalled and nothing is started beside it. A job launchd runs is still stopped or restarted through launchd when Proc is unknown: launchd acts on its own process, so runtime.json is not needed there.

Job `args` decide whether launchd runs `releases/current`: the plist on disk can differ from what launchd loaded until a reload.

## Readiness

A restart succeeded when, within its deadline, launchd lists the job with a pid, runtime.json names that same pid with `phase: "ready"`, ps confirms the record names that process (as above), and runtime.json's startedAt (the process's own start, in milliseconds) is later than the moment the action began. ps alone cannot decide "after": a process started earlier in the same second shows the same ps time. A ready record from any earlier process, even one whose pid was reused, is not readiness. For a standalone start, the spawned child's pid replaces launchd's pid.

## Deadlines

Every wait is measured on a clock (`now()`), never by counting iterations. `launchctl print` has a 5 s timeout; a mutating launchctl call has a 30 s timeout. A mutating call that times out or fails is followed by one observation, and the decision is made from that observation. A deadline bounds the wait, not the truth: a readiness observed after it is still reported.

| Wait | Deadline |
|---|---|
| launchd unloads after bootout | ExitTimeOut (60 s) + 10 s |
| new process ready after kickstart or bootstrap | ExitTimeOut (60 s) + 30 s |
| standalone process exits after SIGTERM | 95 s (its 94 s deadline + 1) |
| spawned standalone process ready | 30 s |

## One command at a time

Every command that may change the service takes `~/.pmk/gateway/control.lock` first (created with O_EXCL, holding the pid and start time). It holds the lock through observation, the action, every wait and any recovery. A second command finds the lock held and refuses with the holder's pid.

A lock whose holder is no longer that process is stale and is replaced, and the message says so. Replacing runs under `control.lock.reclaim`, created with O_EXCL: inside it the command reads the lock again and removes it only if it still holds exactly the stale content read before, then creates its own with O_EXCL. A lock whose holder is alive is never removed or moved. A command that finds the guard refuses; a guard older than 10 s was left by a command that stopped mid-reclaim, so it is removed, the message says so, and that command changes nothing.

Right before each `bootout`, `kickstart` and `bootstrap`, the command reads the Job again and goes ahead only if it is still what the decision assumed: our job loaded (bootout, kickstart) or no job (bootstrap). Otherwise it reports `changed` (1), naming the Job it saw, and changes nothing more.

## Commands

Each row is checked top to bottom; the first that matches decides. "Refuse" changes nothing and exits 1 with a message that names the observed state and what to run. Every row whose action calls bootout, kickstart or bootstrap can also end `changed` (1), from the re-read above; the tables do not repeat it.

### stop

| Observed | Action | Outcome (exit) |
|---|---|---|
| Job unknown | refuse | `unknown` (1) |
| Job loaded, foreign | refuse | `foreign-job` (1) |
| Job loaded, ours | bootout once; wait until Job absent AND the gateway process observed before the action has exited AND the pid launchd listed before the bootout no longer runs `gateway start` (runtime.json may be missing while it drains) | `stopped` (0) · either not true at deadline: `stopping` (1) · bootout failed and Job still loaded: `failed` (1) · Job absent but a standalone gateway still runs: `standalone-running` (1) |
| Proc unknown | refuse | `unknown` (1) |
| Job absent, Proc gateway supervised by launchd | none (launchd is unloading it) | `stopping` (1) |
| Job absent, Proc gateway standalone | SIGTERM; wait for exit | `stopped` (0) · `still-running` (1) |
| Job absent, Proc none | none | `not-running` (0) |

### restart

| Observed | Action | Outcome (exit) |
|---|---|---|
| Job unknown | refuse | `unknown` (1) |
| Job loaded, foreign | refuse | `foreign-job` (1) |
| Job loaded, ours, no pid, Proc gateway standalone | refuse: launchd would start a second gateway beside it | `standalone-running` (1) |
| Job loaded, ours, no pid, Proc gateway (launchd) or unknown | refuse: cannot confirm no other gateway runs | `unknown` (1) |
| Job loaded, ours | kickstart -k once; wait for readiness until the deadline, also when the kickstart call errored or timed out | `restarted` (0) · `not-ready` (1), which says whether the old process is still running and ready |
| Proc unknown | refuse | `unknown` (1) |
| Job absent, Proc gateway supervised by launchd | refuse (launchd is still unloading it) | `stopping` (1) |
| Job absent, Plist ours, Proc gateway standalone | refuse: starting launchd beside it would run two bots | `standalone-running` (1) |
| Job absent, Plist ours, Proc none | bootstrap once; wait for readiness | `restarted` (0) · `not-ready` (1) · bootstrap failed and Job still absent: `failed` (1) |
| Job absent, Plist none, Proc gateway standalone | print "if this is interrupted, start it with `pmk gateway start`"; SIGTERM; wait for exit; only then spawn and wait for readiness | `restarted` (0) · old process did not exit: `still-running` (1), nothing spawned · `not-ready` (1) |
| Job absent, Plist none, Proc none | spawn; wait for readiness | `restarted` (0) · `not-ready` (1) |

A bootstrap that fails is followed by one observation: if launchd now lists the job (the bootstrap landed but its call reported an error), the wait for readiness continues.

### activate

Refuse an unbuilt release. `already-current` only when `current` names it and Proc is a ready gateway reporting that release. `links-only` when the loaded Job's `args` (not the plist on disk) do not run `releases/current`; with Job absent, the plist on disk decides. Otherwise it flips the links and calls **restart**. `activated` needs `restarted` **and** the new process reporting the target release.

If restart refused (`unknown`, `foreign-job`, `stopping`, `standalone-running`, `changed`, lock held), activate restores the links and reports it; nothing was changed. With no `current` before, restoring is removing the `current` link it created, if it still names the release. A restart that throws is a restart that may have changed something, handled as the failed start below. Otherwise it restores the links (only if they still name what this activate wrote) and observes again: if a ready gateway reports the previous release, it stops there (`rolled-back` without a restart). Otherwise it calls restart once to recover, and reports `rolled-back` only when the recovered process reports the previous release.

When `current` already names the release but the running release differs (a switch interrupted before its restart), activate restarts instead of returning `already-current`.

### install-service --load

Writes the plist, then observes Job:

| Observed | Action | Outcome |
|---|---|---|
| unknown | none; print the reload steps | `written` (1) |
| loaded, ours | none; print the reload steps (kickstart keeps the loaded definition) | `written` (0) |
| loaded, foreign | none; say another plist holds the label, give no reload steps | `written` (1) |
| absent, Proc gateway (any) | none: a gateway already runs; say how to stop it first | `written` (1) |
| absent, Proc unknown | none | `written` (1) |
| absent, Proc none | enable (changes only the override, starts nothing), re-read Job, then bootstrap once | `loaded` (0) · bootstrap failed and Job still absent: `written` (1) with the hint · Job no longer absent after enable: `changed` (1), not bootstrapped |

It does not wait for readiness; it says `pmk gateway status` shows when the gateway is ready.

### install-service --uninstall

| Observed | Action | Outcome (exit) |
|---|---|---|
| Job unknown | refuse | `unknown` (1) |
| Job loaded, foreign | delete our plist only | `uninstalled` (0), names the foreign job left loaded |
| Job loaded, ours | bootout once; wait as `stop` does; delete the plist | `uninstalled` (0) · not all at deadline: plist deleted, `stopping` (1) · a standalone gateway still runs: plist deleted, `standalone-running` (1) · `changed` (1): the plist is kept |
| Job absent | delete the plist | `uninstalled` (0) |

## Guarantees, checked against the tables

1. **Never down without saying so.** The actions that stop the service are `stop` and `uninstall` (asked for), `kickstart -k` (launchd starts the job again itself), and the standalone restart, which says before it stops the process how to start it if interrupted. No command boots out and then depends on its own bootstrap.
2. **Never two bots.** launchd is started (bootstrap, or kickstart of a job with no pid) only when no other gateway is recorded; a standalone process is spawned only when Job is absent, Plist is none and the old process is confirmed gone.
3. **No false success.** `stopped`, `restarted`, `loaded` and `uninstalled` are reported only from observation.
4. **Interrupt-safe.** Each command makes at most one launchd change, so an interrupt leaves an observable state, which `status` and `doctor` report.
5. **Never someone else's job.** A foreign job and a foreign pid are never acted on.

## What is not guaranteed

- A launchctl change made outside these commands (by hand, or by a process that does not take the control lock) between the re-read of the Job and the launchd call right after it.
- Two commands that both find the same reclaim guard older than 10 s: one may remove a guard the other has just created. This needs a command that stopped mid-reclaim and two commands arriving more than 10 s later within the same moment.
- Two `pmk gateway start` run by hand at the same moment: the gateway's own start check is not exclusive. Every start these commands make holds the control lock.
- A command killed with SIGKILL prints nothing; the state it leaves is what `status` and `doctor` show.
- A job launchd throttles after repeated crashes may start later than the deadline; `not-ready` says the start is not confirmed, not that it will not happen.

## Tests

- A table test enumerates every combination of Job × Proc × Plist for each command and checks the decision against the tables, plus the guarantees as properties (at most one mutation; no spawn unless Job absent and Plist none; no bootstrap unless Proc none; never act on unknown or foreign).
- Executor tests run each command against a fake launchd (stateful: unload delay, bootstrap refused while unloading, timeouts) and a fake clock, covering every outcome in the tables.
- The lock test starts two other commands at every file step of one stale-lock reclaim and checks that at most one command runs.
- `node --test` already refuses real launchctl changes, signals and spawns (#136).

## Out of scope

A `reload` command. A plist from a generator that did not set `PMK_SERVICE` takes the standalone exit budget.
