import { println } from "../../io";
import { dispatchGateway } from "../gateway";
import { KNOWLEDGE_ACTIONS, KNOWLEDGE_COMMAND } from "./actions";

export async function knowledgeCommand(action: string, rest: string[]): Promise<void> {
  const code = await dispatchGateway(action, rest, { table: KNOWLEDGE_ACTIONS, print: println, command: KNOWLEDGE_COMMAND });
  if (code !== undefined) process.exit(code);
}
