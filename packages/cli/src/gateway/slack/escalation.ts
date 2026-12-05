/**
 * Escalation flow coordinator (v0.13 tranche 2).
 *
 * Three concerns the v0.7 baseline carried on `SlackAdapter` itself:
 *
 *  1. **Outbound escalation** — model emits an `escalate` directive,
 *     adapter picks an IT/domain contact pool, @-mentions the
 *     effective members (filtering out the asker themselves), and
 *     persists a pending-escalation marker so the next IT reply in
 *     that thread is treated as the expert answer.
 *  2. **Inbound absorb** — an IT contact replies in the escalated
 *     thread; this code extracts a knowledge atom via the LLM and
 *     saves it to `~/.pmk/knowledge/`, then posts a `:hourglass:`
 *     pending notice anchored for ✅/❌ reaction approval.
 *  3. **Asker follow-up synthesis** — after the absorb lands, post a
 *     one-shot synthesised reply tagging the original asker so they
 *     don't have to re-ask.
 *
 * Behaviour is byte-equivalent to the pre-extraction methods on
 * `SlackAdapter`; the harness's mra-ask + reaction-approval tests
 * exercise the new module transitively.
 */
import type { WebClient } from "@slack/web-api";
import type { GatewayConfig } from "../config";
import {
  pickAudience,
  pickEffectiveEscalationPool,
  pickEscalationPool,
} from "../config";
import {
  claimThreadEscalation,
  finishEscalationClaim,
  returnEscalationClaim,
  expireThreadEscalation,
  listPendingEscalations,
  loadExpiredEscalation,
  loadThreadEscalation,
  markEscalationReminded,
  saveExpiredEscalation,
  saveThreadEscalation,
  type EscalationClaim,
  type ThreadEscalation,
} from "../session-store";
import { appendGatewayEvent } from "../events";
import { extractKnowledgeAtom } from "../extractor";
import {
  atomExists,
  escalationAtomId,
  saveAtom,
  type KnowledgeAtom,
} from "../knowledge";
import { pickGatewayPrompt } from "@pmk/shared";
import type { LlmProvider } from "../../llm";
import { scanAtomFields } from "../atom-sanitizer";
import { parseEscalate, stripEscalateBlock } from "../escalate";
import { stripMraAskBlock } from "../mra-ask";
import { stripCaseUpdateBlock } from "../../case";
import { saveIssueCandidate } from "../issue-candidate";
import {
  markdownToMrkdwn,
  truncateForSlack,
} from "../formatters";

/** Subset of `KnowledgeAtom` the asker-synthesis follow-up reads. */
type KnowledgeAtomLike = Pick<KnowledgeAtom, "question" | "answer" | "summary">;

/** Re-export for slack/index.ts → drop the `parseEscalate` import dance. */
export { parseEscalate };

export interface EscalationCoordinatorOptions {
  web: WebClient;
  config: GatewayConfig;
  onLog: (msg: string) => void;
  llm: LlmProvider;
}

const DAY_MS = 86_400_000;
/** When the tagged people get their one reminder. */
const ESCALATION_REMIND_MS = 3 * DAY_MS;
/** When an unanswered escalation closes. */
const ESCALATION_EXPIRE_MS = 14 * DAY_MS;

/** Whether the answer to this escalation is already saved as knowledge. */
export function isEscalationAbsorbed(esc: ThreadEscalation): boolean {
  return atomExists(escalationAtomId(esc), esc.scope ?? "general");
}

export class EscalationCoordinator {
  constructor(private readonly opts: EscalationCoordinatorOptions) {}

  /**
   * Emit the outbound escalation: pick the effective pool, post the
   * @-mention (or a config-hint when the pool is empty / would tag
   * the asker), persist the pending marker, append the
   * `escalate.triggered` audit event.
   *
   * Returns nothing — the caller posts no Slack reply of its own.
   */
  async escalate(args: {
    channelId: string;
    threadTs: string;
    askerUserId: string;
    diagnosis: string;
    request: { repo?: string; question: string; reason?: string };
  }): Promise<void> {
    const { channelId, threadTs, askerUserId, diagnosis, request } = args;
    const { web, config, onLog } = this.opts;
    const pool = pickEscalationPool(config, request.repo);
    // v0.8.2 (#30): filter out the asker themselves — @-mentioning
    // the person who just asked is useless and creates the weird
    // "<@U_asker> 想麻煩你補充..." artefact when the pool only
    // happens to contain them.
    const effectivePool = pickEffectiveEscalationPool(
      config,
      request.repo,
      askerUserId,
    );

    if (effectivePool.length === 0) {
      // Two distinct config gaps land here:
      //   - pool is genuinely empty (host hasn't run `pmk gateway escalation add`)
      //   - pool resolves to [askerUserId] only (would tag self)
      onLog(
        `escalate requested (repo=${request.repo ?? "—"}) but no usable contacts ` +
          `(pool=[${pool.join(",")}], asker=${askerUserId}); ` +
          `posting config-hint instead of @-mention`,
      );
      const scopeLabel = request.repo ? `\`${request.repo}\`` : "default";
      await web.chat
        .postMessage({
          channel: channelId,
          thread_ts: threadTs,
          text:
            `:warning: pmk 想 escalate 這題，但目前 ${scopeLabel} 池沒有設定其他 IT/domain 聯絡人。\n` +
            `host 端設定方式：\n` +
            (request.repo
              ? `\`pmk gateway escalation add ${request.repo} <userId>\`（針對此 repo）\n`
              : "") +
            `\`pmk gateway escalation add default <userId>\`（fallback 池）\n` +
            `bot 仍會用既有 PKB 給出 best-effort 答案；之後設定好 pool 再問同樣問題就會自動 @ 對的人。`,
        })
        .catch((err) => {
          onLog(
            `failed to post escalation config-hint: ${(err as Error).message}`,
          );
        });
      // Deliberately do NOT save the pending marker — there's nobody
      // to wait for, so an absorb hook would never fire.
      return;
    }

    const mentions = effectivePool.map((id) => `<@${id}>`).join(" ");
    const reasonLine = request.reason ? `\n_原因_：${request.reason}` : "";
    const mentionText = `${mentions} 想麻煩你補充，pmk 沒有足夠 context 回答這題：\n> ${request.question}${reasonLine}\n\n回覆時請記得 \`@pmk\` 一下（例：\`@pmk 答案是…\`），這樣 pmk 才接得到你的回覆並吸收成 knowledge atom，之後同樣問題就能直接答出來。`;
    let anchorTs: string | undefined;
    try {
      const post = await web.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: mentionText,
      });
      anchorTs = (post as { ts?: string }).ts;
    } catch (err) {
      onLog(`failed to post escalation mention: ${(err as Error).message}`);
    }
    saveThreadEscalation({
      channelId,
      threadTs,
      question: request.question,
      scope: request.repo,
      reason: request.reason,
      pendingSince: Date.now(),
      mentionedUserIds: effectivePool,
      askerUserId,
    });
    appendGatewayEvent({
      type: "escalate.triggered",
      channelId,
      threadTs,
      scope: request.repo,
    });

    // Confirmed-problem → issue: write a durable snapshot ONLY when the
    // escalation carries a repo (repo-less default-pool escalations get no
    // 🎫 path, since repo override is out of scope). Fail-soft throughout.
    if (request.repo && anchorTs) {
      try {
        let permalink: string | undefined;
        try {
          const pl = await web.chat.getPermalink({ channel: channelId, message_ts: anchorTs });
          permalink = (pl as { permalink?: string }).permalink;
        } catch (err) {
          onLog(`issue-candidate: getPermalink failed: ${(err as Error).message}`);
        }
        saveIssueCandidate({
          channelId,
          threadTs,
          anchorTs,
          scope: request.repo,
          askerUserId,
          mentionedUserIds: effectivePool,
          question: request.question,
          diagnosis,
          permalink,
        });
        await web.chat.update({
          channel: channelId,
          ts: anchorTs,
          text: mentionText + "\n\n_確認是問題的話，在這則訊息上 react 🎫 我就開 issue_",
        });
      } catch (err) {
        onLog(`issue-candidate write failed (escalation unaffected): ${(err as Error).message}`);
      }
    }
  }

  /**
   * Try to absorb a reply in a pending-escalation thread into the
   * knowledge store. Called from both DM and channel paths.
   *
   * Returns true if the reply was handled here: an absorb attempt (success
   * or failure both count), or the one-time notice for a reply to a closed
   * escalation. The caller then skips the normal conversation.
   */
  async maybeAbsorbReply(args: {
    channelId: string;
    threadTs: string;
    contributorUserId: string;
    answerText: string;
  }): Promise<boolean> {
    const { channelId, threadTs, contributorUserId, answerText } = args;
    const { web, onLog, llm } = this.opts;
    // Peek first (read-only) so a non-tagged teammate's reply doesn't
    // consume the marker — we only claim once we know this contributor
    // was actually tagged.
    const peek = loadThreadEscalation(channelId, threadTs);
    if (!peek) return this.acknowledgeLateReply(channelId, threadTs, contributorUserId);
    if (!peek.mentionedUserIds.includes(contributorUserId)) {
      // Random teammate replied; don't absorb. We only trust the
      // people pmk explicitly tagged.
      return false;
    }
    // Atomically claim the marker. Two tagged IT replies to the same
    // thread run in parallel (distinct inflight-queue keys); the rename
    // inside claimThreadEscalation lets only ONE win, so the duplicate
    // extraction the old load-then-clear allowed can't happen. A loser
    // (or a Slack envelope retry of this same reply) returns true so the
    // caller still treats it as absorbed and doesn't run a normal turn.
    const claim = claimThreadEscalation(channelId, threadTs);
    if (!claim) return true;
    const esc = claim.marker;
    onLog(
      `escalation reply received from ${contributorUserId} in ${channelId}/${threadTs}; extracting`,
    );
    let atom: Awaited<ReturnType<typeof extractKnowledgeAtom>>;
    try {
      atom = await extractKnowledgeAtom(llm, {
        question: esc.question,
        reason: esc.reason,
        expertAnswer: answerText,
        scope: esc.scope ?? "general",
        threadKey: `${channelId}:${threadTs}`,
        contributorUserId,
      });
    } catch (err) {
      onLog(`extractor failed: ${(err as Error).message}`);
      await this.returnClaimForRetry(claim);
      return true;
    }
    if (!atom) {
      onLog("extractor returned no atom (parse failure?); skipping save");
      await this.returnClaimForRetry(claim);
      return true;
    }
    let atomSaved = false;
    try {
      // Heuristic injection scan — same defence applied to audio atoms.
      // Immutably flag the atom when suspicious phrases are detected; the
      // human approval gate is the backstop, but this surfaces the risk.
      // Scan the question/title too, not just the body — both are injected.
      const scan = scanAtomFields({ question: atom.question, answer: atom.answer });
      // One id per escalation: a second save of its answer replaces the atom,
      // and a restart can see the answer was saved (isEscalationAbsorbed).
      const keyed = { ...atom, id: escalationAtomId(esc) };
      const atomToSave = scan.flagged ? { ...keyed, flagged: true } : keyed;
      if (scan.flagged) onLog(`escalation atom flagged for injection: ${scan.reasons.join("; ")}`);
      // First save: atom in pending without approval anchor.
      const file = saveAtom(atomToSave);
      atomSaved = true;
      finishEscalationClaim(claim);
      onLog(`absorbed knowledge atom (pending) → ${file}`);
      appendGatewayEvent({
        type: "escalate.absorbed",
        channelId,
        threadTs,
        atomId: atomToSave.id,
      });
      const idShort = atomToSave.id.split("-").slice(0, 2).join("-");
      const post = await web.chat
        .postMessage({
          channel: channelId,
          thread_ts: threadTs,
          text:
            `:hourglass_flowing_sand: pmk 已收下這份補充（標籤：${atomToSave.tags.join(", ") || "—"}），暫存為 *pending*，` +
            `24 小時後自動生效，期間不會被其他查詢抓到。\n` +
            `直接 ✅ 或 ❌ react 這條訊息可立即 approve / reject；` +
            `或 host 端：\`pmk gateway atoms approve ${idShort}\` / \`pmk gateway atoms reject ${idShort}\``,
        })
        .catch((err) => {
          onLog(
            `failed to post pending notice: ${(err as Error).message}`,
          );
          return undefined;
        });
      // v0.8.5 (#21): if the bot's confirmation message landed, anchor
      // the atom to its `ts` so reaction-approval can find it. Re-save
      // spreads atomToSave (not atom) so flagged is preserved.
      if (post?.ts) {
        const updated: typeof atomToSave = {
          ...atomToSave,
          approval: { channelId, messageTs: String(post.ts) },
        };
        saveAtom(updated);
      }
    } catch (err) {
      onLog(`failed to save atom: ${(err as Error).message}`);
      // Once the atom is on disk a retry would write a second one.
      if (!atomSaved) await this.returnClaimForRetry(claim);
      return true;
    }
    // Synthesised follow-up: tag the original asker with the answer
    // so they don't have to re-ask. Best-effort — failures here are
    // logged but don't fail the absorb.
    await this.postSynthesisedAnswerForAsker({
      channelId,
      threadTs,
      askerUserId: esc.askerUserId,
      atom,
    }).catch((err) =>
      onLog(`post-absorb synthesis failed: ${(err as Error).message}`),
    );
    return true;
  }

  /**
   * Give a waiting escalation its ending. On day 3 the tagged people get one
   * reminder; on day 14 the escalation closes and the asker is told, so nobody
   * waits forever. Before this, every escalation ever raised (9 by 2026-12)
   * waited indefinitely and none was answered.
   *
   * An escalation found long past its deadline (the backlog at rollout, or a
   * gateway that was down for days) closes without a notice: a message months
   * after the question confuses more than it helps.
   */
  async sweepStale(now: number = Date.now()): Promise<void> {
    const { web, onLog } = this.opts;
    for (const esc of listPendingEscalations()) {
      const ageMs = now - esc.pendingSince;
      const ageDays = Math.floor(ageMs / DAY_MS);
      if (ageMs >= ESCALATION_EXPIRE_MS) {
        const closed = expireThreadEscalation(esc.channelId, esc.threadTs);
        if (!closed) continue; // answered or closed in the meantime
        const silent = ageMs >= ESCALATION_EXPIRE_MS + DAY_MS;
        appendGatewayEvent({ type: "escalate.expired", channelId: esc.channelId, threadTs: esc.threadTs, scope: esc.scope, ageDays, silent });
        if (silent) continue;
        const asker = esc.askerUserId ? `<@${esc.askerUserId}> ` : "";
        await web.chat
          .postMessage({
            channel: esc.channelId,
            thread_ts: esc.threadTs,
            text: `${asker}這個問題 14 天內沒有得到回覆，已結案。如果還需要答案，請直接聯絡負責的同事。`,
          })
          .catch((err) => onLog(`escalation expiry notice failed: ${(err as Error).message}`));
        continue;
      }
      if (ageMs >= ESCALATION_REMIND_MS && esc.remindedAt === undefined && esc.mentionedUserIds.length > 0) {
        // Record first: a reminder must never be posted twice, even if the post fails.
        if (!markEscalationReminded(esc.channelId, esc.threadTs, now)) continue;
        appendGatewayEvent({ type: "escalate.reminded", channelId: esc.channelId, threadTs: esc.threadTs, ageDays });
        const tagged = esc.mentionedUserIds.map((u) => `<@${u}>`).join(" ");
        await web.chat
          .postMessage({
            channel: esc.channelId,
            thread_ts: esc.threadTs,
            text: `${tagged} 提醒：這個問題已等待 ${ageDays} 天，方便時請直接回覆這個 thread，回覆會收進知識庫。第 14 天仍沒有回覆就會結案。`,
          })
          .catch((err) => onLog(`escalation reminder failed: ${(err as Error).message}`));
      }
    }
  }

  /**
   * A tagged person answering after the escalation closed. Not absorbed: the
   * question may have moved on, and an answer that auto-approves into the
   * knowledge base two weeks late is how a wrong fact gets in. Acknowledged
   * once, so the person knows the reply was seen and where it went.
   *
   * Returns true only for the reply that got the notice: true makes the caller
   * skip the normal conversation, so anything this person writes in the thread
   * afterwards must come back false or it would never be answered again.
   */
  private async acknowledgeLateReply(channelId: string, threadTs: string, contributorUserId: string): Promise<boolean> {
    const closed = loadExpiredEscalation(channelId, threadTs);
    if (!closed || !closed.mentionedUserIds.includes(contributorUserId)) return false;
    if (closed.lateReplyAckedAt !== undefined) return false;
    saveExpiredEscalation({ ...closed, lateReplyAckedAt: Date.now() });
    await this.opts.web.chat
      .postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: "謝謝回覆。這個問題已結案，這次的回覆不會收進知識庫；如果內容仍然正確且重要，可以請提問者重新發問。",
      })
      .catch((err) => this.opts.onLog(`late-reply notice failed: ${(err as Error).message}`));
    return true;
  }

  /**
   * The claim took the marker out of pending before any work was done. When
   * that work fails with nothing saved, put the marker back and say so in the
   * thread: otherwise the contributor's reply vanishes with no answer and no
   * way to try again.
   */
  private async returnClaimForRetry(claim: EscalationClaim): Promise<void> {
    const { web, onLog } = this.opts;
    const esc = claim.marker;
    if (!returnEscalationClaim(claim)) {
      onLog(`could not make escalation ${esc.channelId}/${esc.threadTs} pending again`);
      return;
    }
    await web.chat
      .postMessage({
        channel: esc.channelId,
        thread_ts: esc.threadTs,
        text: ":warning: 這則回覆沒能存成知識，pmk 尚未收下。請在這個 thread 再回覆一次。",
      })
      .catch((err) => onLog(`failed to post absorb-retry notice: ${(err as Error).message}`));
  }

  /**
   * After a fresh atom lands, ping the original asker (if known) with
   * a one-shot synthesised answer in audience-appropriate tone, so
   * they don't need to ask the same question a second time.
   */
  private async postSynthesisedAnswerForAsker(args: {
    channelId: string;
    threadTs: string;
    askerUserId?: string;
    atom: KnowledgeAtomLike;
  }): Promise<void> {
    const { channelId, threadTs, askerUserId, atom } = args;
    if (!askerUserId) return;
    const { web, config, onLog, llm } = this.opts;
    const audience = pickAudience(config, askerUserId, channelId);
    const systemPrompt = pickGatewayPrompt(
      audience,
      config.audience.domainExamples,
    );
    const synthMessage =
      `IT 同事剛在這條 thread 補上了答案，請依以下事實 synthesise 一段回覆給原本提問的同事 <@${askerUserId}>。語氣依你的 audience prompt。\n\n` +
      `原始問題：${atom.question}\n\n` +
      `IT 答案（verbatim）：\n${atom.answer}\n\n` +
      `Summary：${atom.summary ?? "(none)"}\n\n` +
      `不要再 emit 任何 mra-ask 或 escalate block；這只是把答案傳給原問者。`;
    let reply: string;
    try {
      reply = await llm.chat(
        systemPrompt,
        [{ role: "user", content: synthMessage }],
        { onToken: () => {} },
      );
    } catch (err) {
      onLog(`synth llm call failed: ${(err as Error).message}`);
      return;
    }
    const visible = stripEscalateBlock(
      stripMraAskBlock(stripCaseUpdateBlock(reply)),
    );
    await web.chat
      .postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: `<@${askerUserId}> ${truncateForSlack(markdownToMrkdwn(visible))}`,
      })
      .catch((err) =>
        onLog(
          `failed to post synthesised follow-up: ${(err as Error).message}`,
        ),
      );
  }
}
