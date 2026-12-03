import { PROMPT_DRAFT_PRD, PROMPT_PROPOSE } from "@pmk/shared";
import { PrdError, type PrdPhase } from "./types";

export { savePrd } from "./storage";
export { parsePrdResponse } from "./format";
export { PRD_PROTOCOL_VERSION, MAX_PRD_BYTES, PrdError } from "./types";
export type { PrdDocument, PrdWorkspace, SavePrdInput, PrdPhase } from "./types";

export function preparePrd(phase: PrdPhase): { phase: PrdPhase; systemPrompt: string } {
  if (phase !== "interview" && phase !== "draft") throw new PrdError("INVALID_REQUEST", "PRD 工作階段無效。");
  return { phase, systemPrompt: phase === "draft" ? PROMPT_DRAFT_PRD : `${PROMPT_PROPOSE}\n\nFor this interview phase, keep clarifying requirements. The host provides a separate explicit draft action; do not emit PRD output markers during the interview.` };
}
