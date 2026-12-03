# PM Workspace Kit

> Write traceable PM / SA documents, investigate projects through the `pmk` CLI and Slack gateway, and chat or edit Markdown in the desktop app.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE) [![Docs](https://img.shields.io/badge/docs-live-blue)](https://hanfour.github.io/pm-workspace-kit/) [![Node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen)](#prerequisites)

## Current capabilities (v0.46.2)

- **Slack conversation continuity:** each free-chat thread has a persistent journal and a bounded task card for its original goal, corrections, constraints and unknowns. Replies and code investigations share that context.
- **Answer verification:** generated answers are checked against available evidence. Missing or failed required code acquisition produces an unavailable response; earlier summaries do not establish a new verified conclusion.
- **Human handoff:** escalation carries attributed user goals and corrections into the pending question and subsequent knowledge extraction.
- **PRD saving:** the CLI uses the shared PRD save service, stamps document IDs, and preserves earlier documents when titles collide.
- **Offline verification:** archived continuity responses can be replayed against an explicitly selected compiled runtime, with strict comparison and no live-model fallback.

See the dated [review fixes](./docs/reviews/2026-11-03-pmk-review-fixes.md) and [gateway deployment record](./docs/reviews/2026-11-03-pmk-review-fixes-deployment.md) for scope and validation. Host deployment records identify the installed Git SHA; the package version alone does not identify a running build.

## Why this exists

Most PM tooling either lives in a wiki (search is fine, structure is fiction) or in a ticketing system (tasks are fine, rationale is absent). Neither survives a platform migration.

This kit is what we used to plan a monolith → TypeScript migration of an 11-module ERP system without writing a single line of production code, and still handing engineering a runnable plan. The core is **domain-independent**: front-matter schema, validation scripts, ADR format, Strangler Fig protocol, handoff templates, north-star skeleton. On top of that core, the kit ships a CLI (`pmk`) that turns each PM verb into a repeatable conversation, a Slack gateway so stakeholders can drive `pmk` from the messengers they already use, and a desktop GUI for the same surface.

## What's in here

The repo has three interfaces backed by shared templates and traceability tools. CLI and Slack expose the PM workflows; the desktop provides local chat and document editing. Desktop chat does not yet execute CLI workflows automatically.

| Interface | What it does |
|---|---|
| **Local doc/code workflow** (`pmk` CLI + templates + traceability core) | PM verbs as named conversations (`propose`, `ingest`, `apply`, `ask`, `case`, …) on top of a markdown front-matter schema, Mermaid dependency graph, Strangler Fig migration playbook, MADR ADR template, and a 5-doc handoff kit. Source: [`packages/cli/`](./packages/cli/), [`packages/core/`](./packages/core/), [`apps/docs/docs/`](./apps/docs/docs/). |
| **Slack gateway** | The host runs the bridge; team members DM or `@`-mention the bot. Closed knowledge loop: retrieval → auto `mra-ask` → human escalation → absorb → approval → future hit. Source: [`packages/cli/src/gateway/`](./packages/cli/src/gateway/). |
| **Desktop app** _(secondary)_ | Electron chat with five animated OneAD characters, separate Bot histories, search, validated conversation backups, and a Markdown document workspace. Chat uses the model provider directly; PRD generation, RAG and traceability remain separate CLI/core workflows. Source: [`apps/desktop/`](./apps/desktop/). |

Docs ship as a Docusaurus site (EN + zh-TW): [hanfour.github.io/pm-workspace-kit](https://hanfour.github.io/pm-workspace-kit/). A worked AcmeAds example lives in [`examples/acme-ads/`](./examples/acme-ads/).

### Base value vs. mra-enhanced value

PMK does two distinct things depending on whether [`multi-repo-agent`](https://github.com/hanfour/multi-repo-agent) (mra) is installed.

- **Base value** (no mra): traceable PM docs, PRD authoring with `pmk propose`, RAG over your `docs/`, Slack gateway answering from your markdown + PKB.
- **mra-enhanced value** (with mra): the above, plus answers grounded in real module / endpoint names from your repos, and the gateway can auto-`mra-ask` before tagging a human contact.

Without mra, the gateway can answer questions covered by its loaded documentation and approved knowledge. If a question requires code evidence that cannot be acquired or validated, it reports the gap rather than treating stale PKB as a successful code lookup.

## Quick start

### Prerequisites

- Node.js ≥ 20; use Node.js 22 for the offline continuity replay tool
- Git

### Clone + install

```bash
git clone https://github.com/hanfour/pm-workspace-kit.git my-workspace
cd my-workspace
npm ci
```

### A. Docs + traceability (the original kit)

```bash
# Validate front-matter on your docs
npm run traceability:check

# Regenerate the dependency graph (Mermaid + reverse-lookup + orphans)
npm run traceability:matrix

# Serve the docs site locally
#   npm start                       → single-locale dev mode (hot reload)
#   npm start -- --locale zh-TW     → dev mode on the Chinese locale
#   npm run build && npm run serve  → production build with both locales
#                                     and working language switcher
npm start
```

### B. CLI (`pmk`)

```bash
npm run cli:build                  # builds shared → rag → llm → cli
npx pmk --help                     # or: npm run pmk -- --help

# Configure a model provider using the Getting Started guide before LLM calls.
# Doc-authoring + investigation verbs
npx pmk propose "weekly digest"              # PRD interview → apps/docs/docs/prds/*.md
npx pmk propose --from requirements.md       # draft once from a file
npx pmk propose --interview "weekly digest" # force an interview, even with piped input
npx pmk index                               # build the local docs index before asking
npx pmk ask "how does our auth flow work?"   # RAG over your indexed docs
npx pmk case open prod-checkout-503          # long-lived bug investigation file

# Slack gateway (v0.7+) — host-run bridge so PMs/stakeholders DM pmk in Slack
npx pmk gateway init                          # one-time: paste Slack tokens + mra workspace path
npx pmk gateway doctor                        # (v0.16) read-only pre-flight: tokens, key, mra, PKB, ACL, manifest
npx pmk gateway demo seed                     # (v0.16) write one smoke-test atom; `demo unseed` to remove
npx pmk gateway start --dry-run               # (v0.16) exercise the full path with zero Slack writes
npx pmk gateway start                         # run the bridge (foreground)
npx pmk gateway status                        # configured? running? mra workspace ok?
npx pmk gateway admin add <userId>            # (v0.9) bootstrap first Slack admin — required for /pmk admin
npx pmk gateway audience set <userId> pm      # (v0.8) tech / pm / biz / exec tone per user
npx pmk gateway audience set-channel <channelId> exec  # (v0.11, #23) per-channel default; per-user override still wins
npx pmk gateway audience example add biz SKU 商品編號           # (v0.15) workspace-specific BIZ/PM cheat-sheet additions
npx pmk gateway audience example list                           # show registered domain examples
npx pmk gateway escalation add <repo> <userId>  # IT/domain contact pool for `escalate`
npx pmk gateway atoms list --pending          # absorbed knowledge atoms awaiting promotion
npx pmk gateway atoms approve <id-prefix>     # promote a pending atom to retrieval-visible
# After bootstrap: in Slack DM with the bot, run `/pmk admin help` for the in-Slack surface (v0.9).
```

PRDs are saved under the configured `docsRoot`, in its `prds/` directory. This repository defaults to `apps/docs/docs/prds/`. In an interview, `/save` requests a draft from the conversation so far; incomplete drafts remain unsaved so you can continue or retry. Saved filenames include the date, title slug and host-assigned document ID, for example `2026-11-03-weekly-digest-prd-2026-0001.md`. A later save with the same title creates a separate document.

**Slack in-DM / @-mention review commands** (requires `review.enabled: true` in `gateway.json`; default provider is Codex):

- `:cr: <PR url>` — asks MRA protocol v1 for a SHA-bound analysis artifact, then PMK posts the inline GitHub review. New installs default to `codex` + `standard`; pre-provider configs retain Claude/debate until an admin migrates them. `:cr:` never submits GitHub APPROVE by itself. When automatic approval is enabled and the artifact is complete and blocker-free, it creates a one-time thread offer.
- `:a: <PR url>` — PMK-admin only. Runs the same analysis first and asks for an explicit thread `approve` confirmation; the trigger itself never approves.
- React with `:cr:` on a user's PR-link message to trigger a review without re-typing the URL.
- A PMK admin may react with `:a:` on a user's PR-link message to start review plus approval intent.
- Slack admins can switch the backend live with `/pmk admin review provider codex|claude|fallback|dual`. Automatic approval has a separate default-off kill switch: `/pmk admin review approval enable|disable`.
- Provider switching applies to review. Only Codex protocol-v1 artifacts are sanitized approval evidence; Claude/fallback/dual runs stay review-only and never create an approve offer.
- GitHub APPROVE requires the enabled approval policy, an explicit PMK admin confirmation and a current commit-bound offer. Publication checks GitHub identity, head/base freshness, branch protection and live policy under the cross-process authorization lock. `:cr:` and `:a:` analysis never approve on their own.

The CLI delegates code-intelligence work to [**multi-repo-agent (mra)**](https://github.com/hanfour/multi-repo-agent) when present. The gateway specifically uses three integrated mechanisms:

- **PKB seed** — first DM/channel turn loads the `mra:--all` summary set so the model grounds answers in real module names from turn one.
- **Auto-mra-ask** — when PKB isn't enough, the model emits a fenced `mra-ask` block; pmk runs `mra ask <repo>` and feeds the result back for synthesis.
- **Escalate → absorb → retrieval** — when neither PKB nor mra-ask suffices, the model emits an `escalate` block; pmk @-mentions a registered IT contact in the thread, absorbs their reply as a `KnowledgeAtom`, and retrieves it (after a 24h pending TTL or explicit `pmk gateway atoms approve`) for future similar questions.

mra is optional for documentation and knowledge retrieval. A failed code investigation remains unavailable until usable new evidence is obtained.

### Gateway conversation continuity

Keep follow-ups in the same Slack thread. DM history is isolated by user and thread; channel history is isolated by channel and thread, with each contributor attributed. Channel replies still need to `@`-mention the bot. A new thread starts separate context.

Free-chat inputs, tool results, drafts and final answers are recorded in a host-side `messages.jsonl`. An answer being produced and Slack confirming its delivery are separate states. `session.json` and `task-card.json` are rebuildable views; context pruning does not delete the canonical journal. Warm operations update an incremental projection, while changed files trigger a validated cold rebuild.

Model context and task cards are bounded. They preserve selected quotes and mark omissions; they do not perform arbitrary semantic merging or prove that a business task is complete. After restart, persisted history can be loaded again, but the in-memory queue is not a durable job queue. Automatic cross-thread resume and recovery of history already discarded by older versions are not implemented. Full output journaling currently covers free-chat, not every case, audio or absorption path.

Answer auditing is distinct from the opt-in `answerGrounding.sourceFirst` path for generation from code excerpts. The default PKB / MRA-report path remains available when that option is off. PR-review provider settings control the review workflow, not this answer-generation option. The Anthropic API audit schema uses supported constraints, and available usage is recorded even when a structured result is rejected.

For host backups, preserve the whole conversation directory, including `messages.jsonl.established` and legacy backups. The marker prevents a missing established journal from silently becoming an empty conversation. Code rollback does not restore conversation data or retain every newer safety policy; preserve data and reconcile changes before moving forward again.

### C. Desktop app

```bash
npm run desktop:dev                # Electron + Vite dev mode
npm run desktop:build              # production main/preload/renderer bundles
```

`desktop:build` produces the main/preload/renderer bundles, not an installer. Start the production bundles with `npm run start --workspace=@pmk/desktop`. Installer targets are available in `apps/desktop/electron-builder.yml`; installer distribution, signing and notarization have not been validated in this work.

Create or edit a Bot by choosing its name, OneAD character and instructions. Facial expressions follow the chat state automatically; only Cora uses a hand gesture. Turn animation off in Settings, or use the operating system's reduced-motion preference. The mouth movement is simulated and is not synchronized with audio.

Conversations and preferences stay in this desktop's local storage. Settings provides conversation backup export/import; model credentials and workspace files are not included. The document workspace can open and save local files, including a Save shortcut; failed writes preserve the edited content and show an error. This desktop does not provide a LAN/VPN web service or synchronize data between devices.

Desktop chat and document editing remain separate from automatic CLI workflow execution. The CLI PRD save service and bridge contract are described in the [GSP PRD integration guide](./docs/integrations/gsp-prd.md); GSP Bot UI wiring is a separate integration. See the [desktop closeout record](./docs/reviews/2026-10-22-pmk-closeout.md) for its capability boundaries.

## Adopting the kit for your project

The fastest way to feel the value follows a time-ordered path. The early steps don't need mra; mra-enhanced value comes online in Week 2.

- **Day 1** — `pmk propose` writes a PRD into the configured `docsRoot/prds/`. Same-day output, no infra needed.
- **Day 2–3** — Author a second PRD. `traceability.js` now has links to validate; the dependency graph and orphan report start earning their keep. Drop [`.github/workflows/traceability-check.yml`](./.github/workflows/traceability-check.yml) into CI to keep them honest.
- **Week 1** — Stand up the Slack gateway against one channel. `pmk gateway init` walks tokens; `pmk gateway doctor` and `gateway start --dry-run` make the first install verifiable before live traffic (see the [onboarding guide](https://hanfour.github.io/pm-workspace-kit/docs/gateway/onboarding)).
- **Week 2** — Run the full knowledge loop end-to-end: ask → `mra-ask` → escalation → absorb → reuse. The second person to ask a previously-escalated question gets the cached answer.

You don't have to take the whole monorepo. If you want to cherry-pick:

- **Just templates + traceability** — copy [`apps/docs/docs/handoff/`](./apps/docs/docs/handoff/), [`apps/docs/docs/templates/`](./apps/docs/docs/templates/), [`apps/docs/docs/adr/`](./apps/docs/docs/adr/), and [`packages/core/`](./packages/core/) into your repo.
- **+ the CLI** — install `@pmk/cli` from the workspace, run `pmk propose` / `pmk ask` / `pmk case` against your existing docs.
- **+ the gateway** — `pmk gateway init` to wire a Slack app for your team.

Read [Getting Started](https://hanfour.github.io/pm-workspace-kit/docs/getting-started) to set up front-matter on your first PRD; the [Confluence sync guide](https://hanfour.github.io/pm-workspace-kit/docs/guides/confluence-sync) covers the Confluence loop.

## Build and verify

Build the library dependencies before workspace tests:

```bash
npm run cli:build
npm test --workspace=@pmk/shared
npm test --workspace=@pmk/llm
npm test --workspace=@pmk/rag
npm test --workspace=@pmk/cli
npm test --workspace=@pmk/core
npm run desktop:build
npm run typecheck --workspace=@pmk/desktop
npm test --workspace=@pmk/desktop
bash scripts/test-pkb-refresh.sh
```

The [CI workflow](./.github/workflows/test.yml) also builds the docs and runs the production Electron smoke test. The dated review-fix record reports 1,604 passing software tests. Unit tests, scripted Slack scenarios, deployment health and model-quality evaluations are separate evidence; a passing fixture is not a live Slack or model-quality score.

For a historical continuity recording, use Node 22 and an already-built runtime:

```bash
node scripts/replay-continuity.mjs RECORDING_ROOT RUNTIME_ROOT NEW_OUTPUT_ROOT
node --test scripts/lib/continuity-recording.test.mjs
```

The output directory must be new. Strict replay requires the runtime that produced the recording: changed prompts, message roles/content, schemas or answers fail comparison. It uses archived responses and performs no new inference. See [offline continuity replay](./scripts/replay-continuity.md) for required files, isolation and output details.

## Deploy the gateway from a reviewed Git ref

```bash
npx pmk gateway deploy <ref> --repo <repository-path> --no-activate
npx pmk gateway activate <release-name>
npx pmk gateway status
# To return to the previous release:
npx pmk gateway rollback
```

Deployment exports the selected Git commit, not uncommitted working-tree changes. Build and inspect the candidate before activation. On a managed macOS host, the LaunchAgent must point to `releases/current` for activation to restart the service; otherwise activation only updates links. The activator checks for a different ready PID and attempts to restore the prior code release if startup fails.

Restart behavior and conversation-data recovery need separate attention. Review in-flight work and back up the host data before activation. The November deployment used a reviewed SIGTERM-and-wait wrapper; that host procedure is not a promise that the default `gateway activate` command drains every pending turn. Keep private operator backups outside the repository and release tree. The [deployment record](./docs/reviews/2026-11-03-pmk-review-fixes-deployment.md) documents that rollout and its rollback boundaries.

## Release history

The current workspace package version is **v0.46.2**. The [changelog](./apps/docs/docs/changelog.md) records the release history, including earlier gateway, knowledge-loop, attachment, review and audio work. Recent continuity and evidence-policy changes are detailed in the [review-fix record](./docs/reviews/2026-11-03-pmk-review-fixes.md). Local host deployment SHAs and validation records are not GitHub release tags or universal end-to-end pass rates.

## Design principles

1. **Git is the single source of truth.** Everything worth arguing about lives in markdown with front-matter.
2. **Content and framework are separable.** You bring your domain; the kit provides the structure.
3. **Traceability checks run in CI.** Broken document relationships fail validation.
4. **Human decisions deserve their own file type.** ADRs for technical choices, ADRs for product decisions, both first-class.
5. **Migrations have explicit stages.** The Strangler Fig template gives you four named stages and quantitative exit criteria.
6. **Verbs over commands.** `pmk` exposes PM workflows as named verbs (`propose`, `case`, `gateway`); each one is a structured conversation, not a flag soup.
7. **Code intelligence is delegated.** The CLI doesn't grep; it leans on `mra` for repo-scale code understanding so prompts stay grounded in real module names.
8. **Knowledge needs a half-life.** Absorbed atoms enter a 24h pending state; the host can approve early or let the timer run. Mistakes get a window to be caught before they propagate via retrieval.

## GitHub Pages

The docs site auto-deploys from `main` whenever `apps/docs/**` or root lockfiles change — see [`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml). Live at:

- **Production**: https://hanfour.github.io/pm-workspace-kit/
- **繁體中文**: https://hanfour.github.io/pm-workspace-kit/zh-TW/

To preview a build locally before pushing: `npm run build && npm run serve`.

## Languages

The docs site is available in **English** (primary) and **繁體中文**. The framework itself is language-agnostic — use whatever your team works in for your actual content.

## License

[MIT](./LICENSE). Use it, fork it, strip it, relicense your internal content however you like. Attribution appreciated but not required.

## Origin

Extracted from a real internal PM workspace used for an ERP migration project. The content was domain-specific; the kit here is the 70% that wasn't. The CLI and gateway were added later, dogfooded against the same ERP migration that birthed the templates.
