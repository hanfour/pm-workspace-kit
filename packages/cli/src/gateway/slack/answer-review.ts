import type { ChatMessage } from "@pmk/shared";
import type { LlmProvider } from "../../llm";
import { stripCaseUpdateBlock } from "../../case";
import { stripEscalateBlock } from "../escalate";
import { stripMraAskBlock } from "../mra-ask";
import { answerFromSources } from "../source-answer";
import { groundAnswer, UNVERIFIED_ANSWER, type GroundingContext, type GroundingResult } from "../answer-grounding";

export type TurnGeneration =
  | { kind: "generated"; full: string; scissorsPrefix: string }
  | { kind: "unavailable"; full: string; scissorsPrefix: string; reason: string };

export interface ReviewedAnswer {
  grounding: GroundingResult;
  requiresHuman: boolean;
}

/** Only a final answer leaves this boundary; revisions cannot become tool intent. */
export function visibleAnswer(text: string): string {
  return stripEscalateBlock(stripMraAskBlock(stripCaseUpdateBlock(text)));
}

export async function reviewAnswer(args: {
  generation: TurnGeneration;
  acknowledgement: string | undefined;
  question: string;
  observations: string[];
  priorClaims: string[];
  messages: ChatMessage[];
  context: GroundingContext;
  requiresWorkspaceEvidence: boolean;
  audience: string;
  actor: string;
  sourceFirst: boolean;
  auditLlm: LlmProvider;
  synthesisLlm: LlmProvider;
  onLog: (line: string) => void;
}): Promise<ReviewedAnswer> {
  if (args.acknowledgement !== undefined) return { requiresHuman: false,
    grounding: { text: args.acknowledgement, status: "accepted", calls: 0, reason: "fixed-acknowledgement" } };
  if (args.generation.kind === "unavailable") return { requiresHuman: false,
    grounding: { text: args.generation.full, status: "withheld", calls: 0, reason: args.generation.reason } };
  const started = Date.now();
  let candidate = visibleAnswer(args.generation.full);
  let requiresHuman = false;
  if (args.sourceFirst && args.requiresWorkspaceEvidence) {
    const sourceAnswer = await answerFromSources({ llm: args.synthesisLlm, question: args.question,
      observations: args.observations, audience: args.audience, context: args.context,
      actor: args.actor, priorClaims: args.priorClaims, timeoutMs: 60_000 });
    args.onLog(`source synthesis reason=${sourceAnswer.reason} durationMs=${Date.now() - started}`);
    if (sourceAnswer.text === undefined) return { requiresHuman: false,
      grounding: { text: UNVERIFIED_ANSWER, status: "withheld", calls: 0, reason: "source-synthesis-unavailable" } };
    candidate = visibleAnswer(sourceAnswer.text);
    requiresHuman = sourceAnswer.requiresHuman === true;
  }
  const remaining = 120_000 - (Date.now() - started);
  const grounding: GroundingResult = remaining > 0
    ? await groundAnswer({ llm: args.auditLlm, question: args.question, candidate,
      messages: args.messages, requiresWorkspaceEvidence: args.requiresWorkspaceEvidence,
      audience: args.audience, actor: args.actor, observations: args.observations,
      context: args.context, timeoutMs: Math.min(90_000, remaining) })
    : { text: UNVERIFIED_ANSWER, status: "withheld", calls: 0, reason: "verification-deadline" };
  return { grounding, requiresHuman };
}
