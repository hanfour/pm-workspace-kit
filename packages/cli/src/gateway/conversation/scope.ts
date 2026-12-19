import * as path from "node:path";
import { gatewayDir } from "../config";

export type ConversationScope =
  | { kind: "dm"; userId: string; threadTs?: string }
  | { kind: "channel"; channelId: string; threadTs?: string };

export function assertSafeSegment(value: string, kind: string): string {
  if (!value || value === "." || value === ".." || /[/\\\0]/.test(value) || value.includes("..")) {
    throw new Error(`gateway: unsafe ${kind} segment: ${JSON.stringify(value)}`);
  }
  return value;
}

export function conversationDir(scope: ConversationScope): string {
  const base = scope.kind === "dm"
    ? path.join(gatewayDir(), "slack", "users", assertSafeSegment(scope.userId, "userId"))
    : path.join(gatewayDir(), "slack", "channels", assertSafeSegment(scope.channelId, "channelId"));
  return scope.threadTs ? path.join(base, "threads", assertSafeSegment(scope.threadTs, "threadTs")) : base;
}
