import type { WebClient } from "@slack/web-api";
import type { ConversationMemory } from "../conversation-memory";

export async function deliverAnswer(args: {
  web: WebClient;
  memory: ConversationMemory;
  channelId: string;
  replyTs: string;
  renderedText: string;
}): Promise<void> {
  let delivery: Awaited<ReturnType<WebClient["chat"]["update"]>>;
  try {
    delivery = await args.web.chat.update({ channel: args.channelId, ts: args.replyTs, text: args.renderedText });
  } catch (error) {
    args.memory.record("failure:delivery", { kind: "failure", phase: "delivery",
      message: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  if (delivery.ok !== true) {
    args.memory.record("failure:delivery", { kind: "failure", phase: "delivery", message: "Slack update was not confirmed" });
    throw new Error("Slack 尚未確認回覆送達；答案與原始問題已保存。");
  }
  args.memory.record("delivered", { kind: "delivered", replyTs: args.replyTs, renderedText: args.renderedText });
}
