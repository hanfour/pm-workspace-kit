---
sidebar_position: 99
---

# Changelog

All notable changes to **pm-workspace-kit** are documented here.

The format is loosely based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Each release also has a longer narrative on [GitHub Releases](https://github.com/hanfour/pm-workspace-kit/releases) with rationale, dogfood notes, and test plans.

## [Unreleased]

## [v0.51.0] — 2026-12-28 — The confirming review a measured method asks for, and a new review takes back an earlier approve offer

### Added

- **The confirming review.** When mra reports a method as "this reviewer, confirmed by that one" and the first review is clean on the protocol path, the gateway runs an independent protocol review by the confirming provider of the same commit. It is sent the first review's own request, so it never sees the first review's findings. Both clean: approve is offered and the offer records who confirmed it. The confirming reviewer finds a blocker: no offer, its findings are posted to the pull request as a plain COMMENT review marked as the confirming review. It cannot run or finish (provider unavailable, out of time, incomplete, missing CLI, the head moved): no offer, Slack says why, and the first review stays as posted.
- The approve step asks the rule again: a method that needs confirmation by a provider is met only by an offer that provider confirmed.
- Event `review.confirmation` (confirmed, blocked or unfinished with its cause), and `method` on `review.approved`.

Nothing starts a confirming review until mra reports such a method, which needs a qualification file on the host. Under the name rule, and for a method that needs no confirmation, no second review runs.

### Changed

- **A posted review takes back the approve offer an earlier review of the same pull request earned**, in every thread, and saves its own if it earns one. Before, a rerun that found a blocker left the earlier offer approvable for up to 24 hours. This applies under every rule.
- A method whose confirming reviewer is the reviewer itself is not a rule and approves nothing.

### Known limits

- A confirming review that did not finish cannot be retried on its own: `:cr:` on the same commit answers "already reviewed". An admin `rerun <url>` or a new commit starts over.
- A shutdown during a confirming review reports the review as interrupted and suggests `retry`, which then answers "already reviewed".

## [v0.50.0] — 2026-12-24 — An approve follows what mra has measured, when mra reports it

### Changed

- **Whether a finished review can be approved follows mra's report.** `mra integration describe` may now list `approvalMethods`: the ways of reviewing that passed measurement (a provider alone, or a provider confirmed by a second one). When the list is there it is the whole rule. A review on a provider listed alone can be approved; one listed only with a confirming provider is not offered yet (confirming reviews are a later change); one that is not listed is not offered, and Slack says its way of reviewing has not passed measurement. `review.approval.allowClaudeProvider` has no effect under this rule.
- **Nothing changes until mra reports the list.** mra reports it only once the operator keeps a qualification file. Without it the rule is the one before: codex can be approved, claude only with `allowClaudeProvider`.
- The approve step asks the rule again before any GitHub call, so an offer saved under one rule is not approved under another. A refusal there does not use up the authorization.
- A probe of mra that returns nothing approves nothing until it answers.

### Added

- `gateway doctor` shows which rule is in force: `approvalRule=legacy (by provider name)` or `approvalRule=measured (...)`, and warns when `allowClaudeProvider` is on under the measured rule.

## [v0.49.4] — 2026-12-24 — A review moves to claude after one failed codex run, and a missing model CLI is reported at start

### Fixed

- **A review moves to claude after one failed codex run, not two.** With `review.providerFailover` set, a codex review that ended in `provider_unavailable` was retried on codex after a 60-second wait, and only the second failure started the rerun on claude. When the first failure is the one that opens the breaker, the gateway now skips the codex retry and starts the claude run at once. A failure that does not open the breaker is retried as before.
- **The gateway says at start when it cannot find `codex` or `claude`.** mra starts the model CLI by name, through the PATH of the gateway process; under launchd that is the plist's PATH, which `gateway doctor` run from a terminal does not see. On 2026-12-23 the plist's node directory was replaced, `codex` had been installed in the old one, and every review failed until someone read the log. The gateway now checks its own PATH when it starts: a missing CLI is logged, recorded as a `review.tools-missing` event and sent to each admin as a DM.
- **The failover messages no longer say codex was rate-limited.** A review also moves to claude when codex cannot start, so the thread now reads "codex 目前無法使用".

## [v0.49.3] — 2026-12-24 — A restart checks the program first, and the gateway loads no known advisories

### Fixed

- **`doctor` no longer reports its own time limit as a network failure.** The setup section gives its Slack checks one shared deadline. When that deadline passed a moment before the section's own timer fired, the channel check threw "timeout", the read check classified it like any Slack error, and the report said "the request to Slack failed (unexpected error); check the network and run it again" for a request that had never been sent. A deadline is now its own error (`SlackDeadlineReached`) that the read check lets through, so the line reads "not checked: timeout". A request cut off by the deadline while in flight is treated the same way. Found through a test that failed once on a slow CI machine.

- **A restart is refused when launchd would start a program that is gone.** launchd keeps the definition it loaded. On 2026-12-23 it still named a node that had been removed while the plist on disk already named the new one; the running gateway was fine until `gateway deploy` restarted it, launchd answered 78 (EX_CONFIG), the rollback failed the same way, and the gateway was down for about 6 minutes. `restart`, `activate`, `deploy` and `rollback` now check that the loaded definition's program can be run, refuse with `stale-definition` before changing anything (links restored), and print the reload steps.

### Changed

- **Every line the gateway writes to its own log starts with the time.** `gateway.out.log` had none: launchd adds no timestamps, so the log could say that two failover reviews had been rejected and not when. Lines are now `2026-12-23T14:41:07.918Z [pmk-gw] …`, UTC, in the form the events log uses. Lines from the Slack SDK are unchanged.

### Security

- **Dependencies the gateway loads: 16 known advisories to 0.** `npm audit --omit=dev` over `packages/{cli,llm,rag,shared}` (what a gateway release installs) reported 2 critical, 10 high and 4 moderate, among them `ws`, `axios` and `follow-redirects` on the Slack connection. All are fixed within their current major versions; `ws` 8 and `qs` are pinned by `overrides` so a lockfile regenerated by the release script keeps them. The whole workspace goes from 87 to 55; what remains is in the docs site and desktop build tooling and needs major upgrades (Electron 41 to 45, `simple-git` 3 to 4, parts of the Docusaurus toolchain).

### Tests

- **A test process leaves nothing in the temp directory.** The preload gave every test process a throwaway HOME and never removed it, and 79 test files make temp directories of their own, most without removing them: one run of the `packages/cli` suite left 302 directories behind, and by 2026-12-24 the operator's temp directory held 16,997 `pmk-test-home-*` and 9,640 `pmk-safe-home-*`. The preload now owns one directory per test process, puts HOME and the temp directory inside it, and removes it when the process ends. Measured on the same suite: 302 left behind before, 0 after.

- **The desktop smoke test types only after select-all has taken effect.** `desktop production build` failed about once in 20 runs and passed when run again. The test sent select-all as key events and the text with `insertText`; the two do not travel together, so the text could arrive first and be added to the document instead of replacing it. Run 72 times before the change: 3 failures. 144 times after: 0. A wait that times out now also says what the editor and the preview showed.

## [v0.49.2] — 2026-12-23 — A claude review on the protocol path is accepted

### Fixed

- **A protocol artifact is checked against the provider that was asked for.** Since v0.49.0 a claude review runs on the protocol path, but the artifact's integrity check still asked for `codex` whoever had been asked to review. Every claude review on that path ended "invalid mra protocol artifact (failed: providers)", so the failover from a rate-limited codex could not produce a review; the gateway log shows it for two pull requests. `evaluateProtocolArtifact` now takes the provider the request named. An artifact from a provider that was not asked for is still invalid, in both directions.

## [v0.49.1] — 2026-12-23 — An account failure may be an expired claude login

### Fixed

- **The reply for a model account failure no longer names codex alone.** mra now reports why a claude review failed: a login that is missing, expired or revoked arrives as `provider_account`, and one that is missing or already expired before the review as `provider_auth_missing`. The reply for `provider_account` said "codex 帳號目前無法使用", which named the wrong provider when the review ran on claude as the failover; it now covers both and says to log in again on the machine that runs the gateway. `provider_auth_missing` was not a known code, so its reply carried neither a code nor a meaning; it now has both. No behaviour change: both codes arrive not retryable, which already skipped the retry.

## [v0.49.0] — 2026-12-22 — claude on the protocol path, approve gated off

### Added

- **A claude review runs on the protocol path when the installed mra supports it.** The capability handshake now accepts `providers: ["codex", "claude"]` (it must list codex and only known names). On such an mra, `resolveReviewPath("claude")` returns `protocol`, so PMK posts the review with the pinned token and its run marker instead of mra posting it as the host's `gh` account, and a failed run no longer leaves a REVIEW_INCOMPLETE placeholder on the PR. An older mra lists codex alone and claude stays on the legacy path, so the failover keeps working. `fallback` and `dual` are unchanged. Needs the mra change that runs claude in the same isolation as codex (multi-repo-agent #112).
- **`review.approval.allowClaudeProvider` (default `false`).** A protocol claude review carries the same artifact as a codex one, so without a gate it would have been offered for approve. The isolation says what the model could read, not how often it finds a real blocker, and that has not been measured. With the setting off, a clean claude review gets no approve offer and its result line says why; the note is chosen by path (legacy: no artifact; protocol: the setting is off). `pmk doctor` warns while it is on.

## [v0.48.2] — 2026-12-22 — A claude review says why it cannot be approved

### Fixed

- **A review that ran on claude now says why it cannot be approved.** A claude run takes the legacy path, which has no protocol artifact for `approve` to rest on, so no approve offer is made. The result line only said "未執行 GitHub approve", and replying `approve` got "請先完成 `:cr:` review" right after a review had finished (erp#5105, 2026-12-22). The result line now says the review ran on claude and cannot be used to approve, and when codex was the configured provider it says to re-run `:cr:` once codex is back. The refusal to `approve` names the same reason. Reviews that ran on codex are unchanged.

## [v0.48.1] — 2026-12-22 — A rate-limited review reruns itself on claude

### Changed

- **A review whose failure opens the `providerFailover` breaker reruns itself once on claude.** Before, the person had to post the PR link again, and that second trigger was certain to run on claude anyway. The thread now says the rerun has started instead of asking for a retry. It follows the existing automatic rerun after a head change: its own claim, slot and workspace, and the provider is chosen again before the claim. A rerun that fails is not rerun again, and nothing changes while the breaker is closed or `providerFailover` is not set.

## [v0.48.0] — 2026-12-22 — Optional failover to claude while codex is rate-limited

### Added

- **`review.providerFailover` moves reviews to claude while codex is rate-limited.** Off when absent. A codex review that ends in `provider_unavailable` after its retry counts as a failure; after `afterFailures` (default 2) in a row, the last within `windowMinutes` (default 30), new reviews start on claude. Once the window has passed the next review goes to codex as a probe. The provider is chosen before the run is claimed, because the review path (protocol or legacy) and who posts follow from it and cannot change mid-run. The review that hits the limit still fails. claude runs on the legacy path: no PMK run marker, no `:a:` approval, and a failed run leaves a placeholder review on the PR. See [the review config](./gateway/onboarding).

## [v0.47.1] — 2026-12-22 — Longer wait before retrying a rate-limited review

### Fixed

- **A review the provider rate-limited is retried after 60 s, not 4 s.** When mra reports `provider_unavailable` (codex ran out of its own retries on a 429 or 5xx), the gateway used to retry after 4 s, which is shorter than a rate-limit window. Between 2026-12-21 07:50 and 2026-12-22, 7 of 7 such reviews failed again on the retry (super-dsp-2.0, erp, agent-iq). Other failures keep the 4 s wait. The 60 s value is an estimate, not measured ([#155](https://github.com/hanfour/pm-workspace-kit/pull/155)).

## [v0.47.0] — 2026-12-19 — Gateway recovery, review history and safer desktop imports

### Upgrade notes

- Let approvals and audio jobs finish. Stop all gateway and CLI writers sharing a home directory, back up the data, then upgrade them together. Older writers can reclaim a live authorization lock and cannot see new audio usage.
- Each UTC month now has one atomic audio ledger. The first operation imports the old files without deleting them. Reconcile usage before downgrading. See [audio quota and recovery](./gateway/lifecycle#audio-quota-and-recovery).
- Use Node.js 22.12 or newer for a full install with Electron. The CLI still supports Node.js 20.

### Gateway and desktop

- Admins can register an eligible GitHub repository from a Slack DM with `/pmk admin repos add <owner/repo>`. Existing review policy still applies.
- The gateway tracks continuous downtime across reconnect states. Live authorization locks survive slow requests, and a stale release cannot remove a successor's lock.
- Reopening a document during a save waits for the write. Diagram previews recover after syntax corrections, and search takes keyboard focus on open.
- Closing settings, leaving the data tab or selecting another backup invalidates an earlier import. Only the latest selection can ask to replace chat data.

### Added

- **A review can read the history of the lines it changes.** `review.history: true` in gateway.json (off when absent, read for each review) makes a review also see which pull requests wrote the changed lines and what people said there, so a change that undoes a recorded decision can be told. Before a protocol review the gateway runs `mra why <project> --capture-diff <base>...<head> --json` in the review's workspace, with the pinned review token and its own 150 s limit, and the progress bar shows `讀取相關 PR 歷史`; the review then runs with `MRA_REVIEW_WHY=1` and reads only what was captured. The review's own time limit is unchanged. A capture that fails, times out, prints no `io.mra.why-capture/v1` result, or meets an mra whose `why` has no `--capture-diff` is one gateway log line and nothing in Slack, and the review still runs with history. `mra why --help` is asked only of an mra whose `--help` lists `why`; a probe that cannot be read is asked again next time. On the legacy path mra looks the history up inside the review. With the setting off, `MRA_REVIEW_WHY` is removed from every review's environment, so a value in the gateway's own environment no longer reaches mra. `review.posted` and `review.skipped` carry `history: {captured, prs, stopped, ms}` or `history: "failed"` when a capture ran.
- **Point the gateway at incident-thread channels in seconds.** `knowledge.threadChannels: [{channel, project}]` in gateway.json, read on every use. Add a channel by typing `/pmk admin knowledge channel <project>` in it, or with `pmk knowledge channel add <channel id|message link> --project <p>`; `remove` and `list` (`/pmk admin knowledge channels`) go with it. Adding first reads a thread there and saves only if that works; otherwise it answers with the one missing step (invite the bot, add the scope Slack named, check the channel id). The write changes only that list, atomically, and keeps every other field and `{cmd}`/`{env}` reference as it was. A `knowledge`, `threadChannels` or `identifierPatterns` of the wrong type (an object or a string where a list belongs) is reported, never read as empty, and add/remove refuse to overwrite it. A rejected entry is named by its position and a fixed reason, such as `knowledge.threadChannels[2].channel is not a channel id (C… or G…)`. `/pmk admin knowledge channels` shows only that and writes the rejected value or the RegExp error, which quotes the pattern, to the gateway's local log. `pmk knowledge channel list` and `pmk gateway doctor` run on the host that holds gateway.json and show it too.
- **Capture threads by link, one or many.** `pmk knowledge capture-thread <link>... [--from <file>] [--project <p>]` and `/pmk admin knowledge capture <link>...` answer one line per link: captured with message count and status, the step that blocks it, or the write error for that link; the rest of the batch goes on. A link must come from the workspace the bot token belongs to (as `auth.test` reports it), and the stored permalink is built from that workspace. A link's `thread_ts` must be a Slack ts and the parent of the linked message, or the link is blocked. The reader pages `conversations.replies` to the end and says `complete`, `partial` with what is missing, or why the thread is unavailable. It is partial when Slack says more replies exist but gives no cursor, or returns fewer replies than the parent's `reply_count`; a partial read never replaces a complete capture. It waits the full `Retry-After` of a rate limit, up to 300 s of waiting per thread; past that the read stops and is partial. Each thread is stored verbatim under `~/.pmk/knowledge/threads/<channel>/<thread-ts>.json` with who wrote each message (person, bot including app and workflow posts, or this gateway), edits, file names (not contents), a hash per message, and the GitHub PRs, commits, issues and configured identifiers it mentions. `pmk knowledge forget-thread <link>` and `/pmk admin knowledge forget <link>` delete a capture and every file holding its text, and list the files they removed. A link with `thread_ts`, or a bare link with files stored under its ts, names the thread without a Slack read, so a thread Slack no longer has can still be forgotten; only a bare link to a reply is sent to Slack to find its parent. A link whose `thread_ts` differs from its message ts while that ts has files of its own (a capture, a copy, a temp file or a forget record) names two threads; forget refuses it, names both, and asks for each thread's own parent link. Capture and forget take a lock per thread file that names its holder (pid and start time) and is removed only by that holder. A lock whose holder is gone is never taken over: capture and forget for that thread are blocked with the lock's path, to remove by hand when no pmk knowledge command runs. Capture and forget are ordered by one store-wide counter, `~/.pmk/knowledge/threads/tickets.json`, changed only under its own lock of the same kind. Each capture command takes one ticket before its first Slack call, `auth.test` included, and every link in its batch stores that ticket with what it read; forget records the thread as forgotten at a new ticket, so a forget that lands anywhere after the command started wins. A capture is not saved when the thread was forgotten after its ticket (`not saved …: forgotten after this capture started`) or when a capture with a later ticket is already stored (`not saved …: a newer read is already stored`), so neither a forgotten thread nor an older read comes back, and no clock takes part. A `.generation` file left by an earlier build of this feature counts as a forget and is replaced. A capture written by an earlier build has no ticket; it counts as ticket 0, older than any read with one, so it stays valid and a partial read still never replaces it. Forget deletes the capture together with every `.corrupt-*` copy an earlier build set aside and the temp file of any write that stopped before its rename, so no forgotten text stays on disk. Reading a capture never copies it: a damaged capture, or one missing a field a reader uses (a `messages` list of objects with a `ts`, among others), stays where it is. Its ticket and completeness are unknown, so a capture never saves over it: it answers with the file and the forget command to run first. A forget deletes it. A damaged counter or forget record stops the command with the file to fix; it is never reset. `/pmk admin` reads the admin list from gateway.json on every command, so an admin removed there loses every admin command at once; a gateway.json that is missing, unreadable or not JSON admits no one, and the reply says which file and what to do. A gateway.json that cannot be loaded, because it does not parse or a field such as `version` or a token reference is invalid, reaches that reply, every other admin reply, a capture's answer and admin.log only as the file, the field, a fixed reason and the next step; the parser's message and the field's value go to the local log. The host's own outputs show both: the gateway's console log (a review config reload included), every `pmk` command's error line (in full, with line breaks shown as `\n`), and `pmk gateway doctor`'s config-file check, so a token reference with both `{env}` and `{cmd}`, or the line and column where the JSON breaks, stays visible on the host. Changing the channel list refuses a gateway.json the gateway could not load. A message link given to `channel add` or `channel remove` must come from the bot token's workspace, as for capture; a bare channel id is accepted as before. A link from another workspace is refused as `the link is from <link host>, a different Slack workspace than the bot token`; the token's workspace, which `auth.test` reports, goes only to the local log. The step for a channel the bot is not in says to invite this app's bot to that channel (`/invite`, then pick the app) and never quotes the bot's handle from `auth.test`. Every `/pmk admin` command answers: an error from a wrong-type config, a gateway.json that is not JSON, the thread store, a held lock or Slack comes back as a `:x:` reply with what to do next, and is written to admin.log. A Slack error reaches a reply or admin.log only when it is on this build's list of the error codes `auth.test`, `conversations.history`, `conversations.replies` and `conversations.info` document, quoted or turned into its step. Any other error, a response the Slack SDK could not parse included, becomes `Slack answered with an error this build does not know`, whatever it looks like; its body, which can quote thread text, goes only to the local log. A missing scope is named only when it is on the list of known Slack scopes; others become `plus scopes this build does not know (see the local log)`. A parent's `reply_count` is used, and quoted in a partial status, only when it is a whole number. Every message in a page Slack returns must have a Slack ts, and a Slack thread_ts when it has one; otherwise the page is not used and the read is unavailable or partial with `Slack sent a response that could not be read`, never quoting the value. A failed save names only the file error's code; the path and any other error's message go to the local log. Nothing answers from these threads yet.
- **`pmk gateway doctor` has a `setup` section**: every setting still waiting on the operator, each with its exact action. Listed channels the bot cannot read, Slack scopes the listed channels need but the app was not granted, and projects with no repository of that name in the mra workspace. Each request has its own timeout and the section a total budget; what it did not reach is listed as `not checked: timeout`, and an error becomes a warning item. After a check's time is up, doctor sends Slack nothing more: the SDK makes no retries, each attempt's HTTP timeout is 4 s or what is left of the check's time, whichever is shorter, and doctor's own single retry is sent only while time remains for it. It warns and never fails the run.

### Fixed

- **A large pull request is given the time mra says its review may take.** The gateway stopped every `mra` review after 20 minutes, so a review mra still considered on time ended as "mra timed out" with no verdict. mra now states the most one review run may take as `limits.reviewMaxRunSeconds` in `mra integration describe --json`; the gateway waits that long plus 120 seconds, for both ways a review is started. The bound is used only when it is a positive whole number of seconds no larger than six hours. An mra that states no bound, or one that cannot be used, keeps the 20 minute limit.
- **A review that runs out of time tells the thread what to do next.** It was reported as `review 失敗：mra timed out after 1200000ms`. The reply now says that the review did not finish within its time limit, asks to look at the pull request for a review before running it again, and names how to go on: split the pull request, have the host raise mra's review time limit and reply `retry`, or review by hand. It does not say what GitHub holds, because a run can post its review and then run out of time. mra's failure code follows when it gave one it documents; mra's own words go to the gateway log only. The same reply is used when the gateway stops the run at its limit and when mra reports `out_of_time`; neither is run a second time. Nothing else counts as out of time: a failure whose text mentions a timeout, such as `mra exited with code=1: provider request timed out after 10s`, is an ordinary mra failure again, retried once and reported as before.
- **A failed review's reply never quotes mra, the model or an exception.** The replies for an ordinary mra failure, a review mra left incomplete, a review out of time and an unexpected error carried mra's reason, its last stderr or stdout line, or the exception's message, and those can quote a provider response or a credential. Each is now one fixed line per kind of failure, mra's failure code when it gave one it documents (with that code's fixed meaning, such as "split the pull request" for `input_too_large`), and the pull request link. mra's reason and output, and the exception's message, go to the gateway log. The advice each reply gave is kept: retry `:cr:` for an incomplete review; look at the pull request, split it, raise the limit or review by hand for one out of time. An ordinary failure is now `:warning: PR #12 review 失敗（已重試）：mra 沒有正常結束。詳細原因記在 gateway log，可請 host 查看：<link>`.
- **A failed review can be found in the event log with how it failed.** A `review.skipped` for a run that failed carries `failureClass` (`timeout`: the gateway stopped mra at its limit; `out_of_time`: mra reported it ran out of time; `incomplete`; `mra_failed`; `prepare_failed`; `post_failed`; `other`), `durationMs` from the claim, `retried`, and `failureCode` when mra gave one it documents. Its `detail` is a fixed text for the class plus that code; before, it was mra's or the exception's own text. The `reason` values are unchanged. A refusal (`busy`, `shutdown`, `allowlist` and the like) has no `failureClass` and keeps its `detail` as it was. The monthly scorecard counts every skip with a `failureClass` as a failure, so `prepare-failed` and `post-unconfirmed` now count as failures where they were "other"; older events are still sorted by reason.
- **A review that ran out of time is recorded under its own reason.** Its `review.skipped` event has the reason `review-out-of-time`; it was `mra-failed`. The monthly scorecard counts it as a failure, as before. Anything else that reads skip reasons and looks for `mra-failed` needs the new value added.
- **Fine-grained GitHub tokens are redacted.** `github_pat_…` tokens passed through the redactor; the classic, OAuth, user, server and refresh forms (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`) were already covered. Three review replies that quoted a failing step's message as it came now go through the redactor: the reason a checkout could not be prepared, the error of a review POST whose outcome GitHub could not confirm, and the error of bookkeeping that failed after the review was posted.
- **`pmk gateway init` no longer undoes a change made while it waited for input.** It saves against the config it read before its prompts: under the authorization lock, a gateway.json that changed since (a knowledge channel added, an admin removed) is left alone, and init says to run it again. What it writes keeps the `knowledge` block.
- **Gateway config saves are atomic.** `saveGatewayConfig` wrote gateway.json in place (truncate, then write), so a crash mid-write left a truncated config. It now writes a temp file in the same directory, fsyncs it and renames it over the config with mode 0600.
- **An approval POST is bounded like a review POST.** It runs under the leash with a 30 s deadline, so a gateway killed mid-POST cannot leave a `gh` behind that lands a second approval after the reconcile window.
- **A review POST cannot land after its claim was released.** The `gh api` call that posts the review ran as a plain child of the gateway with a 30 s timer held by the gateway. A gateway killed outright took the timer with it, gh has no overall HTTP deadline, and a stalled POST could land after the 10-minute settle window had released the claim and a rerun had posted again. The POST now runs under the leash: it stops with the gateway, and the leash itself stops it 30 s after it started (SIGTERM, SIGKILL 5 s later), even when the gateway is alive but stuck. A failed POST still reports its exit code, `timed out` and the HTTP status.
- **The startup sweep no longer mistakes a claim for an archive.** Archives left by `rerun` were recognised by `.history.` anywhere in the file name, so an unreadable claim for a repo whose name contains `.history.` was deleted by age. Only the exact archive suffix `.history.<ms>.<pid>.json` matches now.
- **A review GitHub refused can be retried at once.** When the POST got a 4xx answer (other than 408), nothing was posted and nothing can land later, so the claim is released immediately; a timeout, a 408 or a 5xx still waits out the settle window.
- **`gateway start` and `demo run` judge a running gateway the same way.** A runtime.json whose pid now runs another process no longer blocks `start` as "already running"; a gateway that cannot be confirmed stops `start` from launching a second one.
- **`restart` no longer starts a second gateway beside one that has not exited.** A standalone restart sent SIGTERM, waited, and spawned a new process whether or not the old one was gone. It now says how to start the gateway if interrupted, sends SIGTERM, waits up to 95 s, and spawns only once the old process is confirmed gone; otherwise it reports `still-running` and starts nothing. `restart` also refuses to bootstrap the LaunchAgent while a standalone gateway runs (`standalone-running`) or while launchd is still unloading the old one (`stopping`).
- **`stop`, `restart`, `activate`/`rollback`/`deploy` and `install-service --load`/`--uninstall` decide from observation and change launchd at most once.** Each command reads the job (`launchctl print`), the process (`runtime.json` checked against `ps`, so a reused pid is not mistaken for the gateway and is never signalled) and the plist, then acts by a fixed table. No command runs `bootout` and `bootstrap` together, so an interrupted command leaves a state `status` and `doctor` show, never a half-done sequence. A job loaded from another plist, or a state that cannot be read, is refused with a message naming what was seen and what to run.
- **No success that did not happen.** `stopped`, `restarted`, `loaded` and `uninstalled` are reported only after they are observed: `stop` waits until launchd no longer lists the job and the gateway has exited; `restart` waits until launchd lists a pid other than the one it listed right before the restart (or the spawned child's pid, standalone) and that process reports ready in a `runtime.json` it wrote. A kickstart that did nothing is not confirmed, and a ready record left by an earlier process, even one whose pid was reused, does not count. Builds that record their start 20 s and more late are still recognised. `stop` also waits for every pid launchd listed during the command, including one it restarted meanwhile, so a missing `runtime.json` does not end the wait early. Right before each launchd change the command reads the job again, and reports `changed` (exit 1) without acting when something else changed it meanwhile. Every other outcome exits 1. Waits run on the clock (70 s unload, 90 s launchd start, 95 s standalone exit, 30 s spawn), and a launchctl change that errors or times out is followed by one observation that decides.
- **`launchctl print` exit 113 alone means "not loaded".** 112 (no such domain), 64 (bad argument) and other exits were taken as "not loaded"; they are now "could not tell".
- **`activate` reports `activated` only when the new process reports the new release**, and judges whether launchd runs `releases/current` from the loaded job's arguments, not the plist on disk. When `current` already names the release but the gateway runs another one, it restarts instead of returning `already-current`. When `restart` refuses, it puts the links back (on a first deploy, removes the `current` link it created) and reports `refused`. A restart that stops with an error is handled as a failed start and recovered. After a failed start it rolls back without a restart when the previous release is still ready.
- **The gateway records its own process start time as `startedAt`**, which `ps` also reports, so commands can tell it from a later process with the same pid.
- **Tests can no longer change the live launchd service.** launchd ignores `$HOME`, so a test with an isolated home still reaches the operator's real `com.pmk.gateway` when it ends up with the real dependencies. On 2026-12-06 a test written against a newer `stop` signature ran against the old one, its injected fakes were dropped, and `launchctl bootout` took the production gateway down. Inside a `node --test` process, PMK now refuses every launchctl subcommand but `print`, any signal but the signal-0 probe from `stop` and `restart`, and starting a detached gateway. A test fails if a new file names launchctl as a command.
- **Tests can no longer write to the operator's `~/.pmk`.** On 2026-08-04 a cancelled test resumed after restoring the HOME it started with and overwrote the live gateway config. Every test process now starts with HOME set to a throwaway directory (a `--import` preload in `npm test` and `npm run test:file`), and no test restores HOME. The guarantee sits where paths are built: every path PMK builds under the home comes from `homeDir()` in `packages/cli/src/home.ts`, which throws inside a `node --test` process when the home resolves to the account's real home directory, however HOME got there. Outside tests it returns `os.homedir()` as before. A test fails if any other file under `src/` reads `os.homedir()` or `process.env.HOME`. A scan of `test/` for HOME restores stays as an early signal; it cannot recognise every way JavaScript sets HOME. `gateway init` now expands `~` in the mra workspace path from the same helper, so an unset HOME expands to the account's home instead of a literal `~`.
- **No hint says `bootout && bootstrap` any more.** Run back to back, `bootout` returns while the job is still unloading, launchd refuses the bootstrap, and the service stays down. `install-service` now checks with `launchctl print` (read-only) whether the service is loaded after writing the plist. When it is, or when `print` does not answer, it says `kickstart` will not pick up the change and prints the steps: `bootout`, wait until `launchctl print` reports the service is not found, then `bootstrap` (retry on `Input/output error`). `activate`'s links-only note, the onboarding guide and the release-dir spec and plan say the same.
- **The plist sets `ExitTimeOut` 60 s, and the drain fits inside it.** Measured with `launchctl print`: launchd loads an unset ExitTimeOut as 5 s, so every stop, restart and activate killed the gateway 5 s into its 90 s drain, and it loads any value above 60 as 60. Under launchd the drain is now 50 s and a timer forces the exit at 58 s; a standalone gateway keeps its 90 s drain, and `stop`/`restart` still wait 95 s for it. `activate` waits up to 90 s for `ready`, so a normal drain is not judged a failed start and rolled back. An installed service picks up the new plist only after `install-service --force` and one reload of the LaunchAgent.
- **`gateway status` checks the process the same way `stop` and `restart` do.** It checked only that the pid in `runtime.json` was alive, so after the gateway exited and the pid was reused by another process it showed 🟢 running. It now asks `ps` once: the pid must show `gateway start` and must have started no later than the recorded `startedAt` (less 1 s). A reused pid reads `no (runtime.json is stale: pid N now runs another process)` and 🔴 down. A gateway it cannot confirm (unreadable `runtime.json`, `ps` failed, or a gateway that started after `runtime.json` was written) reads `cannot confirm (reason)` and 🟡 degraded, or 🔴 down with a stale heartbeat, never 🟢. A gateway from an older build that recorded `startedAt` late is still running. `--json` keeps its fields; `pid`, `phase`, `uptimeSeconds` and `release.running` are `null` unless the gateway is confirmed.
- **`gateway status` no longer says degraded for a healthy-looking process.** With the pid alive and a fresh heartbeat, the CLI cannot see the socket, so it reports `running (socket state not visible from here)`. An aging heartbeat is still degraded.
- **Stopping a review stops everything it started.** The review and PKB-build children now run in their own process group. A shutdown, a timeout or an oversized output sends SIGTERM to the whole group and SIGKILL 5 s later. Before, only the direct child got SIGTERM: a descendant that ignored it kept the run waiting, ate the drain budget, and could still post after the gateway had given up on it.
- **A review or PKB-build child no longer outlives a gateway that crashed or was killed.** Running the child in its own process group put it out of reach of launchd, which on a SIGKILL or a crash cleans up only the gateway's own group; the orphan could post after the restart and the new gateway could review the same commit again. The child now starts through a small leash script (`packages/cli/src/adapters/process-leash.cjs`) that holds a pipe from the gateway. When the gateway exits in any way, the pipe closes and the leash stops the child's group: SIGTERM, SIGKILL after 5 s, and it exits only once the group is gone. When the child exits on its own, anything it left in its group is stopped the same way.
- **A stop reaches the review child even when its leash is gone.** The leash writes the child's pid (which is also its process group) to the gateway on a dedicated pipe before anything else, and installs its SIGTERM/SIGINT/SIGHUP handlers before it starts the child. A stop signals both the leash's group and the child's group, SIGTERM then SIGKILL after 5 s. Before, a stop signalled only the leash's group: with the leash killed, the child and everything it started kept running and could post.
- **A stop waits for the group, not for the pipes.** Stopping a process group now resolves only when the group has no members left (or 2 s after the SIGKILL), and the review run releases its claim and lets the drain finish only after that. Before, a descendant that ignored SIGTERM and did not hold the child's stdout was invisible: the run settled as soon as the direct child exited, and the descendant could still post after the claim was released.
- **Preparing a review checkout no longer freezes the gateway.** `git clone` and `git fetch` ran synchronously with no timeout, so a stalled connection blocked the event loop: neither the shutdown deadline nor a signal handler could run until git returned. Every git call in the checkout now runs asynchronously in its own process group, stops when the run is aborted, and times out (5 min for clone and fetch, 1 min for local calls).
- **Every review run has an id, and GitHub is asked about that run, not about a guess.** Each run gets a random run id, recorded in its claim before the child starts. On the protocol path, the one used in production, PMK posts the review itself, and its body ends with a hidden line `<!-- pmk-review-run: <id> -->` (GitHub keeps HTML comments in review bodies and does not render them). Whether a run posted is answered by reading every page of the PR's reviews for that exact line: found, none, or no answer when the lookup fails. No account, time window or body prefix is compared, so an earlier review of the same commit by the same account no longer passes for this run's. A protocol run that never reached its POST posted nothing and needs no lookup. A POST that failed locally is checked the same way. The path is decided once, before the claim, and the run never falls back to the other one: a run claimed as protocol fails rather than letting mra post an unmarked review.
- **The legacy path (claude provider, where mra posts) keeps its inference, with known limits.** PMK cannot mark a review mra posts, so a legacy run still counts a review on the commit by the account mra posts as (the host's ambient gh account, read with `GH_TOKEN`/`GITHUB_TOKEN` stripped), `COMMENTED` or `CHANGES_REQUESTED`, whose body starts with `## MRA Code Review Summary` and has no line starting with `⚠️ REVIEW_INCOMPLETE —`, submitted no earlier than two minutes before the run claimed. A review the same account posted with that heading inside the window counts as the run's, and an unknown account gives no answer. The legacy path is not used in production.
- **A run whose outcome nobody could confirm is `unconfirmed`, not running.** Once its review child has started (legacy) or its POST was sent (protocol), a run that did not see its review posted asks GitHub before it lets the claim go, whatever ended it: a shutdown, a timeout, a non-zero exit, a REVIEW_INCOMPLETE result or an exception. It also asks before the automatic retry of a failed legacy child. Found: the commit is recorded as reviewed. None: the claim is released (and the retry runs). No answer: the claim becomes `unconfirmed`, keeping the run id, commit, PR and the phase the run reached. Before, it stayed "running" with the live gateway's pid, so every later trigger was told a review was in progress until the next restart.
- **The next trigger, `retry` or `rerun` settles an unconfirmed or orphaned claim by its run id first.** Found: it says the commit was reviewed and does not run. None: it releases the claim and runs. No answer: it replies that GitHub could not confirm the earlier run and does not run. A claim whose gateway died is settled the same way: at once for a protocol run, since only the dead gateway could have posted; after 20 minutes for a legacy run, whose orphaned mra could still post. The startup sweep does the same for every claim with a run id: found, recorded as reviewed; none, released; no answer, kept as unconfirmed for the next trigger. Legacy runs are asked only once older than the 45-minute stale window.
- **A run that died while posting is not released while its POST could still land.** A claim records `postingAt` when its run enters `posting`. When GitHub holds no review with the run id of a run that reached `posting`, whether its gateway died or its own POST failed or timed out, the claim is released only once 10 minutes have passed since `postingAt`, longer than any HTTP request the run's process could still have open. Before that, the claim stays unconfirmed and the trigger replies that the earlier POST may still be on its way, with the time after which a retry will know. A review found by its run id still settles the claim at once, and runs that died before posting keep the rule above.
- **A claim is never left half written.** Claims were written in place, so a SIGKILL during a write could leave an empty or partial file that had lost its run id, and the startup sweep deleted such a file after 45 minutes without asking GitHub, so a later trigger could review the commit again. Every claim write now goes to a temp file in the same directory, is fsynced, and is renamed over the claim (a new claim is published with a hard link, so it still fails when one exists). A claim file that cannot be read is never released on age: the sweep keeps it, and a trigger on that commit replies that the earlier run's outcome cannot be known and does not run. An admin `rerun`, which the reply names, replaces it.
- **Claims written by builds without run ids keep the age rule.** They are released by the startup sweep after 45 minutes and can be taken over by `rerun` after 20, without asking GitHub, as before. Deploy this build with no review in flight so no such claim exists.
- **`expectedGhUser` is checked against the account the review will be posted as.** Protocol: the login of the token PMK posts with (`review.ghToken`, else `github.token`). Legacy: the host's ambient account mra posts as. Before, a legacy run checked the pinned token's login while mra posted as the ambient account, so the gate could pass for an account that never posted.
- **An audio job stopped by a shutdown no longer posts a summary after the retry notice.** The drain released the file's claim the moment it aborted the job, while a job past transcription could still post its summary before the process exited; the retry the notice asked for then produced a second summary. The drain now only aborts and posts the notice. A stopped job posts nothing more and releases its own claim once it has stopped; if the process exits first, `retry` in the thread releases it as before.
- **A drain that catches an audio job posting its summary no longer asks for a retry.** The job marks itself, synchronously, right before the final summary post. A drain that finds the mark posts a notice saying the summary may already be in the thread, without inviting `retry`.
- **The exit waits for an audio summary post already under way.** The drain now waits, inside the same drain budget, until every job that started its final summary post has ended. Before, the gateway could finish its drain and exit while that post was still in flight.

### Known gaps

- **An audio summary whose post outlives the drain is not delivered or checked.** When the summary post takes longer than the drain (a Slack rate limit longer than the drain), the gateway can exit before it is delivered. A `retry` after the restart is not checked against a summary that may already be in the thread, so it can post a second one. A follow-up issue tracks it.

### Added

- **One command at a time.** The commands above hold `~/.pmk/gateway/control.lock` (pid and start time) for their whole run, including `activate`'s restarts and recovery. A second command refuses (exit 1) with the holder's pid. No command removes a lock it did not create, so a live lock is never deleted. A lock left by a command that crashed or was killed stays until it is removed by hand: the refusal says the holder is gone and gives `rm ~/.pmk/gateway/control.lock`, safe only if no pmk gateway command runs.
- **The gateway records which release it runs** in `runtime.json` (`release`).
- **`gateway status` shows the phase and the running release** next to the release `current` names, with one warning line pointing at `pmk gateway doctor` when they differ. `status --json` prints `level`, `pid`, `phase`, `supervised`, `serviceLabel`, `heartbeatAgeSeconds`, `uptimeSeconds`, `release` (`running`, `current`), `turnsLast30m`, `lastOfflineReason` and `mraWorkspace`. `status` still always exits 0.
- **`gateway doctor` `service-definition` check** warns when the definition launchd loaded differs from the plist on disk (program arguments, environment variable names, exit timeout), and when the plist or the `launchctl print` output cannot be read. It only runs `launchctl print`.

## [v0.46.3] — 2026-12-03 — Honest states for cases, escalations and reviews

### Fixed

- **`/pmk close` leaves case mode.** Closing a channel's active case returns the channel to free chat. Before, the channel stayed in case mode, which accepts neither attachments nor audio, with no command to leave it. The close also waits for an in-flight case turn, so that turn cannot save the case back as open.
- **Escalation replies stay retryable.** When turning a tagged contributor's reply into a knowledge atom fails, the escalation stays pending and the thread is asked to reply again. Before, the reply got no answer and could not be retried.
- **Unfinished reviews are reported as unfinished.** A review that ran but produced no verdict is reported as incomplete with a retry hint, and logged as `review-incomplete`. Before, it was reported as a failure and logged as `mra-failed`.
- **A running or interrupted review is no longer called "already reviewed".** A second trigger on a commit still under review says it is in progress. A review cut off by a gateway crash is reported as interrupted; an admin `rerun` can restart it 20 minutes after it began, once the orphaned review process can no longer post.
- **Failed issue creation no longer advises a retry.** The 🎫 reaction is locked on purpose after a failed `gh issue create`; the notice now says so and points the host at `pmk gateway doctor`.
- **`pkb-refresh.sh` on Linux** reads the PKB timestamp correctly, so the local-commit staleness fallback rebuilds a stale PKB there as it does on macOS.
- **A thread can be approved more than once.** A finished approve no longer blocks the approve offer for the next commit reviewed in the same thread. A review result stops inviting an `approve` the thread cannot honour: a thread that reviewed several PRs, or one with an approve in flight, says so.
- **A crash during an approve no longer locks the thread.** At startup, an approve that never reached GitHub returns to being available; one that may have reached it waits for the review ledger check instead of being sent twice.
- **A posted approval is always audited.** A push landing right after the approve no longer turns it into an "unknown outcome" without a `review.approved` event; it is recorded and the reply warns that the approval covers the earlier commit only.
- **No second review after a POST that landed.** When the review POST fails on the gateway's side, GitHub is asked whether it already holds that exact review before the run is reported as failed.
- **One message when a restart interrupts a review**, instead of an interruption notice followed by a failure line.
- **A review already on GitHub is never reported as failed.** A later bookkeeping error says the review was posted and that follow-up failed, instead of inviting a retry that would post a second one. When the progress message cannot be edited, the result is posted as a new message.
- **Findings on lines outside the diff no longer sink the review.** GitHub rejects a whole review over one such inline comment. Those findings are now listed in the review body.
- **A timed-out review is not run a second time.**
- **An approve whose POST never landed frees itself.** Ten minutes after a timed-out approve, if GitHub still lists no approval, the next `approve` reply restores the offer and continues through the normal preflight. Before, the thread stayed locked until a file was renamed by hand.

### Added

- **`review.skipped` carries a `detail`** (scrubbed, at most 300 characters), and a failed GitHub review post names the exit code, a timeout and the HTTP status.
- **The new head is reviewed automatically, once,** when the PR gets a commit during the analysis. A branch that keeps moving is not chased.
- **A trigger refused for lack of a slot is told when one is free,** in its own thread, with the PR named. It is a notice, not a queue: the review starts when the person asks again.
- **`review.deduped` event** for a trigger answered with "already reviewed", "in progress" or "interrupted", and a `review.skipped` with reason `shutdown` for a review cut off by a restart. Before, a fifth of all triggers left no outcome in the event log.

### Tests

cli 1424 → 1480 (+56). The jq programs in `github.ts` are also run through the real `jq`.

### Operator note

No configuration or data migration. Review claim files keep their format; a claim written by an older build without an owner pid is never taken over. Approve reservations written by an older build and left behind by a crash are sent to reconciliation at the first start, never released.

## [v0.46.2] — 2026-10-22 — Review clarity, knowledge isolation and desktop closeout

### Fixed

- **Review admission and approval messages** identify the requesting user's active PR within the same Slack conversation, keep private review details out of other conversations, and distinguish an eligible review from approval preflight readiness. Unconfirmed branch protection is no longer reported as two observed false settings.
- **Knowledge and review isolation** keep private knowledge within its allowed audience, reject PR-controlled metadata symlinks, preserve complete Markdown answers and retain diagnostics for corrupt state.
- **Attachments and providers** prevent overlapping audio retries, replace incomplete transcripts with complete results, attribute image usage to its uploader and disable tools in conversational Claude calls.
- **PM workflows** wire interview `/save` to PRD drafting, preserve same-title documents and recover when a model omits output markers. Confluence pagination and error handling preserve state on failure and sanitize imported comments.
- **Build and document editing** build runtime dependencies in order, retain unsaved edits across asynchronous saves, recover from file read/write errors and prevent stale file selections from replacing newer ones.

### Added

- Local desktop chat with separate Bot histories, validated backup import/export, search, a document workspace and five animated OneAD characters. Facial states follow chat activity; only Cora uses a hand gesture, and reduced-motion preferences are respected.

### Deployment scope

This release updates the host-run Slack gateway. The desktop source is included; no desktop installer, GSP integration or LAN/VPN Web service is published. ERP's exact-repository approval exemption and the host's per-user review concurrency of 2 are operator configuration, not new global defaults. Live Slack/PR acceptance is deferred to real user feedback as requested.

## [v0.46.1] — 2026-10-16 — Keep bug-report GitHub identity separate

### Fixed

- **Bug-report token precedence** — prefer `github.token` and use `review.ghToken` only as a fallback. This lets bug issues and repair PRs use a dedicated account without changing the existing review/approve identity.

## [v0.46.0] — 2026-10-16 — Slack bug reports with draft auto-fix

### Added

- **`issue` / `bug` thread commands** collect the current Slack thread into a configured GitHub issue, then ask the host's Codex CLI to propose a bounded fix from an isolated checkout. Successful fixes open a draft PR for human review; PMK never auto-merges or deploys.
- **Safe retry and public-repo controls** reuse the issue on retries, prevent concurrent repair attempts for one thread, and block public destinations by default. Public issue reporting requires explicit `github.allowPublicRepos: true`.
- **Shared GitHub identity** — bug reports prefer `review.ghToken`, falling back to `github.token`, so issue creation and repair PRs can use the same account as review/approve.

## [v0.45.0] — 2026-09-29 — The live gateway runs a release directory

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.45.0)

### Why

The LaunchAgent ran `packages/cli/dist` inside the repo checkout. Any `npm run cli:build` there (switching branches, running a test build) replaced the code of the running service, and there was no way to go back to the previous build.

### Added

- **`pmk gateway deploy <ref> [--no-activate]`** ([#108](https://github.com/hanfour/pm-workspace-kit/pull/108)) builds a git ref into `~/.pmk/releases/<version>-<sha7>/` (`git archive` + `npm ci` for the gateway's workspaces + build), points `current` at it, restarts the service and waits up to 60 s for a new process to report `ready`. If none does, the links are restored and the previous release is restarted. Three releases are kept; `current` and `previous` are never pruned.
- **`pmk gateway activate <release>`** and **`pmk gateway rollback`** switch between existing releases without building.
- **Events** `gateway.deployed` / `gateway.rollback`, with `live` naming the release that is actually running after the command.
- **`gateway doctor` `release-entry` check** and a release line in `gateway status`. `install-service` warns when the entry point is inside a git working tree.

### Tests

cli 1,188 → 1,272 (+84).

### Operator note

A one-time migration is needed to move an existing LaunchAgent onto `releases/current`; see [Deploying a release](./gateway/onboarding#deploying-a-release-v0450). It was run on the production host on 2026-09-21 and verified live on Slack (DM answer and a `:cr:` review) on 2026-09-29. From this release on, ship with `node ~/.pmk/releases/current/packages/cli/dist/index.js gateway deploy v<version>` run inside the repo.

## [v0.34.1] — 2026-07-21 — Honest no-offer message when a review blocked

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.34.1)

### Fixed

- **`approve` with no offer now names a review blocker as the real reason.** A `:cr:`/`:a:` review that finds a HIGH/CRITICAL blocker posts `CHANGES_REQUESTED` and — by design — never creates an approve offer. Replying `approve` then hit the generic "請先完成 `:cr:` review" message, which is misleading: the review *did* run, it just blocked. When the thread's PR was most recently reviewed with blockers, the reply now says "…的 review 發現 N 個 blocker（GitHub 已標記 CHANGES_REQUESTED），因此未提供 approve。請修正後重新 `:cr:` review。" The **most recent** `review.posted` for the PR decides, so a since-fixed PR re-reviewed clean correctly falls through to the generic guidance. The review-quality gate itself is unchanged — approve is still only ever offered for a zero-blocker review, on gated and ungated repos alike. Found live on `onead/super-dsp-2.0#611` (real reviewer confusion). +3 tests, 1,066 cli tests green.

## [v0.34.0] — 2026-07-20 — Auto-allow approve on repos with no required-review gate

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.34.0)

### Added

- **`review.approval.allowWhenNoReviewGate` flag** ([#93](https://github.com/hanfour/pm-workspace-kit/pull/93)) — opt-in (default **false**). v0.33.0's per-repo exemption covers *gated-but-underprotected* repos (`oss-ui-v2`); this flag covers the many repos across the org that have **no required-review gate at all** (empty rulesets), where a reviewer still performs an approve as a sign-off. With the flag on, the bot approves — without a per-repo exemption — on any repo whose ruleset **positively shows no required-review gate**. The branch-protection preflight exists to stop a stale/unreviewed approval merging *through a required-review gate*; with no gate there is nothing to protect (the repo already permits unreviewed merges). Gated-but-underprotected repos still require a deliberate per-repo exemption — that path is unchanged.
- **Three-state gate probe `reviewGateStatus`** — reads `required_approving_review_count` from the Rules API: `true`=gated (≥1), `false`=ungated (no rule / count 0), `undefined`=unreadable. The auto-allow fires **only on a literal `false`**; an unreadable ruleset **fails closed** (approve refused). `approvalProtectionReady` is untouched. The preflight gains exactly one branch and makes at most one extra API call, only on the ungated-candidate path.
- **`approvalBasis` audit enum** — `review.approved` replaces `protectionExempt: boolean` with `approvalBasis: "protected" | "exempt" | "ungated"`; one variable drives both the audit record and the Slack disclosure, so they cannot diverge. An ungated approve shows "此 repo 的 ruleset 未要求任何核准，approve 僅為 review 簽核紀錄，不影響 merge 條件" — not the stale-approval warning. `gateway doctor` reports the flag and its org-level risk note (config-only).

### Risk accepted

On an ungated repo the approve gates nothing, so a stale-approval-enables-merge harm is impossible (unreviewed merges are already possible there). The only residual risk is the **classic-protection blind spot**: the Rules-API probe cannot read admin-only classic branch protection, so a repo gating reviews via classic protection would read as ungated. **Confirmed non-existent for onead** (rulesets-only); the flag is an explicit org-level opt-in, default off, and unreadable rulesets fail closed. Design: `docs/superpowers/specs/2026-07-20-approve-ungated-repos-design.md`.

### Verified

- 1,063 cli tests green; each task mutation-verified; whole-branch review (opus) confirmed 5 security invariants (fail-closed on unreadable, flag gates everything, exemption/protection paths untouched, disclosure⇔audit consistency, blind-spot honestly surfaced).

## [v0.33.0] — 2026-07-20 — Per-repo approve protection exemption: `:a:` usable on real OneAD repos

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.33.0)

### Added

- **Per-repo branch-protection exemption for `:a:` approve** ([#92](https://github.com/hanfour/pm-workspace-kit/pull/92)) — `:a:` shipped in v0.32.0 but could not run on the repo it was built for. `onead/oss-ui-v2` gates merge on one approval (`required_approving_review_count: 1`) yet its ruleset leaves `dismiss_stale_reviews_on_push` + `require_last_push_approval` both **false**, and the pinned review identity has push-not-admin so cannot change the ruleset — so the approve preflight (`approvalProtectionReady`) refused every approve. New config `review.approval.protectionExemptions: [{repo, reason}]` waives that one preflight per-repo, with a **mandatory reason** (malformed entries drop individually and fail safe — no exemption means the probe stays enforced and the approve is refused). Exact `owner/repo` match only, no wildcards. **Design invariant: the probe still runs on every approve — the exemption gates the `throw`, not the check** — so the Slack disclosure asserts only what was actually measured, an obsolete exemption self-reports ("豁免已不再需要"), and the exemption is covered by the existing three revision fences for free (the whole `review` object is serialised into the policy revision).
- **`review.approved` audit event** — `publishApprovalReservation` previously emitted **zero** gateway events, so a real GitHub APPROVE left no trace outside the Slack thread. The new event carries `actor`/`repo`/`pr`/`commit`/`reviewId`/`protectionExempt` (+`exemptionReason`), putting the accepted risk on a durable, readable record. Emitted only after the post-POST staleness check, so a stale/failed approve records nothing.
- **`gateway doctor` surfaces exemptions** — lists each standing waiver with its reason and reports how many malformed entries were silently dropped at load. Config-only (no live gh call), honouring the check's fast-probe contract.

### Fixed

- **Admin approval toggle no longer wipes exemptions** — `/pmk admin review approval enable|disable` replaced the whole `approval` object, which would have silently deleted `protectionExemptions` on every toggle. Now merges.
- **Doctor exemption warning stays visible when the check is already failing** — the review check dropped **all** warnings whenever a problem existed (e.g. mra/gh off PATH in CI), so a standing waiver of a safety check vanished from doctor exactly when it mattered. Problems and warnings now both render. Caught by CI (the two doctor tests passed locally with mra/gh present but failed in CI); a hermetic regression test now forces the both-problems-and-warnings case via `PMK_SKIP_MRA_PROBE`/`PMK_SKIP_GH_PROBE`.

### Verified

- 1,048 cli tests green; each task mutation-verified; whole-branch review clean.
- **Live negative-verify (2026-07-20, real gateway)**: with `review.approval.enabled` on and the `onead/oss-ui-v2` exemption configured, a real `:a:`→thread-`approve` on a **non-exempt, unprotected** repo (`onead/super-dsp-2.0#567`) was correctly **refused** at the preflight (`repository protection is not approval-ready`, authorization not consumed, zero `review.approved` events, no APPROVED review on GitHub) — proving the exemption is scoped and never leaks across repos.
- **Positive live-verify deferred**: a successful exemption-driven approve on a real `onead/oss-ui-v2` PR is high-confidence-already (the real-APPROVE POST was live-verified for #90 on a sandbox; the oss-ui-v2 probe returning false is API-confirmed; the exemption-lets-through path is unit-tested) but has not been run end-to-end on the live repo, since that would cast a real merge-gating approval on a colleague's PR — it will land on the next genuine oss-ui-v2 approval.

## [v0.32.0] — 2026-07-17 — `:a:` GitHub approve unlocked: cross-process authorization lock, live-verified

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.32.0)

### Added

- **First quarterly atom audit (2026-Q3)** ([#62](https://github.com/hanfour/pm-workspace-kit/issues/62)) — ran the playbook against real organic telemetry (n=2): 1 load-bearing atom (reuse 35/79d), zero questioned/dead-weight/stale, v0 thresholds deliberately retained (tuning on n=2 fits noise; re-calibrate at ~15–20 atoms or 2026-Q4). Real finding: **absorb-rate, not corpus quality, is the loop's bottleneck**. Audit history now lives in the playbook.
- **`:a:` GitHub approve re-enabled behind the cross-process authorization lock** ([#90](https://github.com/hanfour/pm-workspace-kit/issues/90)) — implements the precondition PR #70's release veto documented: config writers (`saveGatewayConfig`) and the approve POST critical section (`publishApprovalReservation`) now share one mkdir-based cross-process lock (`gateway/authorization-lock.ts`, dead-pid + stale-hold takeover via atomic rename-to-tombstone), closing the TOCTOU where a policy revocation could land between the last revision-fence read and the GitHub mutation. Same-process writers fail fast with an honest ":hourglass: approve 進行中" reply instead of starving the event loop; foreign-process writers block briefly. `AUTOMATIC_APPROVAL_RELEASE_READY` flipped to `true` — the runtime gate is now `review.approval.enabled` (admin-togglable via `/pmk admin review approval enable`, default **false**). The three-phase revision fences stay as defense-in-depth. +9 tests (7 lock, 2 acceptance: end-to-end gated approve; write-refused-inside-critical-section), 1,020 cli tests green.
- **Live-verified end-to-end (2026-07-17, sandbox)**: admin `approval enable` → `:cr:` on a ruleset-protected sandbox PR → thread `approve` → **real GitHub APPROVE** (review #4719101130, sha-pinned commit `2164c4b3`, MRA-artifact-bound body) → second `approve` correctly refused (offer consumed, exactly-once on disk). The verification surfaced and fixed two real preflight bugs the unit fakes could never catch: (1) the offer's `updatedAt` pin was invalidated by our own protocol-v1 review post — preflights now pin `headSha` + `baseRef` only; (2) `approvalProtectionReady` used the ADMIN-only classic-protection endpoint, a permanent 404 for the read-only pinned identity — it now probes the **Rules API** first (read-accessible; note classic protection does NOT surface there, only rulesets do).
- **OneAD production rollout still needs org decisions** (tracked in #90's closing note): a ruleset with dismiss-stale + require-last-push on target branches, and whether the bot identity gets write so its APPROVE counts toward required reviews. `review.approval.enabled` is back to **false** until then.

## [v0.31.0] — 2026-07-16 — Codex review provider, CI test harness, security hardening & hotspot decomposition

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.31.0)

### Added

- **Codex review integration** ([#70](https://github.com/hanfour/pm-workspace-kit/pull/70)) — PMK review now routes through the **MRA protocol v1** with **Codex as the default provider**. `:cr:` stays analysis/review-only; a true GitHub **APPROVE** remains gated behind a disabled-by-default approval policy. Adds admin/config surfaces for provider mode and review-approval gates, SHA-bound review artifacts, approval offers with a Slack confirmation flow, and `gateway doctor` coverage for the review provider. Depends on [multi-repo-agent#9](https://github.com/hanfour/multi-repo-agent/pull/9).
- **CI test workflow** ([#71](https://github.com/hanfour/pm-workspace-kit/pull/71)) — `test.yml` runs `npm test` (tsc typecheck + `node --test`) on every PR and push to `main`, across a matrix of all five workspaces with real suites (`cli` / `rag` / `shared` / `desktop` / `core`); the four `cli`/`rag`/`shared`/`desktop` jobs plus `core` are branch-protection required checks. Previously ~900 tests ran only on developer discipline.
- **`packages/core` test suite** ([#73](https://github.com/hanfour/pm-workspace-kit/pull/73)) — the two scripts CI actually executes (`traceability.js`, `confluence-sync.js`) went from **0 → 50 tests** (validation gate, graph build, label→status mapping, immutable status writes, Confluence API via mocked `fetch`), behind a behaviour-preserving `require.main` refactor.

### Fixed

- **Flaky traceability-check** ([#80](https://github.com/hanfour/pm-workspace-kit/pull/80)) — the generated matrix's `Last generated: <date>` line was its only volatile field, so any PR touching `traceability.js` on a later day failed the CI diff purely on the date. Dropped the stamp; matrix output is now deterministic.
- **Flaky atom-index staleness check** ([#89](https://github.com/hanfour/pm-workspace-kit/pull/89), closes [#83](https://github.com/hanfour/pm-workspace-kit/issues/83)) — the cache-validity check compared `builtAt >= newest atom mtime` exactly, so on coarse-mtime CI filesystems an atom written in the same tick as `builtAt` served a stale cache. Now: a 2s mtime tolerance window, plus the index records `fileCount` so the cache also invalidates on file-count changes — catching atom DELETIONS, which no surviving file's mtime can signal. The flaky test became three deterministic ones (added / edited-in-place / deleted).

### Changed

- **review.ts decomposition** ([#76](https://github.com/hanfour/pm-workspace-kit/issues/76)) — split the 1186-line hotspot into focused modules, re-exported from `review.ts` for back-compat (no import changes for callers), behaviour-preserving throughout:
  - _phase 1_: pure `:cr:`/`:a:` request classifiers → `review-requests.ts`; outcome types + Slack result-line formatters + `describeMraFailure` → `review-messages.ts`.
  - _phase 2_: the provider-facing backend seam of `runOne` → `review-backend.ts` — `buildReviewMraArgs` (pure argv), `runMraReviewWithRetry` (the transient-failure / REVIEW_INCOMPLETE retry policy), and `postProtocolV1Review` (codex protocol-v1 live-policy re-validation + GitHub post, returning a skip-or-status verdict the coordinator acts on). Now unit-testable in isolation: +13 backend tests.
  - `review.ts` 1186 → 1028 lines. The coordinator keeps the claim lifecycle, progress bar, and Slack replies; the extracted seam still warrants host live-verification of the end-to-end `:cr:`/`:a:` path before the next release.
- **admin.ts decomposition** ([#76](https://github.com/hanfour/pm-workspace-kit/issues/76)) — the `/pmk admin` dispatcher pulled its two largest command clusters into domain modules: `admin-review.ts` (`review …` provider/strategy/approval config) and `admin-audience.ts` (`audience …` per-user/channel/default tiers + v0.15 examples), over a shared `admin-shared.ts` (request/result types, `logAdmin`, the Slack-mention parsers) that breaks the dispatcher↔handler cycle. `admin.ts` 827 → 445 lines; `handleAdminSlash` behaviour unchanged (guarded by its existing 57 test call-sites, `extractUserId`/`extractChannelId`/`RuntimeHealthSnapshot` re-exported).
- **mra.ts decomposition** ([#76](https://github.com/hanfour/pm-workspace-kit/issues/76)) — pulled the review-protocol contract and the secret-strip out of the 1163-line adapter: `mra-env.ts` (`strippedChildEnv` + the secret-shaped-env denylist, shared by every mra spawn) and `mra-review-protocol.ts` (`MraReviewResult` / strategy+provider types, `buildReviewArgv`, `parseReviewStdout`, `reviewEnv` — pure, no spawning). `runMraReview` keeps the spawn wiring; both modules re-exported from `mra.ts` for back-compat. `mra.ts` 1163 → 1038 lines; behaviour-preserving (1009 cli tests, the argv/parse/env contract already had heavy coverage in mra-review.test.ts).
- **slack/index.ts decomposition** ([#76](https://github.com/hanfour/pm-workspace-kit/issues/76)) — beyond the v0.13–v0.14 extractions, pulled two more pieces out of the `SlackAdapter`: `slack-events.ts` (the ambient Socket-Mode payload types, now an exported `Slack` namespace) and `reaction-router.ts` (`routeReactionAdded` — the emoji→action dispatch for `:cr:`/`:a:`/📚/✅/❌/🎫/👎, taking the coordinators + web client as deps). `index.ts` 1314 → 1127 lines; behaviour-preserving, guarded end-to-end by slack-adapter.test.ts's `reaction_added` socket-emit tests. The remaining event handlers (message / app_mention / dm / slash-command) stay on the adapter — they warrant host live-verification before further extraction.

### Security

- **Atom title now injection-scanned + redaction hardening** ([#74](https://github.com/hanfour/pm-workspace-kit/issues/74)) — closes the four security follow-ups deferred at v0.29.0. The atom `title`/`question` is injected into retrieval context just like the body but was only redacted, never injection-scanned; a shared `scanAtomFields` now scans both fields on the audio (📚) and escalation save paths (same flag-not-block policy). `countHighEntropyTokens` recognises `=`-padded base64 secrets (was anchored on `\b`, which can't terminate on `=`). Phone redaction no longer over-matches 3-group numeric IDs / amounts / ticket refs (`1234 5678 9012`, `100-2000-3000`) — the domestic form now requires a trunk-prefixed (leading `0`) or parenthesised area code. Added a `glpat-` (GitLab PAT) redaction test.

### Verified

- Live PMK doctor: `passed=11 warned=1 failed=0`, `protocol=v1`, `provider=codex`, `strategy=standard`, `approval=disabled`; gateway launchd running, Slack socket connected; real MRA Codex protocol smoke complete/pass (0 findings, 0 blockers).
- All five CI test jobs green on real GitHub Actions.
- **Pre-tag live-Slack verify (2026-07-16, on the release build)**: `:cr:` end-to-end on onead/super-dsp-2.0#503 (CHANGES_REQUESTED, 2 comments, 1 blocker, 82s — exercising the decomposed review path + the mra reliability fixes); audio → summary → 📚 → **approved atom with permalink + retrieval-tuned title/tags** → next question answered from the atom (`atomsInjected: 1`, no mra-ask) — closes the #75 verification gap from v0.29.0. `:a:` correctly replies the `:lock:` release-veto notice (GitHub APPROVE stays disabled pending [#90](https://github.com/hanfour/pm-workspace-kit/issues/90)).

### Tests

- All workspaces: **1,119** (`cli` 1011 · `core` 50 · `shared` 32 · `rag` 13 · `desktop` 13).

---

## [v0.30.1] — 2026-07-06 — REVIEW_INCOMPLETE detection (exit-0 flaky-claude variant)

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.30.1)

### Why

A second `:a:` on a live PR (`onead/erp#4899`) reported the misleading "GitHub 未回報 approve 狀態…請至 PR 確認是否已 approve" — but the review had never actually completed. mra's single-pass claude emitted no completion sentinel, so mra **exited 0** while posting a neutral `REVIEW_INCOMPLETE` placeholder (GitHub event = COMMENT). The gateway parsed `status=COMMENT`/exit-0 as a normal success: the transient-retry (keyed on `!res.ok`) never fired, and the verdict fell through to the ambiguous approve line. This is the same flaky single-pass claude the `code=1` retry already guards — just the exit-0 variant.

### Fixed

- `parseReviewStdout` flags `incomplete` (the `REVIEW_INCOMPLETE` token is the only honest signal — the status line reads COMMENT), carried on `MraReviewResult`.
- `runOne` retries once on `incomplete` too (same backoff as the transient-failure path).
- Still incomplete after retry → route through `skip()`: **release** the per-commit claim (finalizing would reject a same-commit re-`:a:` as "already reviewed" and make the "請重試" advice a dead end) and report honestly ("review 未完成 … 未 approve … 請重試"), never the misleading ambiguous-approve line.
- Applies to `:cr:` too (shared `runOne`).

### Tests

- `@pmk/cli`: **947** tests (+5: parse flag, both result-text branches, retry-then-recover, retry-then-still-incomplete-with-claim-release), 100% pass.

---

## [v0.30.0] — 2026-07-06 — `:a:` approve + live Slack progress bar

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.30.0)

### Why

Ships the `:cr:`-review follow-ups: an `:a:` **approve-then-review** flow and a live Slack **progress bar** so the 30–90s review round shows movement instead of a static spinner — then a full review-fix + live-hardening pass and a security bump to zero npm-audit vulnerabilities.

### Added

- **`:a:` approve flow** — fast review → gated GitHub approve; parser (`isApproveRequest`), routing, retry-in-thread, honest three-way verdict reporting.
- **Live progress bar** — pure phase/pct/render functions, a change-gated `chat.update` timer that finishes (not freezes) on failure, correct analyze/strategy pacing.
- **`review.allowApprove` config** (default false) + `reviewEnv` wiring of `MRA_REVIEW_ALLOW_APPROVE` / `APPROVE_IF_NO_HIGH`.
- **`standard` single-agent review strategy** alongside debate/personas.

### Fixed

- **Security:** `reviewEnv` unconditionally strips approve-privilege env flags; a shared `strippedChildEnv` applies broad secret-stripping (`SECRET_ENV_RE`, incl. `PMK_SLACK_*`) to **all** mra subprocesses — review, analyze, and the previously-unstripped `mra ask` free-chat path.
- **Correctness:** approve verdict no longer inverts on mra's batch-fallback no-`status:` path; progress-bar tick/finish race fixed; analyze now fires on fresh PRs.
- **Reliability:** retry-once + backoff on transient mra failures with real-error surfacing (`describeMraFailure`).

### Verified

- `npm audit` = **0 vulnerabilities** — resolved all 7 advisories (2 high, 5 moderate) via same-major overrides (form-data, http-proxy-middleware, webpack-dev-server, dompurify, gray-matter>js-yaml, undici) with a full lockfile regen, no runtime/API surface change.
- Live: gateway restarted on the fresh build, Slack socket connected, keep-awake bound to the new pid; `mra ask` free-chat verified working under `strippedChildEnv`.

### Tests

- `@pmk/cli`: **942** tests, 100% pass.

---

## [v0.29.0] — 2026-07-02 — audio summary → knowledge atom (📚) + KB-wide injection defense & membership-gated retrieval

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.29.0)

### Why

Audio meeting summaries (v0.28.x) were thread-only — `mra-ask` couldn't find them and there was no durable link back. This makes a summary saveable to the knowledge base on demand, and hardens the whole atom corpus against two risks that saving richer content exposes.

### Added

- **📚 react-to-save** — react 📚 (`:books:`) on a posted audio summary → it becomes an **approved** `KnowledgeAtom` (permalink in front-matter, uploader/admin-gated, deduped by thread, atom id in the reply) that `mra-ask` retrieves. One atom per meeting; the summarizer now emits a retrieval-tuned `title`+`tags` in its existing LLM call (zero extra cost). Ephemeral `audio-atom` marker + atomic rename-mutex; `saveAtom` is now atomic (tmp+rename).
- **Injection defense (system-wide, all atoms)** — `formatAtomsForInjection` reframed so retrieved atoms are **untrusted reference data, not instructions**; `scanForInjection` heuristic flags directive content at save (audio **and** escalation atoms); `redactSecrets` broadened (AWS/GitHub/GitLab/Google keys, email, phone).
- **Membership-gated retrieval (system-wide)** — before injection, free-chat filters retrieved atoms by the querying user's channel access: **public → all, private/IM/mpim → members only, error → fail-closed**; cached (5-min TTL). Gates the whole corpus at the single injection chokepoint.

### Verified

- Full suite **888/888**, typecheck clean. Built via subagent-driven TDD (10 tasks, each spec+quality reviewed), shaped by a 6-agent design panel, gated by a whole-branch **opus** review.
- Two opus-review **must-fix** issues resolved before merge: a **fail-open** membership gate for DM/IM-origin atoms (`is_im` has no `is_private` → was classified public → could leak corpus-wide; now "public" is a positive `is_channel && !is_private` assertion), and an unrecoverable save-failure retry (marker now restored so 📚 retry works).

### Notes

- The 📚 save path is unit-tested + reviewed but **not yet Slack-live-verified** at tag time.
- Deferred follow-ups (opus-triaged): `countHighEntropyTokens` `=`-padding, `glpat-` test, phone over-redaction, atom title injected-but-not-injection-scanned, a few test-fixture/naming polish items.

### Tests

- `@pmk/cli`: **888** tests, 100% pass.

---

## [v0.28.1] — 2026-06-29 — audio long-file fixes (whisper-1, quota refund, monthly cap, diagnosability)

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.28.1)

### Why

Live testing of a real **45-minute** meeting recording exposed three issues the 8-second clip hadn't: long files failed to transcribe, failed attempts silently consumed the daily quota, and the failure reason wasn't recoverable from logs.

### Fixed

- **Default model → `whisper-1`.** `gpt-4o-mini-transcribe` is GPT-4o-based with a ~25-min token cap → `400 input_too_large` on long recordings (root-caused live; whisper-1 transcribed the same 45-min / ~5MB file in ~2 min). whisper-1 is bounded only by the 25MB request size, which the 16 kHz-mono re-encode satisfies — consistent with the existing size-based chunking.
- **Quota refund leak.** A single-chunk *total* failure emitted a gap-marker-only `partialTranscript`, which made the coordinator treat it as "cost incurred → don't refund" → reserved minutes leaked (two failed 45-min attempts ate 90 phantom minutes and tripped the daily cap). `transcribe` now returns `partialTranscript` only when a segment actually succeeded; total failures refund. Refunds target the **reserve-time** day/month bucket, so a job crossing a period boundary refunds the file it charged.
- **Failure diagnosability.** The underlying transcribe failure (HTTP status + code, e.g. `400 input_too_large`) is surfaced into the `audio.failed` event reason.
- **Cost estimate.** `USD_PER_MINUTE` 0.003 → 0.006 (whisper-1 list price) so `audio.transcribed.estimatedUsd` is accurate.

### Added

- **Optional whole-workspace monthly budget cap** — `audio.quota.globalMonthlyMinutes` with a monthly accumulator file; always tracked (so releases refund it), enforced only when configured.

### Verified

- Live: a 45-minute file transcribes end-to-end on whisper-1 (`audio.transcribed durationSec=2736 chunks=1 ms=132359` → `audio.summarized mode=long`).
- Code-reviewed (subagent): one MEDIUM (month-boundary refund) found, fixed, and covered by a cross-month test.

### Tests

- `@pmk/cli`: **847** tests, 100% pass (+ monthly cap incl. cross-month refund, total-failure-no-partial, failure-detail capture, whisper-1 default).

### Notes

- Cost (OpenAI bills in USD): whisper-1 $0.006/min. This deployment runs per-user 600/day, global 1800/day, **global 7500/month (≈ NT$1,485)**.

---

## [v0.28.0] — 2026-06-29 — Slack audio transcription → summary → planning

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.28.0)

### Why

Let meeting recordings and live audio clips flow through the gateway: upload or record audio in Slack → transcribe → auto-summary with a proactive next-step → continue planning / requirement-clarification in-thread with the uploader.

### Added

- **Audio pipeline** (`packages/cli/src/gateway/audio/`) — a detached coordinator (mirrors the `:cr:` ReviewCoordinator pattern): `categoryFor` routes audio → `claimAudio` → `🎧 轉錄中…` ack → stream-to-temp → ffmpeg probe → too-long gate → quota gate (actual minutes, before any API cost) → OpenAI transcription (ffmpeg re-encode to 16 kHz mono + byte-budget chunking for the 25MB limit) → raw transcript stored as thread context → signal-proportionate summary (short clip vs full PM-structured `long` mode) → posted in-thread.
- **Config** (`audio` block) — dark-launchable (`enabled:false` default) + first-use consent; OpenAI key via `{env}`/`{cmd}` SecretSource (never stored in config); `maxDurationSec` (2 hr cap); per-user / global daily quota.
- **Resilience** — abort + drain on shutdown (in-flight jobs post a `retry` notice), claim self-heal, secret redaction, prompt-injection framing, `retry` re-run from the thread.

### Fixed

- **Audio classification by filename extension** (#66) — a voice-memo `.m4a` arrived with sparse Slack metadata and `categoryFor` (mimetype/filetype only) returned "unsupported", so it never reached transcription. Added an `AUDIO_EXTENSIONS` fallback on the file name.

### Verified

- Live end-to-end: an 8-second clip → transcript → short summary (`audio.transcribed` + `audio.summarized` events).

### Tests

- `@pmk/cli`: **840** tests, 100% pass.

---

## [v0.19.0] — 2026-06-03 — gateway keep-awake hardening (throttle-proof + self-heal watchdog)

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.19.0)

### Why

The v0.18.0 demo smoke uncovered a silent multi-day gateway outage: a backgrounded daemon was App-Nap/sleep-throttled on macOS, starving Slack Socket-Mode's ping/pong (5 s window) — the socket reconnected endlessly but never stayed healthy, while the process stayed alive and the heartbeat kept ticking, so nothing looked wrong and the bot answered no one. This release makes that failure mode impossible-by-default and self-healing, and turns any residual unrecoverable state into a loud, alerting exit instead of a silent zombie.

### Added

- **Throttle-proofing** — [`keep-awake.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/keep-awake.ts). On macOS, `pmk gateway start` now holds a `caffeinate` power assertion bound to its own pid (`-w <pid>`, auto-released on death) for its whole lifetime, so a backgrounded daemon can't be throttled into starving the socket. Default flags `-is` (idle+system sleep; deliberately not the heavier `-dimsu` that holds the display awake — that remains available via `PMK_GATEWAY_CAFFEINATE_FLAGS`). No-op on non-macOS. Best-effort: a spawn failure never blocks startup.
- **Self-heal watchdog** — a pure [`SocketHealth`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/socket-health.ts) tracker (fed by a pong-timeout tap [logger](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/slack/socket-logger.ts) + the five real SDK conn-state events) drives a [`SocketWatchdog`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/slack/socket-watchdog.ts) (30 s ticks). On a wedged socket (≥3 pong-timeouts/60 s, or not `connected` past 60 s) it forces an in-process reconnect (time-boxed at 45 s so a hung reconnect can't pin the guard). A reconnect counts as failed only if the socket goes unhealthy again before 3 min of continuous health; after 3 confirmed failures the next unhealthy tick performs a **loud exit**.
- **Loud exit** — `PresenceBroadcaster.watchdogTerminate` records a `gateway.offline` (`reason: watchdog-unhealthy`, `broadcast:false` — an operator alert, not a stakeholder fan-out), DMs each `config.admins` (via `conversations.open`, over HTTP which works even when the WebSocket is dead) under a hard 15 s cap, then `process.exit(1)` — guaranteed even if the alert hangs or rejects. With no admins configured, the offline event + terminal log are the alert.

### Fixed

- Removed a dead `socket.on("reconnect", …)` listener in the Slack adapter (the SDK emits `reconnecting`, never `reconnect`).

### Tests

- `@pmk/cli`: **506** tests, 100% pass. New suites: `socket-health`, `keep-awake`, `socket-logger`, `socket-watchdog`, `socket-watchdog-alert`. Listener-survival-across-reconnect verified against the installed SDK source in a holistic review.

### Notes

- Host live-sanity (caffeinate child present, clean Ctrl+C shutdown) is an operator check, not covered by unit tests.
- Deferred: launchd/systemd service + boot auto-start; a `watchdogAlertChannelId` for channel (vs admin-DM) alerts; adaptive thresholds.

---

## [v0.18.0] — 2026-06-03 — adoption metrics + AcmeAds vertical demo (P4 · P5)

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.18.0)

### Why

Two priorities-plan strands land together. **P4 (adoption metrics)** answers "is anyone actually using this?" from local signals, so the kit's value can be judged without guessing. **P5 (vertical demo bundle)** gives a new operator a concrete, self-contained way to *watch* the knowledge loop work end-to-end on a fictional ad-tech workspace (AcmeAds), rather than reasoning about it abstractly.

### Added

- **`pmk adoption`** (P4) — [`packages/cli/src/adoption.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/adoption.ts). A pure report builder over the audit window, telemetry sidecar, atom corpus, and run markers ([`run-markers.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/run-markers.ts), `~/.pmk/adoption.json`): five clamped metrics (first-run / first-PRD markers, atom reuse rate, questioned rate, active-window turns).
- **AcmeAds demo content** (P5a) — [`acme-ads-seed.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/acme-ads-seed.ts): five approved AcmeAds atoms (ad placements, vCPM, customer migration, finance terms, an onboarding dedup rule), tagged `acme-ads-demo`, seeded/unseeded idempotently via `pmk demo seed` / `unseed`.
- **`pmk demo run`** (P5b) — [`commands/demo.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/commands/demo.ts) + [`demo-runner.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/demo/demo-runner.ts): posts the five guided questions as a real user (one-time `PMK_DEMO_USER_TOKEN`, `chat:write` only), correlates each `turn.processed`, and prints a Q→A transcript. Reply-readback uses the gateway **bot** token's `conversations.replies` (bot replies are always threaded). `--dm` / zero-config DM auto-open targets the bot DM (uses `im:history`); `--channel` targets a channel (needs the bot's `channels:history`). `--dry-run` previews.
- **AcmeAds demo walkthrough** (P5c) — [`examples/acme-ads-demo.md`](https://github.com/hanfour/pm-workspace-kit/blob/main/apps/docs/docs/examples/acme-ads-demo.md): a ~15-minute "watch the loop" guide, leading with the zero-credential manual DM path.

### Fixed

- Demo `readReply` no longer silently swallows `conversations.replies` failures — a missing bot scope (e.g. `missing_scope` for `channels:history` in a public channel) now surfaces in the transcript instead of a generic "did not stabilise".

### Verified

- The knowledge loop was verified **live** end-to-end on the host: a `pmk demo run` against the seeded AcmeAds corpus produced five `turn.processed` events with the correct atoms injected, the right audience tier, and the Q5 escalation boundary (`hadMraAsk`), with grounded answers. The automated transcript-capture additionally depends on the bot's reply-read scope (`im:history` for DMs / `channels:history` for channels) and on Slack delivering the demo user's messages — documented in the walkthrough's troubleshooting note.

### Tests

- `@pmk/cli`: **483** tests, 100% pass.

---

## [v0.17.0] — 2026-05-30 — atom usage telemetry (P2a)

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.17.0)

### Why

As the PKB grows, approved atoms need to stay high-signal and low-signal atoms need to become visible and removable (priorities-plan P2). That judgment can't be made without data on which atoms actually get reused and which get questioned after they're cited. v0.17.0 ships the **telemetry instrumentation** — the measurable foundation. The approver rubric + quarterly audit playbook (P2b) are deliberately deferred until real telemetry accumulates, so the rubric isn't written in a vacuum.

### Added

- **Atom telemetry sidecar** — [`packages/cli/src/gateway/atom-telemetry.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/atom-telemetry.ts). `~/.pmk/gateway/atom-telemetry.json` is the authoritative per-atom counter store (`reuseCount`, `lastRetrievedAt`, `questionedCount`, `lastQuestionedAt`). Bumps are **synchronous** (race-free under the daemon's parallel turns — a sync load-modify-save runs to completion before any other callback interleaves) and **crash-safe** (temp-file + rename), and are failure-isolated so telemetry can never break a turn or a reaction. The dedupe ledger is bounded (`QUESTIONED_KEYS_CAP`).
- **Citation linkage on `turn.processed`** — the event now carries optional `atomIds` / `channelId` / `threadTs` / `replyTs`, so a later 👎 or escalation can be mapped back to the atoms a reply cited. Atom `.md` files are never touched (the BM25 mtime index is never invalidated by telemetry).
- **`pmk gateway atoms telemetry [--json]`** — joins the sidecar with the approved corpus, lists each atom's reuse/questioned counts + age, sorted weakest-first, flagging **dead-weight** (never reused) and **load-bearing** (high reuse, no questions). Kept separate from `gateway audit` (runtime-health window) on purpose.

### Instrumentation

- **Reuse** is bumped at LLM success (next to the `turn.processed` emit), never on a failed turn.
- **Questioned** is bumped from a 👎 (`-1`/`thumbsdown`) on a cited reply (`x` stays reserved for pending-atom approval-reject) and from an escalation in a turn that injected atoms. Both paths dedupe (`reaction:…` / `escalate:…` keys) against Slack retries / re-reactions.

### Tests

- `@pmk/cli`: 446 → **459**, 100% pass. New `gateway-atom-telemetry` suite (sidecar, dedupe, cap eviction, runner wiring, report builder) + reaction/event coverage. Verified live on the host daemon: a cited DM bumped `reuseCount` to 1 and surfaced in `atoms telemetry`.

### Deferred (P2b)

- Approver rubric ADR + quarterly atom audit playbook — gated on accumulated real telemetry. `questionedKeys` pruning, telemetry-as-ranking-input, and a `gateway audit` summary line are future work.

---

## [v0.16.0] — 2026-05-29 — gateway onboarding (manifest · doctor · dry-run · demo seed)

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.16.0) · [PR #59](https://github.com/hanfour/pm-workspace-kit/pull/59)

### Why

Through v0.15 the gateway worked, but standing one up meant reading the source: `init` recited OAuth scopes line by line, there was no way to tell whether tokens / keys / mra workspace were actually wired before the daemon hit Slack, and the only way to test the retrieval → LLM → escalation path was to post real messages into a real channel. [PRD-2026-0006](./prds/2026-05-gateway-onboarding-prd) reframes the goal to one sentence: *a clean machine, without reading source, gets a bot answering in ~30 minutes.* v0.16 ships the five onboarding surfaces (FR1–FR5) plus the M6 baseline trial that the PRD's quality gate requires.

### Added

- **Slack app manifest** (FR1) — [`packages/cli/src/gateway/slack/manifest.template.json`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/slack/manifest.template.json) carries every required bot scope + event subscription. `MANIFEST_VERSION = "2026-05"` lives in [`manifest-version.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/slack/manifest-version.ts) (deliberately **not** inside the JSON, so Slack's schema doesn't reject the upload). `gateway init` now prints the manifest path + `api.slack.com/apps?new_app=1` instead of reciting scopes.
- **`pmk gateway doctor`** (FR2) — 8 read-only preflight checks (config-file mode 0600, Slack app + bot tokens via live `auth.test` / `apps.connections.open`, Anthropic echo, mra workspace, PKB content, channel ACL, manifest alignment). FAIL → exit 1; `--json` for CI / hooks. Each check is its own sub-module under [`doctor-checks/`](https://github.com/hanfour/pm-workspace-kit/tree/main/packages/cli/src/gateway/doctor-checks) so new failure modes add a file, not a branch.
- **`pmk gateway start --dry-run`** (FR3) — wraps the Slack `WebClient` at the outermost layer ([`dry-run-wrapper.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/slack/dry-run-wrapper.ts)); every write (`chat.postMessage` / `postEphemeral` / `reactions.add`) is intercepted, logged as a stub, and never sent. Events route to `dryrun-events-YYYY-MM.log`; Ctrl+C prints session metrics. Interception is centralized so no caller can forget to skip.
- **`pmk gateway demo seed|unseed`** (FR4) — seeds one `source: "demo-seed"` atom + a `demo-onboarding` channel allowlist entry so a new host can smoke-test the full retrieval chain, then `unseed` removes exactly what it added (symmetric, no residue).
- **Onboarding guide** (FR5) — [`gateway/onboarding.md`](https://github.com/hanfour/pm-workspace-kit/blob/main/apps/docs/docs/gateway/onboarding.md): a 30-minute sequence (manifest → tokens → init → doctor → demo seed + dry-run → go live), cross-linked with the README and `gateway/lifecycle.md`.

### Hardened (M6 trial finding)

- **`pkb-content` now FAILs on an empty PKB whose source can't fill it.** The M6 four-failure trial found the empty-PKB mode slipped through: the check only inspected config *shape*, so a gateway pointed at an mra workspace with 0 repos passed as a soft WARN and `doctor` exited 0. It now counts approved atoms on disk (read-only, new `atomCount` runner defaulting to `approvedAtomCount()`) and FAILs only when the source provably can't seed it (mra source with 0 repos / unreachable workspace, or `mra:` ingest with no `mraWorkspace`). A fresh-but-viable install (0 atoms, repos ≥ 1) stays a WARN — no false positive on clean installs.
- **`llm-provider` check (was `anthropic-key`) recognizes the claude-agent OAuth path.** The check tested only a raw Anthropic API key and FAILed (exit 1) when none was set — but `resolveProvider` falls back to the local `claude` login (claude-agent SDK / OAuth) when no key is present, so doctor was **false-FAILing a valid OAuth-only host** and blocking startup. It now mirrors the runtime resolution (`PMK_PROVIDER` → CLI `config.provider` → `auto`): in auto mode a key wins (echo-verified), else a present `claude` binary PASSes, else FAIL. New `claudeCli` runner + `llmProvider` on `DoctorContext`.

### M6 baseline (PRD-2026-0006 §9 quality gate)

The four runtime-blocking failures the gate demands we deliberately provoke — expired App-Level Token, nonexistent mra workspace, empty PKB, stale manifest — were each driven through `runDoctor` against the real checks:

| Failure mode | doctor verdict | exit | actionable hint |
|---|---|---|---|
| Expired App-Level Token | FAIL `slack-app-token` | 1 | regenerate at api.slack.com → App-Level Tokens |
| Nonexistent mra workspace | FAIL `mra-workspace` | 1 | verify path + `.collab/repos.json` |
| Empty PKB (0 atoms, 0 repos) | FAIL `pkb-content` | 1 | register repos, re-run doctor |
| Stale manifest (missing scope) | FAIL `manifest-alignment` | 1 | add the named scope to `oauth_config.scopes.bot` |

- **Doctor coverage: 4/4 (100%).** Pre-hardening it was 3/4 — empty PKB was the gap, now closed. The trial also surfaced (and fixed) the `llm-provider` OAuth false-FAIL above.
- **Live preflight, real environment → ready, exit 0.** `pmk gateway doctor` run against the maintainer's actual OAuth-only setup: real Slack tokens (team `slack-webhook`), **63 mra repos**, `PKB has 1 approved atom`, and `llm-provider` PASS — *"no API key set — will use local claude login (claude-agent SDK)"*. **7 pass / 1 warn (DM-only) / 0 fail.** No `ANTHROPIC_API_KEY` needed: the gateway runs on the host's existing `claude` login.
- **Live first-message turn confirmed (real host, OAuth, no key).** A DM to the running production bot drove the full path end-to-end: socket-mode receive → retrieval (`atomsInjected: 1`) → `audience: tech` (per-user override) → LLM turn via the local `claude` login → reply posted to Slack (*"在線，v0.16 gateway-DM 就緒。"*) + `reactions.add`, with `turn.processed` logged server-side. This is the decisive proof that the runtime LLM path needs no API key — the doctor `llm-provider` PASS is backed by a real turn.
- **Time-to-first-message: deferred, not faked.** The metric measures how long a *fresh operator who hasn't seen the source* takes — a number neither the maintainer (knows it cold) nor an automated agent (unrealistically fast, non-representative) can produce honestly. Baseline is deferred to the first real external onboarding rather than recording a misleading figure. See the PRD metrics note.

### Tests

- `@pmk/cli`: 371 → **446**, 100% pass. New / extended suites: `gateway-manifest`, `gateway-doctor` (every check PASS + FAIL path, including the new empty-PKB atom-count branches and the llm-provider auto/anthropic-api/claude-agent matrix), `gateway-dry-run`, `gateway-demo-seed`.

### Out of scope / backlog

- **Polished AcmeAds demo bundle** — priorities-plan P5. M4 ships only a smoke-test seed.
- **Atom quality rubric / telemetry** — priorities-plan P2, gated on this baseline.
- **Doctor auto-fix** — PRD §4 non-goal; doctor stays read-only forever.

---

## [v0.15.0] — 2026-05-21 — workspace-configurable audience domain examples

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.15.0)

### Why

v0.13.3 expanded the BIZ jargon cheat-sheet to 9 rows + 2026-05-20's v0.14.0 added a meta-rule reframing the cheat-sheet's last row (`AdFormat` / `placement` / `inventory`) and the PM example table (`vCPM` formula, `placement_id`, `PlacementRevenue` vs `AccountPayable`) as "from an ad-tech reference workspace; apply the discipline to your own domain". The reframe stops the bot from inventing ad-tech context unprompted, but it doesn't teach non-ad-tech workspaces what their *own* domain vocabulary should translate to — operators ended up either tolerating English terms in body text or forking the shared package to swap in domain-specific rows.

v0.15.0 closes that loop with a runtime extension point: `cfg.audience.domainExamples.{biz,pm}` carries per-workspace `{ techForm, targetForm }` rows that `pickGatewayPrompt(audience, extras)` appends to the BIZ / PM cheat-sheet at assembly time.

### Added

- **`pickGatewayPrompt(audience, extras?)`** ([`packages/shared/src/index.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/shared/src/index.ts)) — back-compat default (no extras → returns the base const unchanged for v0.7+ callers). With BIZ extras: appends a `Workspace-specific terms` block + a `Tech form | Plain-Chinese form` table. With PM extras: appends a `Workspace-specific examples` block + `Tech form (don't ask this way) | PM form (ask this way)` table. Tech / exec tiers ignore extras (no translation tables in those prompts).
- **`AudienceConfig.domainExamples`** ([`packages/cli/src/gateway/config.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/config.ts)) — `{ biz?: DomainExample[]; pm?: DomainExample[] }`. `loadGatewayConfig` back-fills the field on read so existing v0.7–v0.14 configs upgrade silently.
- **`pmk gateway audience example add|remove|list`** (CLI) and **`/pmk admin audience example add|remove|list`** (Slack) — admin commands to register translation rows at runtime. Slack syntax uses `=` as the separator so multi-word target forms survive whitespace tokenisation (`/pmk admin audience example add biz tenant = 客戶 / 訂閱戶`). Both surfaces re-key by `techForm` — adding a row that already exists updates instead of duplicating. Audit log records `audience.example.add` / `audience.example.remove` actions.
- **Wired through** at both prompt-assembly points: `FreeChatTurnRunner` ([`packages/cli/src/gateway/slack/free-chat-turn.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/slack/free-chat-turn.ts)) and `EscalationCoordinator` ([`packages/cli/src/gateway/slack/escalation.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/slack/escalation.ts)) now call `pickGatewayPrompt(audience, config.audience.domainExamples)`.

### Tests

- `@pmk/shared` 24 → **29** — `pickGatewayPrompt(audience, extras)` covered for: no-extras back-compat, BIZ table append, PM table append, tech/exec ignore extras, wrong-tier slot ignored.
- `@pmk/cli` 362 → **371** — Slack admin `audience example add/remove/list` covered for: append, multi-word target rejoin (`= 客戶 / 訂閱戶`), duplicate-techForm update-not-duplicate, unsupported-tier rejection, missing-`=` rejection, remove-not-found idempotency, list render, `loadGatewayConfig` back-fill from old shape.
- Total: 412 → **426** tests, 100% pass.

### Operator note

Same in-memory snapshot caveat as the rest of `audience`: edits via Slack admin or CLI write through to `~/.pmk/gateway.json`, but the running daemon keeps its in-memory snapshot until graceful restart:

```bash
kill -TERM $(cat ~/.pmk/gateway/gateway.pid) && pmk gateway start
```

Within the v0.11 marker window (5 min) the restart stays silent in Slack.

### Out of scope / backlog

- **Per-channel example overrides** — currently examples are workspace-scoped. If a host runs one Slack workspace that spans multiple distinct product domains (e-commerce in `#shop`, ad-tech in `#ads`), there's no way to tier examples by channel yet. Deferred until a real multi-domain workspace surfaces the need.
- **TECH-tier examples** — the tech prompt has no cheat-sheet to extend; if dogfood shows tech-tier replies also imprinting on ad-tech anchors, the next iteration would add a tech-specific addendum section. Not yet motivated by observed behaviour.

---

## [v0.14.0] — 2026-05-20 — SlackAdapter tranche 4 + post-v0.13.3 docs/prompt polish

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.14.0) · [PR #56](https://github.com/hanfour/pm-workspace-kit/pull/56)

### Why

Closes out the v0.13 SlackAdapter decomposition arc started in v0.13.0 (tranches 1–3: `presence` / `envelope-dedup` / `concurrency` / `escalation` / `free-chat-turn` / `inflight-queue`). After tranche 3 the adapter shell sat at 1043 lines — over the `<800` dispatcher-cleanup target set during v0.13 planning. Tranche 4 ships two more focused coordinators and folds in two small post-v0.13.3 backlog items that surfaced while sweeping for release.

### Fixed / Refactored

- **`slack/index.ts` 1043 → 734 lines** (closes the `<800` target). Adapter shell now == lifecycle (start / waitForPending / stop) + event-routing glue (handleMessage / handleAppMention / handleDmMessage / handleReactionAdded / handleSlashCommandEnvelope) + the ambient Slack-event types. Behavior unchanged; 412 / 412 tests still pass.
- **`slack/slash-command.ts` (new, 215 lines)** — `SlashCommandHandler` owns `/pmk <verb>` dispatch (`help` / `open` / `show` / `close` / `cases` / `admin`). Pure-helper `slashCommandArgsFromBody` and `SlashCommandScope` / `SlashCommandArgs` types move with it; `slack/index.ts` re-exports them so existing test imports (`gateway.test.ts`) keep working. Envelope-level glue (ack / dedup / blocklist / error logging) deliberately stays on `SlackAdapter.handleSlashCommandEnvelope` — those concerns are shared with every other Slack event type.
- **`slack/channel-mention.ts` (new, 180 lines)** — `ChannelMentionHandler` owns channel `app_mention` routing (slash forward / free-chat / case-mode LLM round + tracking summary). `SlashCommandHandler` and `FreeChatTurnRunner` injected via constructor so the dependency graph stays explicit.
- **`#1 channels-override docs catch-up`** — README quick-start and `lifecycle.md` deep-dive were missing the `set-channel` / `unset-channel` admin surface even though the feature shipped in v0.11.0 (#23) with full CLI + Slack admin coverage and 9 tests. Three small doc patches catch them up; resolution order at turn time now documented inline (per-user → per-channel → workspace default).
- **`#3 PM/BIZ ad-tech reframe`** — BIZ jargon table (`AdFormat` / `placement` / `inventory`) and PM example table (`vCPM` formula, `placement_id`, `PlacementRevenue` vs `AccountPayable`) were lifted from real OneAD-like dogfood. Both tiers now lead the relevant block with a workspace-context meta-rule: "the examples below are from an ad-tech reference workspace; apply the same translation discipline to your domain's terms — do not cite `AdFormat` / `placement` literally when they don't appear in the workspace." Workspace-configurable domain examples (`cfg.audience.domainExamples`) deferred to v0.14 backlog.

### Tests

`@pmk/cli` 362 → **362** (unchanged — refactor preserves behavior). `@pmk/shared` 24 → **24** including the "audience prompts have distinct bodies (cross-wire regression)" test which still passes after the BIZ + PM meta-rule additions.

### Live-Slack verify

Verified end-to-end on a real Slack workspace before tagging:

1. **DM `/pmk help`** → `handleDmMessage` → `slashCommand.run({scope: user})` — bot reply matches `case "help"` text exactly.
2. **Channel `@pmk /pmk help`** → `handleAppMention` → `channelMention.run` → slash forward → `slashCommand.run({scope: channel})` — bot reply matches `case "help"` text exactly. Confirms ChannelMentionHandler's `/pmk` forwarding branch.
3. **Channel `@pmk <free-chat>`** → `channelMention.run` (no slash prefix, no activeCase) → `freeChatTurn.run` — bot answered per prompt; `turn.processed` event emitted (`audience: tech`, `hadMraAsk: false`).
4. **BIZ-tier reframe** (temporarily removed user override to hit workspace default `biz`) — asked a non-ad-tech permission-control question; bot returned a 3-layer structural answer applying the cheat-sheet translations (`role` → 角色, `scope` → 歸屬關係 二次過濾) with zero ad-tech leak (`AdFormat` / `placement` / `inventory` never appear). Workspace-specific OneAD subsystem names (`ODM`/`OAM`/`SuperDSP`) DID appear because they are real workspace context, which is exactly what the reframe wants — meta-rule blocks unprompted cheat-sheet jargon insertion, not legitimate context references.

### Operator note

This is a refactor + prompt + docs release. No config migration needed. The gateway picks up new code on next graceful restart:

```bash
git pull && npm run -w @pmk/cli build
kill -TERM $(cat ~/.pmk/gateway/gateway.pid) && pmk gateway start
```

### Backlog (deferred to v0.14.x)

- **Workspace-configurable domain examples** — `cfg.audience.domainExamples` carrying per-workspace translation pairs + example questions, injected into BIZ/PM prompts at assembly time. Enables ad-tech workspaces to keep concrete `AdFormat` / `placement` anchors while non-ad-tech workspaces get their own domain vocabulary. Punted from v0.14.0 because the current single-workspace dogfood doesn't justify the new config surface + admin commands yet.

---

## [v0.13.3] — 2026-05-20 — gateway audience prompts: anti-bleed + BIZ translation table

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.13.3)

### Why

v0.13.2 made `biz` the default — verification showed the biz reply was dramatically cleaner than pm (zero code blocks, plain-Chinese structure, business-meaning section). But two follow-ups from the same dogfood round:

1. **PM tier was leaking code blocks.** A 4-line Ruby `def`/loop snippet appeared in the PM-tier reply to "admin 權限的核心邏輯", even though the PM prompt's existing rule said "No code blocks unless quoting an exact API name or table column". Root cause: prior turns in the channel were tech-tier replies with full Ruby blocks; the LLM was tone-matching the conversation history, not strictly following the system prompt.
2. **BIZ translation cheat-sheet was thin.** Only 3 examples inline (`AdFormat` → 廣告版型, `scope` → 篩選條件, `AASM` → 狀態機). For Rails-stack workspaces the bot will see `Devise` / `Doorkeeper` / `Rolify` / `CanCanCan` / `Sidekiq` / `migration` etc. all the time; without explicit translations the LLM either keeps the English term or invents inconsistent translations across turns.

### Fixed

- **PM prompt: explicit "no multi-line code blocks" rule** (`packages/shared/src/index.ts`). The existing "No code blocks unless quoting an exact API name or table column" stays, but the new wording forces inline-backtick-only for names (`PlacementRevenue`, `app/services/foo.rb`, `is_admin_permission?`) and demands prose description instead of multi-line snippets: "Ability 用 dynamic dispatch — Rolify 表裡的角色名稱被當 method 名稱呼叫" replaces the 4-line Ruby loop.
- **PM + BIZ: anti-bleed guardrail.** Both prompts now lead with the same first rule: **"Your tier dictates style, not the conversation history. If prior turns in this thread used multi-line Ruby/SQL blocks, do not tone-match — they were for a different reader."** This counters the LLM's default behaviour of mirroring conversation tone when the audience tier silently changes mid-channel.
- **BIZ: 9-row jargon translation table** (was 3 inline examples). Covers common web-stack terms: `Devise`/`Doorkeeper`/OAuth/JWT → 登入機制 / 第三方授權登入, `Rolify`/role → 角色管理, `CanCanCan`/`ability.rb` → 權限規則, `scope` → 資料篩選條件, `AASM`/state machine → 流程狀態管理, `Sidekiq`/cron → 背景排程, `migration` → 資料表結構變更, `controller`/endpoint → 後台處理動作, `AdFormat`/placement → 廣告版型. Bot is explicitly told to never leave the tech form alone in body text.
- **BIZ: explicit "對業務的實際意義" section convention.** When the answer has operational implications, the reply ends with a 1–3 bullet section spelling out what the user should know (matches the pattern observed in the v0.13.2 verification round).

### Tests

`@pmk/cli` 362 → **362** (unchanged). Shared package's "audience prompts have distinct bodies (cross-wire regression)" test still passes — the four prompts are still distinct after the edits. All 412 workspace tests still pass.

### Operator note

This is a prompt-only change inside `@pmk/shared`. The gateway picks up new prompts on next start — no config migration needed. To apply on an existing host:

```bash
git pull && npm run -w @pmk/cli build
kill -TERM $(cat ~/.pmk/gateway/gateway.pid) && pmk gateway start
```

The anti-bleed guardrail's effectiveness is measurable: if you observe a PM-tier or BIZ-tier reply that still includes a multi-line code block AFTER this upgrade, file an issue with the Slack thread URL — the prompt isn't strong enough yet and we need another iteration.

---

## [v0.13.2] — 2026-05-20 — gateway audience: re-flip default pm → biz

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.13.2)

### Why

v0.13.1 flipped `defaultAudience()` from `tech` → `pm` on the assumption that PM tier was the right "middle ground" for unknown / non-IT users. Live re-verification on a real workspace (2026-05-20, ~30 min after v0.13.1 shipped) showed the gap between `tech` and `pm` was too narrow for the actual product intent: PM tier still cites file paths (`app/models/ability.rb`), model names (`PlacementRevenue`), and method names — by design, because PM tier is for "PM who briefs engineers later". A true non-IT user (sales / ops / exec-adjacent) still got a code-flavoured reply with a stray Ruby block that the PM prompt's own "no code blocks unless quoting an exact API name or table column" rule was supposed to ban.

`biz` is the actual right default. The BIZ prompt forces jargon translation (`AdFormat` → 「廣告版型」, `scope` → 「篩選條件」, `AASM` → 「狀態機」), bans code blocks unless quoting operational SQL the user must run, and collapses implementation into "想看實作可以再問 IT". For the average pmk-gateway workspace this matches what the operator actually wants: non-IT stakeholders get plain-Chinese answers, IT/PM users opt in to the richer tiers explicitly.

### Fixed

- **`defaultAudience()` returns `{ default: "biz" }`** (`packages/cli/src/gateway/config.ts`). Same factory-only effect as v0.13.1 — existing `gateway.json` files are not modified on upgrade. PMs and engineers opt in via per-user override:
  ```bash
  pmk gateway audience set <PM-USER-ID> pm
  pmk gateway audience set <IT-USER-ID> tech
  ```
- **Test assertion follows the factory** — same back-fill test in `gateway.test.ts` flipped from `default === "pm"` to `default === "biz"`; intent unchanged ("legacy configs back-fill with the default").

### Tests

`@pmk/cli` 362 → **362** (unchanged). All 412 workspace tests still pass.

### Operator note

If you're upgrading from v0.13.1 (or any earlier version) and want non-IT users to get BIZ-tier replies:

```bash
pmk gateway audience default biz
# Optionally add PM-aware users (will still get file/model refs they can forward):
pmk gateway audience set <PM-USER-ID> pm
# Restart gateway so the in-memory config snapshot updates:
kill -TERM $(cat ~/.pmk/gateway/gateway.pid) && pmk gateway start
```

The `pm` and `tech` tiers still exist and work — only the *default* changed.

---

## [v0.13.1] — 2026-05-20 — gateway audience: flip default tech → pm

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.13.1)

### Why

Same-day dogfood on v0.13.0 surfaced a product mismatch the audience-tier code has carried since v0.8.0: `defaultAudience()` returned `{ default: "tech" }`, so every unknown / unconfigured user got engineer-grade replies with file paths, API names, and `:`-separated module references. A test channel with a non-IT teammate (PM / ops) saw the bot answer "ability.rb 沒有全域 admin 角色" with file-line refs and a `dynamic dispatch` callout — accurate but unusable for the actual reader. The four prompts (`tech` / `pm` / `biz` / `exec`) already differentiate cleanly; the bug was that the **default flipped the wrong way** for a typical pmk-gateway workspace where most stakeholders are non-IT.

### Fixed

- **`defaultAudience()` returns `{ default: "pm" }`** ([`packages/cli/src/gateway/config.ts`](https://github.com/hanfour/pm-workspace-kit/blob/main/packages/cli/src/gateway/config.ts)). `pm` is the middle tier: structural findings without formulas, jargon translated (`AdFormat` → 「廣告版型」, `scope` → 「篩選條件」, `AASM` → 「狀態機」), PM-framed questions back to the user. IT users opt in via explicit per-user override (`/pmk admin audience set <@user> tech` or `pmk gateway audience set <userId> tech`).
- **Existing installs are unaffected on disk** — the factory only fires when `audience` is missing from `gateway.json`. Upgrading admins who want the new behaviour can either delete the `audience.default` line and reload, or run `pmk gateway audience default pm` to flip it explicitly.

### Tests

`@pmk/cli` 362 → **362** (unchanged). One existing back-fill assertion in `gateway.test.ts` flipped from `default === "tech"` to `default === "pm"` to match the new factory; the assertion's intent was always "legacy configs get back-filled with the default" — the specific value is what changed. All 412 workspace tests still pass.

### Operator note

If you've been running v0.13.0 (or any earlier version) and want non-IT users to get the new behaviour, run on the gateway host:

```bash
pmk gateway audience default pm
pmk gateway audience set <YOUR-IT-USER-ID> tech
# Then restart the gateway so the new config snapshot is in-memory:
# Ctrl+C the foreground process, or kill -TERM <pid>, then `pmk gateway start`.
```

The audience field is loaded into memory at adapter construction (the same in-memory snapshot caveat as `escalation`), so a config change requires a restart to bite.

---

## [v0.13.0] — 2026-05-20 — SlackGateway harness + adapter decomposition + FIFO inflight queue

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.13.0)

### Why

The v0.7 → v0.12 gateway picked up presence broadcast, per-channel audience, monthly audit logs, msg_too_long hardening, anthropic-api as default, token.usage rollups — all landed on a 1708-line `SlackAdapter` monolith with **zero automated coverage**. Every change in that series had to be verified by hand via live-Slack dogfood because instantiating the adapter required real Slack tokens and a live socket connection. Two problems compounded:

1. **No safety net for a refactor.** The adapter mixed Slack transport + session + LLM + mra-ask + escalation + atoms + reactions + presence + slash commands. Splitting it into focused modules — the only way to keep adding features without the file becoming write-only — was hostage to live verification per change.
2. **Two latent multi-user bugs were invisible.** Rapid follow-up messages from the same user were silently dropped behind a misleading `:hourglass: 你上一則訊息還在處理，請稍候` notice that implied queue semantics; and parallel @-mentions in the same channel raced on a shared `chat-session.json`, so the second writer's turn was overwritten on disk even when both Slack-side replies landed.

v0.13 closes both: a constructor-injected fake transport + 27-test integration harness lands first, then four tranches incrementally extract focused modules under that safety net, and the two multi-user bugs get fixed with semantics that match what the UX always implied.

### Added

- **`SlackGateway` integration harness** (PRs [#52](https://github.com/hanfour/pm-workspace-kit/pull/52)) — `packages/cli/test/harness/slack-fakes.ts` provides `FakeWebClient`, `FakeSocketModeClient`, `FakeLlmProvider`, `FakeMra`, and `buildHarness()`. `SlackAdapter` constructor now accepts optional `web` / `socket` / `llm` / `mraDoctor` / `runMraAsk` overrides (production path is byte-equivalent — defaults to real wiring when none supplied). 27 new integration tests cover DM happy-path, mra-ask escalate, channel @-mention free-chat, channel-with-active-case, `/pmk admin` slash command, reaction-based atom approval, presence broadcast / restart matrix, msg_too_long retry, and envelope dedup across all three event paths. The harness is the prerequisite that made tranches 1–3 below safe to land.
- **Multi-user channel concurrency** (PR [#53](https://github.com/hanfour/pm-workspace-kit/pull/53)) — the `inFlight` lock key changes from `channelId` to `${channelId}:${userId}`. Different users in the same channel can now ask the bot questions in parallel without waiting for each other's 60–90 s mra-ask round. A single user's rapid double-tap stays serialised (the original intent of the lock). Busy-notice text changes from `:hourglass: 已有訊息在處理中` → `:hourglass: 你上一則訊息還在處理，請稍候` to match the now per-user semantics.
- **Append-only channel message log** (PR [#53](https://github.com/hanfour/pm-workspace-kit/pull/53)) — `packages/cli/src/gateway/channel-log.ts` replaces the read-modify-write `chat-session.json` with per-channel JSONL: `~/.pmk/gateway/slack/channels/<channelId>/messages.jsonl` (and per-thread under `threads/<ts>/messages.jsonl`). `appendChannelTurns` uses a single `fs.appendFileSync` syscall → POSIX-atomic, so concurrent parallel writers from the new per-user-per-channel lock all land instead of last-write-wins dropping turns. `loadChannelTurns` streams + skips malformed lines + supports `limit` / `sinceMs` filters, and triggers a one-time migration from legacy `chat-session.json` on first read.
- **FIFO inflight queue** (PR [#55](https://github.com/hanfour/pm-workspace-kit/pull/55)) — `packages/cli/src/gateway/slack/inflight-queue.ts` replaces the pre-v0.13 "drop second message + misleading busy notice" model. Rapid follow-up messages behind an in-flight LLM round now actually queue FIFO (default depth 3) and drain in submission order. Key is the caller's: `userId` for DM, `${channelId}:${userId}` for channel @-mention. At-cap submissions get an explicit `:no_entry: 你已有多則訊息排隊中（上限 3 則），請等回覆後再發` rejection notice instead of silent drop. Queued submissions get `:hourglass: 你上一則還在處理，這則已排入隊伍（會依序處理）`. Slack envelope handlers now return fast (fire-and-forget) so the 3-second ack window stays comfortable.
- **Graceful shutdown drain** (PR [#55](https://github.com/hanfour/pm-workspace-kit/pull/55) review) — `SlackAdapter.stop({ drainTimeoutMs })` reordered to `socket.disconnect` → `queue.waitForAll` (bounded) → `presence.offline`. The SIGINT/SIGTERM handler passes `25_000` ms (K8s SIGKILL kicks in at 30 s); a stuck LLM round logs `drain timed out after 25000ms; abandoning remaining in-flight work` and continues so SIGKILL isn't what reaps the process. Without the drain, queued turns died with `process.exit(0)` — users who saw the "排入隊伍" notice never got a reply.

### Changed

- **`SlackAdapter` decomposed** (PRs [#52](https://github.com/hanfour/pm-workspace-kit/pull/52), [#54](https://github.com/hanfour/pm-workspace-kit/pull/54), [#55](https://github.com/hanfour/pm-workspace-kit/pull/55)) — three tranches under the new harness:
  - **Tranche 1** extracts `slack/presence.ts` (146 lines — broadcast fan-out + #44 suppress-on-fast-restart), `slack/envelope-dedup.ts` (45 lines — bounded-LRU dedup), `slack/concurrency.ts` (36 lines — `runWithConcurrency`). Adapter `1708 → 1597` (-111).
  - **Tranche 2** extracts `slack/escalation.ts` (308 lines — outbound `@-mention IT contacts` + inbound IT-reply absorb + asker-synthesis follow-up). Adapter `1640 → 1411` (-229).
  - **Tranche 3** extracts `slack/free-chat-turn.ts` (509 lines — full turn orchestration: seed + retrieval + prune + LLM + mra-ask + escalate + reply) and `slack/inflight-queue.ts` (141 lines — the new FIFO queue). Adapter `1411 → 1010` (-401).
  - **Net: -698 lines (-41%)** from the v0.12.0 baseline. Tranche 4 (dispatcher cleanup, target `<800` lines) is deferred.
- Behaviour byte-equivalent across all three tranches; the harness's tests pass without modification at every step, which is exactly the safety net tranche 1 promised.

### Tests

`@pmk/cli` 312 → **362** (+50). Major additions:

- **Integration harness** (27 tests, Phase 1–3) — DM happy-path (3), mra-ask escalate round (3), channel @-mention free-chat + case path (2), `/pmk admin` slash (3), reaction-based atom approval (4), presence broadcast restart matrix (5), msg_too_long retry hardening (3), envelope dedup across DM / @-mention / slash (4).
- **Multi-user concurrency** (PR #53, 2 tests) — different users in same channel proceed in parallel; same user double-tap blocked with per-user notice.
- **Append-only channel log** (PR #53, 7 tests) — append-on-empty, FIFO ordering, malformed-line skip, `sinceMs` cutoff, legacy migration round-trip, `entriesToMessages` shape, multi-channel isolation.
- **FIFO inflight queue** (PR #55, 10 unit tests) — `enqueue` contract (`ran`/`queued`/`QueueFullError`), default `maxDepth=3`, FIFO order under release, key independence, error isolation (throwing work doesn't poison queue), `waitForAll` correctness, `onLog`-throwing-defence (broken logger can't lock a key out forever).
- **Inflight queue adapter integration** (PR #55, rewritten suite) — different users still parallel without queue notice, same-user double-tap queues with correct UX text, 4th submission rejected with cap notice.
- **Graceful shutdown drain** (PR #55 review, 2 tests) — `stop()` waits for in-flight work before broadcasting offline; `stop({ drainTimeoutMs })` honours timeout when work is genuinely stuck and logs the abandon.

Total across the workspace: 362 → **412** pass, 0 fail.

### Operator note

**User-visible Slack text changed.** Rapid follow-up DM/@-mentions now see one of three messages instead of the pre-v0.13 single dropped one:

- 1st follow-up while bot is replying: `:hourglass: 你上一則還在處理，這則已排入隊伍（會依序處理）` — and the message **will be processed**, not dropped.
- 4th submission while 3 are already queued: `:no_entry: 你已有多則訊息排隊中（上限 3 則），請等回覆後再發` — this one IS dropped, but explicitly.
- Channel @-mention from a different user while bot is busy with someone else: no notice at all, both run in parallel.

**Zero migration on disk.** The new `channels/<channelId>/messages.jsonl` layout migrates from legacy `chat-session.json` automatically on first read of an existing channel. Operators can `rm` legacy files manually after observing the migration in `events.log`, but the reader is idempotent — re-running upgrade is safe.

**Shutdown takes longer.** Pre-v0.13 graceful shutdown was sub-second; v0.13 now waits up to 25 s for queued / running LLM rounds to complete before exiting. The trade-off: users who saw the "排入隊伍" notice actually get their reply, instead of silent drop on `kill`. K8s `terminationGracePeriodSeconds` should be ≥30 (the default).

---

## [v0.12.1] — 2026-05-19 — README + CLI version catch-up

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.12.1)

### Why

Two non-feature drifts caught during a v0.12 review, neither blocking but both visible: the README `Latest release` section was stuck at v0.10.1 while the tag stream had marched to v0.12.0 (two minor versions of gateway hardening invisible to anyone reading the repo front page), and `pmk --version` had been reporting `0.7.0-dev` since v0.7.0 because Commander's `.version()` was a string literal that the v0.10.1 `bump-version.mjs` work never reached. Tying both off in one patch so the v0.12 series ends with the repo's outward-facing version surfaces in sync.

### Fixed

- **`pmk --version` no longer hardcoded.** `packages/cli/src/index.ts` now imports `version` from `../package.json` (via `resolveJsonModule`) and feeds it into Commander's `.version()`. The path resolves identically at compile time (`src/../package.json`) and at runtime from the built `dist/index.js` (`dist/../package.json`), both pointing at `packages/cli/package.json`, so `npm run version:bump` propagates to the CLI surface from this release forward with no additional wiring.

### Docs

- **README `Latest release` caught up v0.10.1 → v0.12.0.** Header date + version updated, narrative paragraph extended with the v0.10.1 → v0.12.1 chain (gateway presence + per-channel audience + monthly audit logs in v0.11.0, `msg_too_long` three-layer defense + `Context safety` audit section in v0.11.1, `anthropic-api` soft-flip + `token.usage` + `Token usage` audit section in v0.12.0, this README/CLI catch-up in v0.12.1), and four new rows in the release table.

### Tests

`@pmk/cli` 312 → **312** (unchanged): the version-source change is a 1-line wiring fix verified by a smoke test (`pmk --version` reports the bumped value, 0.12.0 before and 0.12.1 after `version:bump`). No new test was added because the fix relies on TypeScript's `resolveJsonModule` + Node's relative-`require` resolution, both of which are exercised by every release build; a dedicated unit test would test the runtime, not the change.

### Operator note

Zero migration. Existing `~/.pmk/` state and gateway config carry forward unchanged. Anyone scripting against `pmk --version` should be aware the reported value finally tracks the real release tag — if a script relied on the stale `0.7.0-dev` marker, update it.

---

## [v0.12.0] — 2026-05-08 — gateway: anthropic-api as default provider

### Why

v0.11.1 hardened the gateway against `msg_too_long` by lowering caps and adding an auto-retry path, but cause #2 from the 2026-05-07 incident — `claude-agent-sdk` spawning the local `claude` CLI and inheriting the host's `~/.claude/` config (skills/hooks/MCP descriptions) as un-budgeted system context — was absorbed by tighter caps, not eliminated. v0.12.0 flips the default to the direct Anthropic SDK so SDK overhead is no longer a budget unknown, and restores cap headroom.

Spec: [`apps/docs/docs/plans/2026-05-08-gateway-anthropic-api-default.md`](./plans/2026-05-08-gateway-anthropic-api-default). Migration: [v0.12 migration notes](./gateway/v0.12-migration).

### Changed

- **Default LLM provider auto-resolves to `anthropic-api` first** (was `claude-agent`). Soft flip — users with `ANTHROPIC_API_KEY` set auto-switch; users without it stay on `claude-agent` with no behavioural change. `PMK_PROVIDER=claude-agent` still pins the legacy path explicitly.
- **Cap defaults restored to operationally useful values** now that SDK overhead is gone on the default path:
  - `PMK_MAX_SESSION_TOKENS` 25_000 → 60_000
  - `PMK_SEED_CAP` 12_000 → 30_000
  - `PMK_MRA_RESULT_CAP` 16_000 → 40_000
- **`gateway init` prompts for `ANTHROPIC_API_KEY`** after Slack tokens; stored in `~/.pmk/gateway.json` `apiKey` field at mode 0600. Empty input keeps existing value or falls back to env var. The running gateway daemon needs a graceful restart to pick up a newly-set apiKey (matches the existing audience/escalation config-mutation pattern).

### Added

- **`token.usage` event** in `events-YYYY-MM.log` — emitted by `AnthropicApiKeyProvider.chat()` after each successful stream completion, when an `actor` is provided in `ChatOptions`. Fields: `actor`, `provider`, `model`, `inputTokens`, `outputTokens`, optional `cacheReadTokens` / `cacheCreationTokens`. Best-effort write — failures don't break the chat.
- **`Token usage` section** in `pmk gateway audit` rolls up the new events: total in/out, cache read (when non-zero), top-3 per-actor by input tokens, per-model breakdown.
- **`ChatOptions.actor`** optional field on the `LlmProvider.chat()` interface for usage attribution. Threaded through `chatWithContextRetry` automatically; CLI command-side wiring is future work.

### Tests

`@pmk/cli` 304 → **312** (+8): `resolver.ts` autoResolve order (apiKey-preferred + fail path), `AnthropicApiKeyProvider.chat()` token-usage emission with mocked stream + `finalMessage()`, no-emission when actor undefined, `events.ts` round-trip for `token.usage`, `audit.ts` aggregation, `audit-format.ts` `Token usage` rendering for non-zero + zero cases. Cap-default test assertions flipped from v0.11.1 values to v0.12.0 values.

### Forward-looking

`claude-agent` provider stays as a soft-flip fallback indefinitely. Re-evaluate deprecation in v0.13+ based on usage data from the new `Token usage` audit section. $-cost calculation is a v0.13+ candidate, gated on a stable price-table source. SlackGateway integration harness remains tracked as a v0.11.2 follow-up.

---

## [v0.11.1] — 2026-05-07 — gateway `msg_too_long` hardening

### Why

A live Slack thread on 2026-05-07 returned `pmk 內部錯誤：An API error occurred: msg_too_long` after several `mra-ask` rounds. Root-cause analysis surfaced four issues and v0.11.1 layers defenses against all of them so the failure mode does not reach production users again. See [`apps/docs/docs/plans/2026-05-07-gateway-msg-too-long-hardening.md`](./plans/2026-05-07-gateway-msg-too-long-hardening) for the full design spec, and `2026-05-07-gateway-msg-too-long-hardening-implementation.md` for the per-task TDD plan.

### Fixed

- **`msg_too_long` no longer reaches end users.** Three layered defenses:
  - (a) `pruneSessionIfNeeded` now runs **before** the LLM call (was after — closed a fail-loop introduced in v0.8.1 where a session over budget could never recover because prune only fired after a successful call).
  - (b) The PKB seed and `mra-ask` results are capped at write-time so a single bloated message cannot single-handedly exhaust the input window.
  - (c) Any residual `msg_too_long` triggers a typed `PmkContextTooLongError`, an automatic `forcePruneToMinimum`, and a retry. The reply is prefixed with `:scissors: 對話過長，已自動裁掉 N 輪舊訊息` so users know context was trimmed. Hard failure (both calls reject) shows `:x: 對話太長，請開新 thread 重新提問` instead of the raw API error.

### Changed

- `PMK_MAX_SESSION_TOKENS` default lowered 60_000 → 25_000 to leave headroom for system prompt, retrieval prefix, the SDK-inherited host context (`claude-agent-sdk` spawns the local `claude` CLI, which inherits `~/.claude/` skills/hooks/MCP descriptions), the new turn, and the model's reply.

### Added

- New env vars `PMK_SEED_CAP` (default 12_000 chars) and `PMK_MRA_RESULT_CAP` (default 16_000 chars) for per-host tuning. The previously-hardcoded 24_000-char `mra-ask` truncation in `buildMraSuccessMessage` is replaced by `PMK_MRA_RESULT_CAP`.
- New event types in `events-YYYY-MM.log`: `context.exceeded` (with `phase: "first-call" | "synthesise"`), `context.force-pruned`, `message.capped` (with `kind: "seed" | "mra-result"`).
- `pmk gateway audit` gains a `Context safety` section rolling up the new events. Tighten the `*_CAP` env vars if `context.exceeded` appears in your weekly audit.
- Helper `chatWithContextRetry` extracted to `packages/cli/src/gateway/slack/context-retry.ts` so the retry+force-prune+events pattern is unit-testable in isolation (no `SlackGateway` integration harness needed) and reused at both LLM call sites (`runFreeChatTurn` first-call, `synthesiseAfterMra` mra-ask round).

### Tests

`@pmk/cli` 274 → **304** (+30): unit coverage for `capMessageContent`, `forcePruneToMinimum`, `pruneSessionIfNeeded` extras-aware budgeting, `approxTokensFor` with `extra` param, `PmkContextTooLongError` detection, the six-discriminant `chatWithContextRetry` (happy / non-context error / context-then-success-with-scissors / context-then-fail / `dropped=0` degenerate / `phase=synthesise` audit), audit `contextSafety` rollup, formatter `Context safety` section non-zero + zero-count rendering, and the three new event-type round-trip in `gateway-events.test.ts`.

The seed-cap and mra-result-cap wiring sites in `slack/index.ts` and the `runFreeChatTurn` retry-prefix wiring rely on the constituent helpers' unit tests + manual verification (no `SlackGateway` integration harness in this release; tracked as a follow-up).

### Forward-looking

v0.12 is planned to switch the gateway provider from `claude-agent-sdk` to `anthropic-api`, removing the SDK-inherited host-context as a budget unknown. The cap mechanism from v0.11.1 stays; only the budgets relax toward the model's true context window. See the v0.12 stub at the end of the v0.11.1 design spec.

---

## [v0.11.0] — 2026-05-05 — gateway presence + per-channel audience + monthly audit logs

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.11.0) · closes [#23](https://github.com/hanfour/pm-workspace-kit/issues/23), [#44](https://github.com/hanfour/pm-workspace-kit/issues/44) · milestone [v0.11](https://github.com/hanfour/pm-workspace-kit/milestone/8)

### Why

Two issue-driven items plus one v0.10.x debt cleanup, sized to ship as one minor release:
- **#44** — kill→restart cycles broadcast spurious "重新上線" (live-observed during v0.10.0 verification).
- **#23** — `pickAudience` had no channel tier, forcing per-user overrides for "this channel defaults to exec" cases.
- **events.log unbounded growth TODO** from v0.10 — bumped in priority because #44 adds presence events on every start/stop.

See the [v0.11 migration notes](./gateway/v0.11-migration) for a focused operator-facing summary of the layout + behaviour changes.

### Added

- **Per-channel audience override** ([#23](https://github.com/hanfour/pm-workspace-kit/issues/23)) — new `cfg.audience.channels: Record<channelId, AudienceKey>` tier between per-user and workspace default. CLI: `pmk gateway audience set-channel <channelId> <key>` / `unset-channel`. Slack admin: `/pmk admin audience set-channel #channel <key>` / `unset-channel`. `extractChannelId` helper handles `<#C0X|name>` mention, `<#C0X>` bare mention, and raw `C0X` / `G0X` / `D0X` IDs. Resolution order at turn time: per-user → per-channel → workspace default.
- **Graceful-shutdown marker** ([#44](https://github.com/hanfour/pm-workspace-kit/issues/44)) — single-use file at `~/.pmk/gateway/shutdown-marker` written on `SIGTERM`/`SIGINT`. The next `startHeartbeat()` reads + consumes it to distinguish "kill -> restart" from a real crash; `wasOffline=false` and the back-online broadcast is suppressed when the offline gap is under 5 minutes.
- **Presence event types in `events.log`** ([#44](https://github.com/hanfour/pm-workspace-kit/issues/44)) — `gateway.online` and `gateway.offline` join the JSONL stream with monotonic per-process `seq`, human-readable `reason` (`crash-recovery` / `graceful-fast-restart` / `graceful-long-downtime` / `shutdown`), `broadcast` bool, and `offlineDurationMs`. Lets the audit detect rapid restart cycles and the graceful-vs-crash split.
- **Monthly-partitioned JSONL ledger** (PR #47) — new `packages/cli/src/gateway/monthly-jsonl.ts` shared util powers both `events.log` and `admin.log`. Files are now `~/.pmk/gateway/events-YYYY-MM.log` / `admin-YYYY-MM.log` (UTC month). Legacy single-file ledgers from v0.10 are still read-only-merged so upgrades don't lose history. No eviction — operators can `rm` ancient partitions manually; the reader silently skips missing months.

### Fixed

- **Restart-cycle broadcast spam** ([#44](https://github.com/hanfour/pm-workspace-kit/issues/44)) — heartbeat is no longer deleted on graceful shutdown (it stays for `offlineDurationMs` accounting), and `broadcastBackOnline()` checks the gap before posting. The same change exposes the issue's secondary symptom: `broadcast()`'s O(N) serial fan-out is now `runWithConcurrency(limit=3)`, finishing in seconds instead of 20+ s and isolating per-recipient errors. Live-Slack verified: a 1.3-second graceful restart records `gateway.online ... broadcast:false offlineDurationMs:1332` and the channel sees no spurious "重新上線" message.
- **`events.log` unbounded growth** (v0.10.x debt) — closed by the monthly partitioning above.

### Tests

248 → **274** (+26 across `@pmk/cli`). Major additions:
- Heartbeat marker decision matrix (5 branches: first boot, marker fresh, marker stale, no-marker fresh heartbeat, no-marker stale heartbeat) + corrupt-marker safety + upgrade-migration story
- `runWithConcurrency` (4 cases: empty list, peak in-flight respected, single-task rejection isolated, limit > task count)
- `pickAudience` channel tier (5 cases: channel applies absent user, per-user beats channel, fall-through, undefined channelId, back-fill on old config) + empty-string channelId guard
- `/pmk admin audience set-channel` / `unset-channel` end-to-end (mention wrapping, raw ID, garbage rejection, round-trip)
- Monthly partitioning (current-month write + legacy NOT written, legacy + partition merge order, multi-month aggregation with `sinceMs` cutoff, default 12-month window, legacy mixed-content malformed-line skip, admin-log mirror)

Plus a new **`@pmk/shared`** test surface (was 0 → **24**): shape-based snapshot tests covering `BASE_RULES`, all four audience prompts, `pickGatewayPrompt` round-trip, `AUDIENCE_KEYS`, `PROMPTS` map coverage, and `DEFAULT_CONFIG` shape.

Total across the workspace: 274 → **324** pass, 0 fail.

### Operator note

Zero migration. All schema changes are additive and back-fill-compatible. **First kill→restart after upgrade still broadcasts "重新上線" once** — the v0.10 gateway shut down without writing a marker, so the v0.11 build correctly treats it as a fresh boot. From the second graceful restart onward, suppression works.

For tail-style debugging, switch from `tail -f ~/.pmk/gateway/events.log` to `tail -f ~/.pmk/gateway/events-$(date -u +%Y-%m).log` (note the `-u` for UTC, since partitions roll on UTC month boundaries).

## [v0.10.1] — 2026-05-05 — workspace version sync + mra stdout cap

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.10.1)

### Why

Two trailing items from the v0.10 milestone close, neither feature-shaped: workspace `package.json` files had drifted to `0.3.0` while git tags marched to `v0.10.0`, and `runMraAsk` accumulated stdout via `+=` with no upper bound — both observational risk on v0.10.0 day, but worth tying off before the v0.11 milestone opens its own surface.

### Added

- **`scripts/bump-version.mjs`** + root npm script `version:bump` — bumps root + every `apps/*` and `packages/*` `package.json` to a given semver in one pass. Used to bring all 7 manifests in sync to `0.10.1`. Lands the tag-vs-manifest sync into the release flow so the next minor close cannot drift again.
- **Exported `MAX_MRA_STDOUT_BYTES` (10 MiB)** from `packages/cli/src/adapters/mra.ts` — soft cap on captured `mra ask` stdout, matching the old `execFile` `maxBuffer` default.

### Fixed

- **`runMraAsk` stdout accumulator** — switched from `string +=` to `chunks.push() + join` to remove the latent O(n²) string-concat cost on large outputs, and added a soft 10 MiB cap that SIGTERMs the child if exceeded. Defence in depth: live `mra ask` rounds are KB-scale, but a wedged subprocess streaming unbounded output would have pressured host memory in the prior implementation. The overflow reason is also classified as **non-transient**, so the v0.7.3 retry-once policy doesn't burn a second round on a path that just reproduces the same overflow.
- **`package.json#version` workspace drift** — root and 6 sub-packages now report `0.10.1` instead of the stale `0.3.0` they had carried since v0.4.

### Tests

247 → **248** (+1): `runMraAskWithBinary` overflow case — fake mra writes past the cap, asserts `ok=false`, reason mentions both `stdout exceeded` and the exact `MAX_MRA_STDOUT_BYTES` byte count, and `attempts === 1` (proves overflow is treated as non-transient).

Total across the workspace: 273 → **274** pass, 0 fail.

### Operator note

Zero migration. The cap is generous (10 MiB) and the overflow reason surfaces clearly in `events.log` (`mra-ask.end ok=false`) plus the user-facing failure message. Hosts that previously relied on capturing >10 MiB of `mra ask` stdout (none observed in dogfood) would now see a non-ok result with the explicit cap — but at that scale the prior code path was already O(n²) and would have stalled the gateway.

For the next release, run `npm run version:bump <semver>` before tagging — the bump should be its own commit so the tag points at a tree where every manifest already reads the new version.

## [v0.10.0] — 2026-05-04 — gateway observability + Slack UX

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.10.0) · closes [#22](https://github.com/hanfour/pm-workspace-kit/issues/22), [#24](https://github.com/hanfour/pm-workspace-kit/issues/24) · milestone [v0.10](https://github.com/hanfour/pm-workspace-kit/milestone/7)

### Added

- **`pmk gateway audit [--days N]`** ([#24](https://github.com/hanfour/pm-workspace-kit/issues/24)) — operator-facing rollup of recent knowledge-loop activity: per-user / per-audience turn breakdown, mra-ask success/retry/fail split with median duration, escalate triggered / absorbed / pending counts and median time-to-IT-reply, atom corpus stats with top contributors, plus flags for stuck pending atoms (> 24h) and stale escalations (> 48h). Window defaults to 7 days; `--days` accepts 1–365.
- **`~/.pmk/gateway/events.log`** — append-only JSONL ledger for the four event types the audit consumes (`turn.processed`, `mra-ask.end`, `escalate.triggered`, `escalate.absorbed`). Mirrors `admin.log` in shape and contracts; tolerant reader skips malformed lines.
- **Live mra-ask progress in Slack** ([#22](https://github.com/hanfour/pm-workspace-kit/issues/22)) — `runMraAsk` now uses `spawn` instead of `execFile` so each stdout line streams into the placeholder message via a 3-second last-line-wins throttle. The 30–90s mra round shows `[ask] PKB loaded`, `[ask] querying...` etc. tick by instead of a static spinner. `web.chat.update` rate well under Slack Tier 3; trailing fire cancelled on completion so a late progress line can't briefly overwrite the synthesised reply.

### Fixed

- **ANSI escape codes in progress placeholder** — live-Slack verification on 2026-05-04 caught a defect: `mra` colorizes its `[ask]` / `[pkb]` tags with ANSI SGR sequences (`\x1b[1;37m[ask]\x1b[0m querying: erp`), and the original sanitizer in #43 only stripped Slack mrkdwn meta. Slack rendered the residual `[1;37m` / `[0m` as literal text, making the streaming UX worse than the static spinner v0.10 was meant to replace. Sanitizer now strips ANSI SGR before mrkdwn meta. Extracted as `sanitizeProgressLine` in `src/gateway/slack/progress.ts` for direct unit testing.
- **`mraDoctor` stale-workspace fall-back** — long-standing comment-vs-code mismatch in `src/adapters/mra.ts`. Comment promised "stale `cfg.mraWorkspace` falls back to cwd walk so a host with a valid workspace ancestor isn't silently broken"; code returned `ok:false` instead. Code now matches the spec, with the error reason mentioning both the stale config and the failed walk so operators see the full picture.

### Notes

- Audience binding is captured at turn time, so changing `audience default` after the fact does not rewrite the audit's history.
- Atom corpus stats (`total`, `approved`, `pending`, `topContributors`) are intentionally lifetime, not window-scoped — atoms persist in `~/.pmk/knowledge/` across windows.

### Tests

193 → **247** (+54 across the milestone): `pmk gateway audit` formatter + integration cases (#24), throttle leading/trailing/cancel behaviour (#22), spawn-based `runMraAsk` retry / SIGTERM / progress / partial-line handling (#22), `sanitizeProgressLine` ANSI + mrkdwn + length-cap, `mraDoctor` fall-back semantics.

### Operator note

Zero migration. `events.log` auto-creates on first write; progress streaming activates automatically when an mra-ask round runs. If `cfg.mraWorkspace` was previously set to a now-deleted path, the runtime now silently falls back to a cwd-walk (the gateway startup pre-flight still warns at boot, so misconfiguration isn't hidden — just no longer fatal at request time).

## [v0.9.1] — 2026-04-28 — `/pmk` real Slack slash-command (no leading-space workaround)

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.9.1) · closes [#39](https://github.com/hanfour/pm-workspace-kit/issues/39)

### Why

Real-Slack verification of v0.9.0 found that typing `/pmk admin help` in Slack triggered Slackbot's "/pmk 是無效指令" intercept and never reached the bot. Slack's client blocks `/`-prefixed messages whose slash-command isn't registered on the app side. The only way to actually deliver the message was to type a leading space (` /pmk admin help`) so the gateway's existing `message`-event path could pick it up after `text.trim()`. Same gap had existed for every `/pmk` command since v0.7.0 (`help`, `open`, `show`, `close`, `cases`).

### Fixed

- **Real Slack slash-command** — `/pmk` is now registered as a Slack slash-command on the app side; SlackAdapter subscribes to the Socket Mode `slash_commands` envelope (`packages/cli/src/gateway/slack/index.ts`). No more leading-space workaround. Slack autocompletes `/pmk` and the bot replies as a top-level message (slash commands have no anchoring message, so no thread).
- The legacy ` /pmk ...` text-message path stays in place as a fallback for users who learned the workaround and for deployments where the slash-command isn't registered.
- Empty body (`/pmk` alone) routes to `help` so first-time users discover the surface.

### Added

- `slashCommandArgsFromBody(body)` — exported pure helper that translates a Slack `slash_commands` envelope body into `handleSlashCommand` args. Lets us unit-test the rest/scope decision without instantiating `SlackAdapter`.

### Changed

- `handleSlashCommand`'s `threadTs` is now optional. Slash-command envelopes have no anchor message, so omitting it is correct; the legacy text-message path still passes a thread_ts.
- `chat.postMessage` only includes `thread_ts` when defined (was always passing it before, even when undefined).

### Tests

185 → 193 (+8): `slashCommandArgsFromBody` for DM/channel scope split, empty-text fallback to `help`, missing user_id/channel_id returns null, undefined body returns null, DM-only check stays downstream.

### Operator note

Existing v0.9.0 deployments need to (one-time):

1. Register `/pmk` as a Slash Command at `https://api.slack.com/apps/<APP_ID>/slash-commands` (Socket Mode is on, no Request URL needed)
2. Reinstall the app to add the `commands` scope
3. Restart `pmk gateway start` with the v0.9.1 binary

Until step 3 is done, the leading-space path is the only one that works. After step 3, both paths work in parallel.

## [v0.9.0] — 2026-04-28 — Slack admin commands + audit log

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.9.0) · closes [#31](https://github.com/hanfour/pm-workspace-kit/issues/31)

### Added

- **`/pmk admin <subcommand>`** runs gateway-config mutations from inside Slack — no host terminal needed for day-to-day ops. Subcommands cover `status`, `audience`, `escalation`, `atoms` (list/show/approve/reject), `admins`, and `audit`. See the [Admin commands section](./gateway/lifecycle) of the lifecycle doc.
- **`pmk gateway admin <add|remove|list|audit>`** — host CLI counterpart for bootstrapping the very first admin and rotating the set. Bootstrap is intentionally terminal-only — there is no Slack path to grant yourself admin.
- **Append-only audit log** at `~/.pmk/gateway/admin.log`. Every admin mutation, whether from Slack or CLI, writes one JSONL line capturing `actor`, `origin`, `action`, `args`, `ok`, and (on failure) a `reason`. Surfaced via `/pmk admin audit [N]` and `pmk gateway admin audit [N]`.
- **`cfg.admins: string[]`** in `~/.pmk/gateway.json`. Back-fills to `[]` for legacy configs so existing deployments keep working with no migration step.
- **`isAdmin(cfg, userId)`** helper used by the Slack adapter's `/pmk admin` route gate.

### Trust model

- **Bootstrap requires terminal access.** The first admin must come from the host CLI; you cannot grant yourself admin from Slack.
- **DM-only.** `/pmk admin` in a channel returns `:no_entry_sign:` and does nothing. Keeps audit-relevant mutations out of channel scrollback.
- **Last-admin protection.** Removing the only admin is refused — even self-removal — to prevent locking the workspace out of the Slack admin path entirely. Add a replacement first.
- **Slash-command surface is a deliberate subset.** `init`, token rotation, `atoms edit`, process stop/restart, and blocklist mutation are all CLI-only. `atoms edit` in particular: pasted Slack content would land verbatim in retrieval, and the CLI's `$EDITOR`-with-validation path is safer.

### Tests

166 → 185 (+19): `isAdmin` true/false + legacy back-fill, audit-log round-trip + tail-limit + malformed-line skip + non-fatal write failure, Slack handler help / unknown subcommand / audience set + invalid tier / admins add+remove + last-admin protection + invalid Slack-id rejection / audit subcommand surfaces entries / escalation default vs repo pool isolation, plus mention parsing (`<@U0X>`, `<@U0X|name>`, bare `U0X`, garbage).

## [v0.8.5] — 2026-04-28 — Slack reaction-based atom approval

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.8.5) · closes [#21](https://github.com/hanfour/pm-workspace-kit/issues/21)

### Added

- **✅ / ❌ reactions on the bot's pending-notice** now approve / reject the atom in-flow:
  - ✅ (`white_check_mark`, `heavy_check_mark`, `+1`) → `approveAtom`, posts ":books: 已生效..." reply
  - ❌ (`x`, `-1`) → `rejectAtom` (deletes the file), posts ":wastebasket: 已捨棄..." reply
- Trust model: only the original IT contributor (`atom.source.contributorUserId`) can react. Other reactors are silently ignored. Random thread participants can't approve atoms.
- `KnowledgeAtom.approval?: { channelId, messageTs }` captures the bot's confirmation post `ts` so reactions can be mapped back to the originating atom. Atoms saved before v0.8.5 don't have this anchor and can't be reaction-approved (CLI fallback still works).
- `findAtomByApprovalMessage(channelId, messageTs)` helper for the Slack handler.

### Changed

- `gateway init` walkthrough now lists `reactions:read` scope and `reaction_added` event subscription as v0.8.5+ requirements. Existing v0.7.x apps without these scopes keep working — no events fire, TTL auto-promote remains the safety net.
- The pending-notice text now invites reaction directly: "直接 ✅ 或 ❌ react 這條訊息可立即 approve / reject".

### Tests

162 → 166 (+4: anchor lookup matches; mismatched channel/ts returns undefined; legacy atoms without anchor return undefined; approval round-trips through save/load).

## [v0.8.4] — 2026-04-28 — BM25 / TF-IDF retrieval for knowledge atoms

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.8.4) · closes [#19](https://github.com/hanfour/pm-workspace-kit/issues/19)

### Added

- New `packages/cli/src/gateway/atom-index.ts` — BM25-scored TF-IDF index over approved atoms via `@pmk/rag`. Pending atoms are excluded at index-build time (the v0.7.4 TTL gate is preserved). Index file persisted at `~/.pmk/knowledge/.index/<scope>.json`; auto-rebuilds when any atom file's mtime is newer than the index's `builtAt`.
- `pmk gateway atoms reindex [--scope <name>]` — force-rebuild the index. Useful after tweaking thresholds or to confirm the index is current.
- `PMK_ATOM_VECTOR_THRESHOLD` env var — corpus-size threshold above which `searchAtoms` switches from keyword overlap to BM25. Default `50`.

### Changed

- `searchAtoms` now picks its scoring path at runtime by corpus size:
  - `< threshold` (small corpus): keyword + tag overlap (the v0.7.0 path; cheap, predictable)
  - `>= threshold` (large corpus): BM25 via the new index
- BM25 falls back to keyword on empty results, so single-token CJK queries that the tokenizer can't handle still work.

### Why

The keyword + tag scoring drifts as the corpus grows past a few dozen atoms — partial token matches and CJK bigram noise surface irrelevant atoms above relevant ones. Atom retrieval that's *worse* than no retrieval is dangerous because the model treats them as ground truth. BM25 fixes the ranking quality without requiring an external embedding API.

(Issue title was "vector retrieval" but `@pmk/rag` is BM25 / TF-IDF, which is the practically-useful upgrade. Pure JS, no embedding cost, no network dependency.)

### Tests

158 → 162 (+4: index excludes pending, BM25 returns approved-ordered, approvedAtomCount filter, mtime invalidation triggers rebuild).

## [v0.8.3] — 2026-04-28 — atoms search + edit CLI + commander option pass-through

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.8.3) · closes [#20](https://github.com/hanfour/pm-workspace-kit/issues/20)

### Added

- **`pmk gateway atoms search <query> [--scope <name>] [--limit N]`** — wraps `searchAtoms()` for dry-run retrieval ranking. Useful for sanity-checking after a new atom lands ("would this be retrieved when someone asks X?") without DM-ing the bot. Output: rank | id-prefix | scope | tags | question table.
- **`pmk gateway atoms edit <id-or-prefix>`** — opens the atom's `.md` in `$EDITOR` (fallback `vi`). Post-save validation: re-parses via `gray-matter`, ensures `id` and `createdAt` are unchanged, restores the pre-edit version on parse failure. Tag/summary/answer changes are unrestricted.

### Fixed

- **Commander option pass-through.** Previously `pmk gateway atoms list --pending`, `--scope`, `--limit` etc. were eaten by Commander as unknown root options before reaching the gateway handler. Workaround was `pmk gateway atoms list -- --pending`. Now `--xxx` flags pass through cleanly via `enablePositionalOptions()` + `passThroughOptions()`.
  - The deprecated `pmk gateway escalation add --default <userId>` form still works (still emits a deprecation warning).

### Tests

158/158 pass (no new — the underlying `searchAtoms` and `findAtomByPrefix` are tested; CLI integration verified via manual smoke).

## [v0.8.2] — 2026-04-28 — escalate self-tag detection

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.8.2) · closes [#30](https://github.com/hanfour/pm-workspace-kit/issues/30)

### Fixed

- When a model emits `escalate` but the resolved escalation pool is empty (or contains only the asker themselves), the gateway no longer silently logs and drops the mention. It now posts a visible `:warning:` message in the Slack thread naming the config gap and the exact `pmk gateway escalation add ...` commands to fix it. The pending-escalation marker is also skipped (no point waiting for an absorb that can't happen).
- The asker is filtered out of the resolved pool before any `@`-mention. Previously, if the only configured contact happened to be the same person who asked the question, the bot would `@`-mention them at themselves.

### Added

- `pickEffectiveEscalationPool(cfg, repo, askerUserId)` helper in `gateway/config.ts` — single-source-of-truth for "which contacts should we @-mention given this asker?". Used by `handleEscalation` and unit-tested in isolation.

### Caught by

2026-04-28 dogfood: real escalate flow on a PM scoping question logged `escalate requested but no contacts configured; skipping mention` while the bot's Slack reply degraded to prose ("建議兩個行動: SQL 查 / 找 AOE/PM 同仁"). The host had no way to tell from Slack that the v0.7 escalate flow was suppressed for a config reason.

### Tests

156 → 158 (+2: pool-with-asker filters self; both-pools-empty stays empty).

## [v0.8.1] — 2026-04-28 — session context-window auto-pruning

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.8.1) · closes [#18](https://github.com/hanfour/pm-workspace-kit/issues/18)

### Added

- `pruneSessionIfNeeded(session)` in `gateway/messaging.ts` — when a session crosses `MAX_SESSION_TOKENS` (default `60_000`, override via `PMK_MAX_SESSION_TOKENS` env), drops the oldest non-seed turns. Always preserves the PKB seed pair plus the most recent `KEEP_RECENT_TURNS` (default 10) user/assistant pairs; inserts a synthetic `(此處省略 N 輪較舊的對話以節省 context)` marker so the model knows there was earlier history.
- Idempotent — re-running on an already-pruned session is a no-op until enough new turns push back over cap.
- Host log line `pruned session: dropped N turn-pair(s); now <tokens> approx tokens` confirms when it fires.

### Why

Until v0.8.1, `UserSession.messages` accumulated forever. Each gateway-DM turn pushes 2 messages (user + assistant), the mra-ask round adds 2 more, the PKB seed adds 2 on first turn. After ~50 turns in a single thread the session approaches the model's context window — slow LLM round-trips, eventual `context_length_exceeded`, linear token-cost growth. v0.8.1 caps that.

### Tests

151 → 156 (+5: under-cap no-op, over-cap pruning preserves seed + tail, idempotent on already-pruned, no-seed branch, single-huge-message edge case).

## [v0.8.0] — 2026-04-28 — `pm` audience tier

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.8.0) · closes [#27](https://github.com/hanfour/pm-workspace-kit/issues/27)

### Added

- New audience tier `pm` between `tech` and `biz`. Keeps full structural depth (file paths, model names, real findings) for *what exists*, but translates *questions back to the user* into PM vocabulary — no formulas, no SQL, no bare schema column names. Includes a translation cheat-sheet in the prompt so the model has explicit examples ("vCPM = cv / impression × 1000 × price?" → "vCPM 在你們有兩種意思：對廣告主報的成本 vs 對媒體分潤的單價。要看哪一種？").
- `pmk gateway audience set <userId> pm` and `pmk gateway audience default pm` now valid.
- `AUDIENCE_KEYS` exported from `@pmk/shared` updated to `["tech", "pm", "biz", "exec"]`.

### Caught by

Live dogfood 2026-04-28: a real PM project-scoping question got an excellent tech-tier reply (BigQuery vs API Gateway structural finding was perfect) but alignment questions phrased in formula-grade vocabulary that no PM could answer without first re-asking engineering — defeating the point. The PM tier closes that gap.

### Tests

148 → 151 (+3: prompt body assertions, AUDIENCE_KEYS shape, per-user pm setting).

## [v0.7.5] — 2026-04-28 — mra timeout-kill mis-classification

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.7.5) · PR [#25](https://github.com/hanfour/pm-workspace-kit/pull/25)

### Fixed

- **Critical**: Node's `execFile` timeout-kill produces `err.killed=true` / `err.signal="SIGTERM"` (with `err.code=null`), but the v0.7.0 detection checked `err.code === "ETIMEDOUT"` — so timeouts had **never** been correctly identified. Every timeout was labeled `Command failed: <argv>`, mis-leading operators and the LLM, and tripping the v0.7.3 retry-once on questions that always needed more time than the cap.
- Detect signaled-kill via `err.killed` / `err.signal === "SIGTERM"` in addition to the original `ETIMEDOUT` code path.

### Changed

- Default mra-ask timeout 120s → **300s**. Live dogfood (2026-04-28) showed a complex 4-clause CJK question legitimately needs 160s of mra-internal LLM time; the v0.7.0 cap was killing healthy queries.
- Slack placeholder copy `(最多 2 分鐘)` → `(最多 5 分鐘)` to match.

### Caught by

A real escalate-flow turn with a multi-clause CJK whitelist question. Symptoms looked like "mra returned no results" but were actually pmk's premature `SIGTERM`. Manual reproduction of the same query: exit 0, 160s, perfect 3 KB answer.

## [v0.7.4] — 2026-04-28 — atom approval (TTL hybrid)

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.7.4) · PR [#15](https://github.com/hanfour/pm-workspace-kit/pull/15) · closes [#14](https://github.com/hanfour/pm-workspace-kit/issues/14)

### Added

- `KnowledgeAtom` gains `status: "pending" | "approved"` and `expiresAt?: number`. Fresh atoms enter `pending` with a 24h TTL.
- `pmk gateway atoms` CLI: `list [--all|--pending|--approved] [--scope <name>]`, `show <id-or-prefix>`, `approve <id-or-prefix>`, `reject <id-or-prefix>`. ID prefix matching: any unique prefix resolves.
- `loadAtoms()` auto-promotes pending atoms whose `expiresAt` has passed (idempotent on subsequent loads).

### Changed

- `searchAtoms()` now filters out `status: "pending"` atoms — pending content is invisible to retrieval until promoted.
- Slack absorb confirmation message changed from ":books: 已吸收..." to ":hourglass_flowing_sand: 暫存為 pending, 24h 後自動生效..." with id prefix + approve/reject CLI hints.

### Compatibility

Atoms written by v0.7.0–v0.7.3 have no `status` field on disk; the parser treats missing as `approved` so the existing corpus keeps working without rewrites.

### Tests

141 → 148 (+7 covering pending exclusion, auto-promotion, approve/reject, prefix collision).

## [v0.7.3] — 2026-04-28 — gateway dogfood follow-ups (round 2)

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.7.3) · PR [#13](https://github.com/hanfour/pm-workspace-kit/pull/13)

### Added

- Startup-time `mraWorkspace` validation: `runGateway()` logs the workspace state at boot — `mra workspace: <path>`, a stale-warn, or `not configured … falling back to launch-cwd walk`. Stale paths surface at startup instead of at first DM.
- `MraAskResult.attempts` field; `runMraAsk` retries once on transient failures (no stderr, not timeout, not binary-missing). Matches the 2026-04-28 dogfood signature where a manual retry succeeded.
- New `packages/cli/src/gateway/messaging.ts` — `buildIngestSeed`, `buildMraFailureMessage`, `buildMraSuccessMessage`, `truncate` extracted from `slack/index.ts` for testability.

### Tests

132 → 141 (+9 covering helper formatting, retry attempts, startup hooks).

## [v0.7.2] — 2026-04-28 — gateway dogfood follow-ups (round 1)

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.7.2) · PRs [#11](https://github.com/hanfour/pm-workspace-kit/pull/11), [#12](https://github.com/hanfour/pm-workspace-kit/pull/12) · closes [#8](https://github.com/hanfour/pm-workspace-kit/issues/8), [#9](https://github.com/hanfour/pm-workspace-kit/issues/9), [#10](https://github.com/hanfour/pm-workspace-kit/issues/10)

### Added

- `GatewayConfig.mraWorkspace?: string` — explicit absolute path to the workspace dir holding `.collab/repos.json`. Lets `pmk gateway start` run from any cwd. `PMK_MRA_WORKSPACE` env override available for CI/containers.
- `mraDoctor({workspace?})` — explicit workspace wins when set AND valid; stale config returns a clear hint instead of silently falling through to cwd walk.
- `pmk gateway init` prompts for the path (auto-suggests detected workspace from cwd).
- `pmk gateway status` shows configured path with `(ok)` / `(no .collab/repos.json)` marker.

### Changed

- Failed `mra ask` now surfaces stderr / partial stdout in both the gateway host log AND the LLM's apology context (via `mra-stderr` / `mra-partial-stdout` fenced blocks). The model is instructed to cite the specific cause instead of a generic "unknown".
- `pmk gateway escalation add/remove` accepts the canonical positional `default` (no dashes); legacy `--default` form still works but emits a deprecation warning.
- Slack userId validation in CLI (`^[UW][A-Z0-9]{2,}$`) rejects typos like `@hanfour` early.

### Tests

119 → 132 (+13 covering config back-fill, env override, mraDoctor branches, escalate parsing, audience picker, runMraAsk hard-failure).

## [v0.7.1] — 2026-04-27 — gateway prompt override

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.7.1) · PR [#7](https://github.com/hanfour/pm-workspace-kit/pull/7)

### Fixed

- **Critical**: live dogfood revealed the v0.7 directive layer (`mra-ask`, `escalate`) was effectively dead. `BASE_RULES` (inherited by all gateway-DM prompts) opens with "you have NO tools, NO skills…" which contradicts the `GATEWAY_TOOLBOX` rules. Models defaulted to the safer no-tools rule and refused to emit directives.
- Fix: prepend an explicit override at the top of `GATEWAY_TOOLBOX` re-permitting the directive blocks for gateway-DM context.

Without this fix all the v0.7 plumbing worked in unit tests but the LLM never started the chain — the bot would say "I don't have access to the code" exactly when it should have asked pmk to run mra-ask.

## [v0.7.0] — 2026-04-27 — pmk gateway (Slack bridge, Socket Mode)

[GitHub release](https://github.com/hanfour/pm-workspace-kit/releases/tag/v0.7.0) · PR [#6](https://github.com/hanfour/pm-workspace-kit/pull/6) · ADR-0006, PRD-2026-0005

### Added

- **`pmk gateway`** CLI verb with `init / start / status / stats` plus the audience and escalation pool subcommands. Host runs the bridge in the foreground; users DM or `@`-mention `@pmk` from their existing Slack workspace.
- **Slack Socket Mode adapter** (`@slack/socket-mode` v2). No public URL, no tunnel, no SaaS. Heartbeat-driven offline UX with `:zzz:` / `:wave:` broadcasts.
- **DM personal sessions + channel-shared cases** persisted under `~/.pmk/gateway/slack/`.
- **Per-thread session isolation** — top-level DMs share a "main" session, each Slack thread gets its own.
- **Channel free-chat fallback** when no active case (with PKB grounding instead of refusing).
- **Audience-aware prompts** (`tech` / `biz` / `exec`) — same answers, different tone. Per-user override.
- **Auto-mra-ask round** — model emits a fenced `mra-ask` block, pmk runs `mra ask <repo>`, synthesises with the result.
- **Escalate → absorb → retrieval** — model emits `escalate`, pmk `@`-mentions an IT contact, absorbs their reply as a `KnowledgeAtom` (`~/.pmk/knowledge/<scope>/<slug>.md`), retrieves it for future similar questions.
- **Slash commands** inside Slack: `/pmk open|show|close|cases|help`.
- **Honest offline UX** — heartbeat file ticked every 30s; on stale (> 60s) or graceful shutdown, broadcasts presence change to recent conversations.

### Security / hardening

- **Path traversal sandbox** for atom storage — `safeScope()` strips everything outside `[a-zA-Z0-9_-]` at every entry point. Prompt-injected `repo: ../../tmp/foo` lands as `tmp-foo`, never escapes `~/.pmk/knowledge/`.
- **Bounded envelope LRU** (2 000 entries) prevents memory growth on long-running hosts.
- **gray-matter** for atom front-matter — newlines / quotes / backslashes don't corrupt files.
- **Race fix**: pending-escalation marker claimed before LLM extraction (no duplicate atoms on fast IT replies).
- **Timeouts** — extractor + mra-ask both capped at 120s.

### Tests

75 → 119 (+44 covering thread isolation, audience picker, escalate parser, atom round-trip, ranked search).

## [v0.6] — 2026-04 — pmk case (long-lived bug investigation files)

PR [#5](https://github.com/hanfour/pm-workspace-kit/pull/5)

`pmk case` verb — symptom / hypotheses / evidence / next-questions persisted across sessions. The `case-update` fenced-block protocol becomes the foundation reused by v0.7's gateway flow.

## [v0.5] — 2026-04 — pmk × mra bridge

PRs [#2](https://github.com/hanfour/pm-workspace-kit/pull/2), [#3](https://github.com/hanfour/pm-workspace-kit/pull/3), [#4](https://github.com/hanfour/pm-workspace-kit/pull/4) · ADR-0005, PRD-2026-0004

`pmk ingest mra:--all` and `pmk explore <repo>` — code-intelligence work delegated to [multi-repo-agent](https://github.com/hanfour/multi-repo-agent) instead of growing pmk's own grep.

## [v0.4] — 2026-04 — desktop app + full CLI

PR [#1](https://github.com/hanfour/pm-workspace-kit/pull/1)

Electron desktop app (chat panel + worktree manager). CLI verbs M0-M7: `propose / draft / discuss / ask / debug / index / resume / worktree / tdd`.

## [v0.1–v0.3] — 2026-03 to 2026-04 — initial templates + traceability

Front-matter validation, Mermaid dependency graph, ADR / handoff / north-star templates, Confluence sync, Docusaurus docs site (EN + zh-TW). See [git log](https://github.com/hanfour/pm-workspace-kit/commits/main) for the early PRs.
