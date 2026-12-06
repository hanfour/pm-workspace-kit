/**
 * `/pmk admin knowledge …`: point the gateway at incident-thread channels and
 * capture threads by link. `channel …` runs in the channel it changes; the
 * rest run in a DM like every other admin command.
 */
import {
  addChannel,
  captureLinks,
  forgetLink,
  listChannels,
  removeChannel,
  type KnowledgeOpsDeps,
} from "../knowledge-threads/operations";
import type { KnowledgeWebClient } from "../knowledge-threads/slack-api";
import type { AdminSlashResult } from "./admin-shared";

export const KNOWLEDGE_USAGE = [
  "• `/pmk admin knowledge channel <project>` — 在要加入的頻道裡輸入（先 /invite bot）",
  "• `/pmk admin knowledge channel remove` — 在該頻道裡輸入，移出名單",
  "• `/pmk admin knowledge channels` — 列出名單",
  "• `/pmk admin knowledge capture <link>...` — 依連結擷取討論串",
  "• `/pmk admin knowledge forget <link>` — 刪除擷取",
].join("\n");

/** Only `channel …` may be typed outside a DM: it names the channel it is typed in. */
export function isInChannelKnowledgeCommand(tokens: readonly string[]): boolean {
  return tokens[0] === "knowledge" && tokens[1] === "channel";
}

export async function adminKnowledge(args: {
  actor: string;
  tokens: readonly string[];
  channelId?: string;
  client?: () => KnowledgeWebClient;
}): Promise<AdminSlashResult> {
  const [sub, ...rest] = args.tokens;
  if (!args.client) return { text: ":x: knowledge 指令只能在執行中的 gateway 使用。" };
  const deps: KnowledgeOpsDeps = { client: args.client(), surface: "slack", actor: args.actor };
  const here = args.channelId && !args.channelId.startsWith("D") ? args.channelId : undefined;
  switch (sub) {
    case "channel": {
      if (rest[0] === "remove") {
        const target = rest[1] ?? here;
        if (!target) return { text: ":x: usage: 在要移除的頻道裡輸入 `/pmk admin knowledge channel remove`，或在 DM 加上頻道 id" };
        return { text: (await removeChannel(deps, target)).text };
      }
      const project = rest.join(" ").trim();
      if (!here) {
        return { text: ":x: run `/pmk admin knowledge channel <project>` in the channel you want to add (invite the bot there first)" };
      }
      if (!project) return { text: ":x: usage: `/pmk admin knowledge channel <project>`" };
      return { text: (await addChannel(deps, here, project)).text };
    }
    case "channels":
      return { text: listChannels(deps).text };
    case "capture": {
      if (rest.length === 0) return { text: ":x: usage: `/pmk admin knowledge capture <link>...`" };
      return { text: (await captureLinks(deps, rest)).lines.join("\n") };
    }
    case "forget": {
      if (!rest[0]) return { text: ":x: usage: `/pmk admin knowledge forget <link>`" };
      return { text: (await forgetLink(deps, rest[0])).text };
    }
    default:
      return { text: `*knowledge threads*\n${KNOWLEDGE_USAGE}` };
  }
}
