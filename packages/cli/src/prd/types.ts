export const PRD_PROTOCOL_VERSION = 1 as const;
export const MAX_PRD_BYTES = 1_048_576;

export type PrdPhase = "interview" | "draft";
export interface PrdDocument {
  docId: string;
  title: string;
  path: string;
  content: string;
}
export interface PrdWorkspace {
  workspace: string;
  directory?: string;
}
export interface SavePrdInput {
  operationId: string;
  response: string;
}
export class PrdError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "PrdError";
  }
}
