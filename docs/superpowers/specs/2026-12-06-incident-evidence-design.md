# Incident threads as evidence

Companion to mra's change-knowledge design (`docs/superpowers/specs/2026-12-06-change-knowledge-design.md` in multi-repo-agent), which answers "why is the code like this" from the pull requests that produced the lines.

## Goal

People ask the gateway what a senior engineer on the project would know: why a report showed a completion rate over 100%, why an ad ran outside its targeted region, whether a fix is live. An evaluation set of 30 real questions about one product showed that most of those answers are not in pull requests: they are in the Slack thread where the problem was reported, investigated and resolved ("fixed in the new version, reports from 07/14 are correct"). This design keeps those threads as evidence, linked to the code changes they mention, and lets answers quote them with the same rules as PR evidence.

## Premise

Same as the change-knowledge design: **store evidence, not conclusions.** A thread is kept verbatim; nothing summarises it at capture time. An answer quotes it with attribution the program assembles, keeps "what the thread says" apart from "what the code does now", and says when it read only part of a thread. Atoms (LLM-extracted question/answer pairs) are not used for this and are unchanged.

## Which threads, and who decides

A thread becomes evidence only when a person marks it. Classifying threads as "resolved incidents" automatically would decide what is true by guess.

- **Reaction.** A 📚 reaction on any human message in a thread, in a channel the gateway is configured for, captures that thread. (Today 📚 only saves a bot audio summary as an atom; that keeps working unchanged: on a bot audio summary 📚 still means "save as atom".) The gateway replies in the thread with what it captured and how to remove it.
- **Admin command, for backfill.** `pmk knowledge capture-thread <permalink>` (CLI, and an admin-only Slack command) captures a thread by link; used to load the threads behind an evaluation set and older incidents.
- **Removal.** Removing the reaction, or `pmk knowledge forget-thread <permalink>`, deletes the capture.

## What is stored

Per thread, under `~/.pmk/knowledge/threads/<channel-id>/<thread-ts>.json`:

- `channel` (id and name), `threadTs`, `permalink`, `capturedAt`, `capturedBy` (who reacted or ran the command), `schema`.
- Every message: `ts`, author id and display name, `origin` (`human`; `bot` for bot users and app messages; `gateway` for this gateway's own messages, which never support a claim on their own), text as Slack returned it, edits (`edited.ts`), files referenced (names and types, not contents), and a content hash.
- `status`: `complete`, or `partial` with what is missing (a page of replies that failed, messages the bot cannot read), or `unavailable` with the error.
- **Links found in the text**, recognised by the program: GitHub PR, commit and issue URLs (repo, number or SHA), and identifiers the workspace configures patterns for (campaign, placement, order numbers). These are the anchors that connect a thread to code.
- `project`: from a linked PR or commit's repository when there is exactly one; else from the channel's configured project; else none. Never guessed from the text.

The capture re-reads the thread when its latest reply is newer than the capture, so a correction later in the thread is kept. Captures are idempotent (same hash, no rewrite) and written atomically.

## Linking to code

- **Thread → change.** A thread that links a PR or commit is attached to it: `mra why` output for lines that PR produced lists the threads that mention it ("discussed in <permalink>"), quoted by the same rules.
- **Change → thread.** When a question names an identifier (a campaign number) or a symptom, retrieval searches thread texts as well as PR evidence; a thread found this way is reported as "a thread that mentions X", not as the cause, unless it links the change that produced the code in question.
- A thread that links nothing is still evidence of what people said and when, and is quoted as such.

## Answering

The answer rules of the change-knowledge design apply unchanged, with threads as one more source kind:

- Attribution and permalinks are built by the program from stored messages; the model never paraphrases a reason as fact.
- `gateway` and `bot` origin messages never support a claim alone; a human's message saying "fixed" is reported as what that person said on that date, not as proof the fix is live. Whether the fix is in the code at the answer's SHA is checked through the linked change (is the commit an ancestor of the SHA?), and said either way.
- A question that needs runtime data (what a report showed on a day) is answered with how the number is computed, where to look and what the thread recorded; the answer says the current data was not read.

## Access

- Only channels configured for the gateway are captured. Capture needs `channels:history` (and `groups:history` for private channels); the manifest lists them, but whether the installed app was granted them has to be checked.
- A captured thread is quoted only to people who can read its channel: in that channel, or in a DM to a member of it (checked with `conversations.members`, cached briefly, fail-closed when the check fails).
- Thread texts stay on this machine; they are never sent to GitHub and never written into a repository.

## Evaluation

The 30-question set for the first pilot product is scored with the sources behind each question as ground truth (the threads the question came from, captured with `capture-thread`). Scored separately: found the right thread or PR, quote fidelity, whether the answer separates what was said from what the code does now, and whether a runtime-data question is answered with how to check instead of a number.

## First version: the contract

Review showed that a correct quote does not make the incident's attribution, the fix's status or the reader's access correct. The first version keeps the evidence contract and leaves out everything that decides those three by inference.

**Kept:**

- **One product, listed channels, admin capture only.** A config allowlist names the channels and the project each belongs to (`knowledge.threadChannels: [{channel, project}]`), set as in *Setting it up quickly*; capture and `forget-thread` are admin commands (CLI and `/pmk admin knowledge`). No reaction capture yet.
- **A complete reader.** `conversations.replies` with cursors, rate-limit retries and per-page status; files listed with name and type and marked not read. "Complete" means "everything the API showed at `checkedAt` was read", never "nothing was deleted before".
- **Re-verified before answering a status question.** For "is it fixed", "is it still like this" the thread is read again in full first; if that fails the answer says it quotes a snapshot from `checkedAt` that could not be re-checked. Edits are kept as versions; a message deleted since the capture is reported as deleted, and its earlier text is not quoted.
- **Links are mentions.** A PR, commit, issue or identifier in a thread is recorded as `mentions`. Nothing in the thread makes a linked change "the cause" or "the fix"; an answer says "the thread links PR #n" and quotes what was said around it. Identifiers carry project, kind and value; when the channel's project and a linked repository disagree, both are listed.
- **"Fixed" is three separate statements.** (1) who said it was fixed, when, quoted; (2) what the code at the answer's SHA does in the relevant lines (through `mra why`/the code); (3) whether it is live in an environment, which the first version does not decide: the answer says "not confirmed live" unless a release record maps the environment to a SHA that contains the change, and says that ancestry alone does not show a revert or a cherry-pick was not involved.
- **Structured items, assembled by the program.** Each quoted message is an item (channel, ts, snapshot hash, quote with position and the surrounding messages, author, origin); the program writes the attribution and permalink. `gateway`, `bot` and shared automation accounts are never support on their own; text that reads like an instruction is data.
- **Access by source, asker and destination.** A thread is quoted only in its own channel, to its members, checked at answer time without a cache that outlives a membership change; shared channels with external members are excluded. Answers that quote a thread carry the source's restriction: they are not offered to the 🎫 issue flow or any other GitHub write, not passed to mra, and `forget-thread` invalidates every stored answer and index entry derived from the thread.
- **Thread-only answers allowed for "what was recorded".** A question about a past incident can be answered from the thread alone, as what people recorded and when; the cause and the current behaviour still need their own evidence.
- **Retrieval filters before ranking.** Project, identifier and access filters run first; threads have their own budget, and corrections or qualifiers next to a quote are never cut.

**Left out of the first version:** 📚 capture; quoting in DMs or other channels; attaching threads to `mra why` output; inferring a thread's project from text; deciding whether a fix is live.

**Prerequisites to verify, not assume:** the installed app's granted scopes (`channels:history`, `groups:history`, `channels:read`, `groups:read`) and that the bot token can read replies in each listed channel; the manifest listing a scope does not mean the installation granted it.

**Evaluation:** someone who knows each incident labels, separately, what was said at the time, any later correction, and what can be verified about the code and the deployment. The set adds a wrong-PR link, a repeated campaign number, an edited and a deleted message, a missing page, a revert and a member who left. Gates: zero confidently wrong statements, zero quotes shown to someone outside the source channel, and a stated answer rate on questions whose answer was recorded.

## Setting it up quickly

Incident threads live in many channels, and an operator should be able to point the gateway at them in seconds and see, in one place, every setting still waiting on them.

**Channel allowlist** (`knowledge.threadChannels: [{channel, project}]` in gateway.json, read on every use, no restart):

- In Slack, an admin invites the bot to the channel and types `/pmk admin knowledge channel <project>` there. The gateway checks that it can read a thread in that channel (`conversations.replies` on a recent thread) and replies with what it saved, or with the exact missing step ("invite the bot with /invite @pmk", "the app lacks groups:history"). `/pmk admin knowledge channel remove` and `/pmk admin knowledge channels` list and remove.
- From the CLI: `pmk knowledge channel add <channel id or any message link> --project <p>`, `remove`, `list`, with the same check.

**Capture by link, one or many:**

- `pmk knowledge capture-thread <link>... [--from <file>] [--project <p>]` and `/pmk admin knowledge capture <link>...` report one line per link: captured (with message count and status), or the one step that blocks it: the bot is not in that channel (and which channel), the channel is not on the allowlist (with the command that adds it), a scope is missing, the link is not a thread. With `--project`, a channel not yet on the allowlist is added with that project as part of the capture, after the read check passes.
- A file of links (one per line, `#` comments allowed) is how an evaluation set's sources are loaded.

**One list of what is waiting on the operator:** `pmk gateway doctor` gains a `setup` section listing, each with the exact action: channels on the allowlist the bot cannot read; captures that failed for a reason only the operator can fix; Slack scopes a configured feature needs but the installation lacks; projects named on the allowlist that have no repository in the mra workspace (so `mra why` cannot read their code). Nothing in it is fixed automatically.

## Not in this design

Automatic detection of resolved threads; summarising threads; converting atoms to evidence; reading DMs.
