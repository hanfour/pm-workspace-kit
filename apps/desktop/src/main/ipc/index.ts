import { registerFsHandlers } from "./fs";
import { registerLlmHandlers } from "./llm";
import { makeSenderGuard } from "./trust";

export function registerIpcHandlers(repoRoot: string, rendererUrl: string): void {
  const assertSender = makeSenderGuard(rendererUrl);
  registerFsHandlers(repoRoot, assertSender);
  registerLlmHandlers(assertSender);
}
