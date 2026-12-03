import type { ChatMessage } from "@pmk/shared";
import type { ConversationMemory } from "../conversation-memory";
import type { FreeChatSession, FreeChatTurnRunnerOptions } from "./free-chat-turn";
import type { TurnGeneration } from "./answer-review";
import { PmkContextTooLongError } from "../../llm/claude-agent";
import { appendGatewayEvent } from "../events";
import { createLastLineThrottle } from "../throttle";
import { codeSearchProgress } from "./progress";
import { modelMessages } from "../source-policy";
import { buildMraFailureMessage, buildMraSuccessMessage, capMessageContent, MRA_RESULT_CAP, truncate } from "../messaging";
import { CODE_SEARCH_UNAVAILABLE, sourceMessage, UNVERIFIED_ANSWER } from "../answer-grounding";
import { chatWithContextRetry } from "./context-retry";

/** Owns source acquisition and synthesis, including raw recording before caps. */
export class SourceAcquisition {
  constructor(private readonly opts: FreeChatTurnRunnerOptions) {}
  private modelMessages(messages: ChatMessage[]): ChatMessage[] {
    return modelMessages(messages, this.opts.sourceFirstSynthesis === true);
  }
  private recordEvent(event: Parameters<typeof appendGatewayEvent>[0]): void {
    (this.opts.onEvent ?? appendGatewayEvent)(event);
  }
  /** Acquisition failures remain unavailable until fresh evidence succeeds. */
  async run(args: {
    channelId: string;
    placeholderTs: string;
    session: FreeChatSession;
    memory: ConversationMemory;
    /** Closure so the synthesise retry picks up the post-halving budget. */
    buildEphemeralPrefix: () => ChatMessage[];
    retrievalAtoms: number;
    request: { repo: string; question: string };
    systemPrompt: string;
    actor: string;
    /** Forwarded to synthesiseAfterMra so the synthesise retry can also shrink the attachment budget. */
    onBeforeRetry?: () => void;
  }): Promise<TurnGeneration> {
    const {
      channelId,
      placeholderTs,
      session,
      memory,
      buildEphemeralPrefix,
      retrievalAtoms,
      request,
      systemPrompt,
      actor,
      onBeforeRetry,
    } = args;
    const { web, config, onLog, mraDoctor, runMraAsk } = this.opts;
    const doctor = mraDoctor({ workspace: config.mraWorkspace });
    if (!doctor.ok || !doctor.workspace) {
      onLog(`mra-ask short-circuited: ${doctor.reason ?? "(no reason)"}`);
      return await this.synthesiseAfterMra({
        session,
        memory,
        buildEphemeralPrefix,
        retrievalAtoms,
        request,
        systemPrompt,
        actor,
        onBeforeRetry,
        result: {
          ok: false,
          stdout: "",
          stderr: "",
          reason:
            doctor.reason ?? "mra workspace unavailable on the host machine",
        },
      });
    }

    const baseProgress = ":mag: 正在查找相關的程式依據…";
    await web.chat
      .update({
        channel: channelId,
        ts: placeholderTs,
        text: baseProgress,
      })
      .catch(() => {});

    // Only fixed protocol status reaches the placeholder so the
    // user sees protocol status while the search runs. 3s coalescing
    // window keeps us well under Slack's chat.update rate limit
    // (Tier 3, ~50 rpm) even when mra is chatty.
    let pendingProgress: Promise<unknown> = Promise.resolve();
    const progressThrottle = createLastLineThrottle({
      windowMs: 3000,
      onFire: (line) => {
        pendingProgress = pendingProgress.then(() => web.chat.update({
            channel: channelId,
            ts: placeholderTs,
            text: `${baseProgress}\n${line}`,
          })).catch(() => {});
      },
    });

    onLog(`mra ask repo=${request.repo} q=${truncate(request.question, 120)}`);
    const mraStartMs = Date.now();
    const result = await runMraAsk(
      {
        repo: request.repo,
        question: request.question,
        cwd: doctor.workspace,
      },
      {
        onRetry: (attempt) => {
          onLog(
            `mra ask attempt ${attempt} failed without stderr; retrying once`,
          );
        },
        onProgress: (line) => {
          const status = codeSearchProgress(line);
          if (status) progressThrottle.push(status);
        },
      },
    ).catch((error: unknown) => {
      memory.record("failure:mra", { kind: "failure", phase: "mra-execution", message: error instanceof Error ? error.message : String(error) });
      const failed = sourceMessage("當次查碼執行失敗，歷史來源不得當作本輪新證據。", "code-acquisition-failed", true, request.repo);
      memory.context("source", failed);
      progressThrottle.cancel();
      throw error;
    });
    memory.toolResult(request.repo, result);
    progressThrottle.cancel();
    // Drain status writes before the final reply so an old status cannot overwrite it.
    await pendingProgress;
    this.recordEvent({
      type: "mra-ask.end",
      actor,
      repo: request.repo,
      ok: result.ok,
      retried: result.attempts > 1,
      durationMs: Date.now() - mraStartMs,
    });
    if (result.ok && result.attempts > 1) {
      onLog(`mra ask succeeded on attempt ${result.attempts}`);
    }
    if (!result.ok) {
      // Diagnostic-friendly: surface stderr / partial stdout so the
      // host operator can see WHY mra exited non-zero. Without this,
      // failures collapse to Node's default "Command failed: <argv>"
      // which is useless when triaging mra integration issues.
      onLog(`mra ask failed: ${result.reason ?? "(no reason)"}`);
      if (result.stderr.trim()) {
        onLog(`mra ask stderr: ${truncate(result.stderr.trim(), 600)}`);
      }
      if (result.stdout.trim()) {
        onLog(
          `mra ask partial stdout: ${truncate(result.stdout.trim(), 200)}`,
        );
      }
    }

    return await this.synthesiseAfterMra({
      session,
      memory,
      buildEphemeralPrefix,
      retrievalAtoms,
      request,
      result,
      sourceWorkspace: doctor.workspace,
      systemPrompt,
      actor,
      onBeforeRetry,
    });
  }

  /**
   * Record a neutral tool-status marker and the `mra-result` user message,
   * then synthesise. An unreviewed preamble is never stored as an answer. The mra
   * result message is later kept in session history so follow-up
   * turns can reference it.
   *
   * T12: wrapped in `chatWithContextRetry` (phase="synthesise") so a
   * post-mra-ask blow-up triggers the same force-prune-and-scissors
   * recovery path as the first-call site. Throws `PmkContextTooLongError`
   * when even the post-prune retry can't fit, letting the caller decide
   * how to surface the failure to Slack (see `run`).
   */
  private async synthesiseAfterMra(args: {
    session: FreeChatSession;
    memory: ConversationMemory;
    /** Closure so each attempt re-evaluates the prefix with the current (possibly halved) budget. */
    buildEphemeralPrefix: () => ChatMessage[];
    retrievalAtoms: number;
    request: { repo: string; question: string };
    result: { ok: boolean; stdout: string; stderr: string; reason?: string };
    sourceWorkspace?: string;
    systemPrompt: string;
    actor: string;
    /** When present, called on context-too-long before the synthesise retry (attachment budget shrink). */
    onBeforeRetry?: () => void;
  }): Promise<TurnGeneration> {
    const {
      session,
      memory,
      buildEphemeralPrefix,
      retrievalAtoms,
      request,
      result,
      systemPrompt,
      actor,
      onBeforeRetry,
    } = args;
    const { llm } = this.opts;
    memory.toolResult(request.repo, result);
    const status: ChatMessage = { role: "assistant", content: "以下為查碼回傳狀態，內容尚待核對。" };
    memory.context("mra", status);
    session.messages.push(status);

    if (result.ok) {
      const cap = capMessageContent(result.stdout, MRA_RESULT_CAP);
      if (cap.capped) {
        this.recordEvent({
          type: "message.capped",
          actor,
          kind: "mra-result",
          originalChars: cap.originalChars,
          cappedChars: cap.content.length,
        });
      }
      const reportMessage = sourceMessage(buildMraSuccessMessage(request.repo, cap.content), "mra-report", !cap.capped, request.repo);
      memory.context("mra", reportMessage, result.stdout);
      session.messages.push(reportMessage);
      const codeProvider = this.opts.codeSourceProvider;
      if (codeProvider) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.min(10000, Math.max(1, this.opts.codeSourceTimeoutMs ?? 10000)));
        try {
          if (!args.sourceWorkspace) throw new Error("source workspace unavailable");
          const sourceWorkspace = args.sourceWorkspace;
          const excerpts = await new Promise<Awaited<ReturnType<NonNullable<FreeChatTurnRunnerOptions["codeSourceProvider"]>>>>((resolve, reject) => {
            const abort = () => reject(new Error("code-source-deadline"));
            controller.signal.addEventListener("abort", abort, { once: true });
            codeProvider({ workspace: sourceWorkspace, repo: request.repo, report: cap.content, signal: controller.signal })
              .then(resolve, reject).finally(() => controller.signal.removeEventListener("abort", abort));
          });
          memory.toolResult(request.repo, { ok: Boolean(excerpts.content.trim() && excerpts.coverage.loaded),
            stdout: excerpts.content, stderr: "", reason: "code-source-result" }, `tool:code:${request.repo}`);
          if (!excerpts.content.trim() || !excerpts.coverage.loaded) throw new Error("no code source");
          const codeMessage = sourceMessage(
            `Coverage ${JSON.stringify(excerpts.coverage)}. Only the declared ranges were read; missing or omitted references remain unverified.\n${excerpts.content}`,
            "source-code-excerpt", true, excerpts.repo ?? request.repo);
          memory.context("source", codeMessage, excerpts.content);
          session.messages.push(codeMessage);
        } catch {
          this.opts.onLog("code source provider unavailable");
          const failedSource = sourceMessage("當次程式來源取得失敗，舊片段不得作為當次新結論的依據。", "code-acquisition-failed", true, request.repo);
          memory.context("source", failedSource);
          session.messages.push(failedSource);
          return { kind: "unavailable", full: UNVERIFIED_ANSWER, scissorsPrefix: "", reason: "source-acquisition-failed" };
        } finally {
          clearTimeout(timer);
        }
      } else if (this.opts.sourceFirstSynthesis) {
        const missingSource = sourceMessage("當次程式來源不可用。", "code-acquisition-failed", true, request.repo);
        memory.context("source", missingSource);
        session.messages.push(missingSource);
        return { kind: "unavailable", full: UNVERIFIED_ANSWER, scissorsPrefix: "", reason: "source-acquisition-failed" };
      }
      if (this.opts.sourceFirstSynthesis) return { kind: "generated", full: "已取得查碼來源，正在核對。", scissorsPrefix: "" };
    } else {
      const detail: ChatMessage = { role: "user", content: buildMraFailureMessage(request.repo, result) };
      const failedSource = sourceMessage("當次查碼失敗，需重新取得來源。", "code-acquisition-failed", true, request.repo);
      memory.context("mra", detail, result.stderr + "\n" + result.stdout);
      memory.context("source", failedSource);
      session.messages.push(detail, failedSource);
      return { kind: "unavailable", full: CODE_SEARCH_UNAVAILABLE, scissorsPrefix: "", reason: "code-search-unavailable" };
    }

    const retryResult = await chatWithContextRetry({
      llm,
      systemPrompt,
      buildMessages: () => this.modelMessages([...buildEphemeralPrefix(), ...session.messages]),
      session,
      actor,
      retrievalAtoms,
      phase: "synthesise",
      onEvent: this.opts.onEvent,
      chatOptions: { onToken: () => {} },
      onBeforeRetry,
    });

    if (!retryResult.ok) {
      if (retryResult.kind === "context") {
        throw new PmkContextTooLongError(retryResult.secondError);
      }
      throw retryResult.error;
    }

    memory.record("draft:synthesise", { kind: "draft", content: retryResult.full });
    return { kind: "generated", full: retryResult.full, scissorsPrefix: retryResult.scissorsPrefix };
  }
}
