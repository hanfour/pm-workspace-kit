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
                                       `gateway start` AND startedAt >= the start ps shows - 1 s
                                       (no upper bound)
      | foreign { pid }                pid alive but ps shows a command other than `gateway start` (pid reuse)
      | unknown                        runtime.json cannot be read or parsed, ps cannot answer, or the pid
                                       runs `gateway start` that started more than 1 s after startedAt

Plist = ours                           ~/Library/LaunchAgents/com.pmk.gateway.plist exists
      | none
```

This answers one question: was runtime.json written by the process now running this pid? Any earlier process with the same pid exited before the current one started, so its startedAt is earlier than the current one's start, less ps's 1 s floor (ps floors the start to the second; 1 s covers clock rounding the other way). A late stamp only makes startedAt larger: builds before these commands stamp it after loading config and up to two 10 s `{cmd}` secrets, so 20 s and more after the start. There is therefore no upper bound. A gateway at that pid that started more than 1 s after startedAt is Proc unknown. An earlier process with the same pid that started within the same second as the current one is not told apart: not guarded.

startedAt does not answer "did this process start before or after the action": a late stamp can put an old process's startedAt after the action. Readiness answers that from launchd's pid instead.

Measured `launchctl print` exits on macOS: 113 for a label not loaded (`Could not find service`), 112 for a missing domain, 64 for a malformed argument. Only 113 is `absent`. `ps -o lstart=` follows the locale, so it is run with `LC_ALL=C`.

`Job.loaded` is **ours** when `path` equals the installed plist path, **foreign** otherwise (another HOME, a test, a second checkout).

`Proc.foreign` is treated as `none` for every decision, and is never signalled. `Proc.unknown` is never signalled and nothing is started beside it. A job launchd runs is still stopped or restarted through launchd when Proc is unknown: launchd acts on its own process, so runtime.json is not needed there.

Job `args` decide whether launchd runs `releases/current`: the plist on disk can differ from what launchd loaded until a reload.

## Readiness

Two questions, answered separately.

- **Did this process start because of the action?** launchd: the pid launchd lists now differs from the pid it listed in the re-read right before the action; if it listed none then, any pid it lists now counts. Standalone: the pid is the spawned child's.
- **Is it ready?** Proc is `gateway` for that pid (so runtime.json was written by the process now running it, above) with `phase: "ready"`.

A restart succeeded when both hold within its deadline. A kickstart that did nothing leaves launchd's pid as it was, so a process that was already running is never confirmed, however late it stamped startedAt. A ready record left by a dead process whose pid the new process reuses is Proc unknown until the new process writes its own.

## Deadlines

Every wait is measured on a clock (`now()`), never by counting iterations. `launchctl print` has a 5 s timeout; a mutating launchctl call has a 30 s timeout. A mutating call that times out or fails is followed by one observation, and the decision is made from that observation. A deadline bounds the wait, not the truth: a readiness observed after it is still reported.

| Wait | Deadline |
|---|---|
| launchd unloads after bootout | ExitTimeOut (60 s) + 10 s |
| new process ready after kickstart or bootstrap | ExitTimeOut (60 s) + 30 s |
| standalone process exits after SIGTERM | 95 s (its 94 s deadline + 1) |
| spawned standalone process ready | 30 s |

## One command at a time

Every command that may change the service takes `~/.pmk/gateway/control.lock` first (created with O_EXCL, holding the pid and start time). It holds the lock through observation, the action, every wait and any recovery. A second command finds the lock held and refuses (exit 1) with the holder's pid. A command removes only the lock it created, after reading it back.

No command removes or replaces a lock it did not create. Removing a file after checking its content is never atomic: a command that checked a stale lock and then paused could remove a live lock another command took meanwhile. When the holder is provably gone (ps says its pid is gone, or the pid runs a process that started more than 1 s after the holder's recorded start, the identity rule above), or the lock is empty or does not parse, the refusal says so and gives the command to remove it, `rm ~/.pmk/gateway/control.lock`, which is safe only if no pmk gateway command runs. When ps cannot answer, the holder counts as running.

Right before each `bootout`, `kickstart` and `bootstrap`, the command reads the Job again and goes ahead only if it is still what the decision assumed: our job loaded (bootout, kickstart) or no job (bootstrap). Otherwise it reports `changed` (1), naming the Job it saw, and changes nothing more.

## Commands

Each row is checked top to bottom; the first that matches decides. "Refuse" changes nothing and exits 1 with a message that names the observed state and what to run. Every row whose action calls bootout, kickstart or bootstrap can also end `changed` (1), from the re-read above; the tables do not repeat it.

### stop

| Observed | Action | Outcome (exit) |
|---|---|---|
| Job unknown | refuse | `unknown` (1) |
| Job loaded, foreign | refuse | `foreign-job` (1) |
| Job loaded, ours | bootout once; wait until Job absent AND Proc is not a gateway AND the gateway process observed before the action has exited AND no pid launchd listed for the job in any observation of this command (the first, the re-read before the bootout, each poll) still runs `gateway start` (launchd may restart the job meanwhile, and runtime.json may be missing while it drains) | `stopped` (0) · either not true at deadline: `stopping` (1) · bootout failed and Job still loaded: `failed` (1) · Job absent but a standalone gateway still runs: `standalone-running` (1) |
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
- A command that crashed or was killed leaves its lock; every later command refuses until an operator removes it by hand, as the refusal says.
- A restart where launchd's new process gets the same pid as the one launchd listed before the action is never confirmed ready (`not-ready`, a false negative). Where launchd restarts the job on its own (a crash) between the re-read and the kickstart, the process it started counts as started by the restart.
- Two `pmk gateway start` run by hand at the same moment: the gateway's own start check is not exclusive. Every start these commands make holds the control lock.
- A command killed with SIGKILL prints nothing; the state it leaves is what `status` and `doctor` show.
- A job launchd throttles after repeated crashes may start later than the deadline; `not-ready` says the start is not confirmed, not that it will not happen.

## Tests

- A table test enumerates every combination of Job × Proc × Plist for each command and checks the decision against the tables, plus the guarantees as properties (at most one mutation; no spawn unless Job absent and Plist none; no bootstrap unless Proc none; never act on unknown or foreign).
- Executor tests run each command against a fake launchd (stateful: unload delay, bootstrap refused while unloading, timeouts) and a fake clock, covering every outcome in the tables.
- The lock tests check that a lock this command did not create is never removed or replaced, whether its holder runs, is gone, or cannot be read, and that the refusal gives the `rm` command only when the holder is provably gone or unreadable.
- The fake launchd has processes that stamp startedAt late. Tests cover a kickstart that did nothing while launchd's process stamps late (not-ready), a restart and a rollback to a late-stamping build (confirmed ready), and a stale ready record whose pid the new process reuses (not readiness until the new process writes its own).
- `node --test` already refuses real launchctl changes, signals and spawns (#136).

## Out of scope

A `reload` command. A plist from a generator that did not set `PMK_SERVICE` takes the standalone exit budget.
