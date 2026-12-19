import type { WebClient } from "@slack/web-api";
import type { KnowledgeAtom } from "../knowledge/atoms";

const TTL_MS = 5 * 60 * 1000;
interface Cached<T> { value: T; at: number; }

/**
 * The channel segment of a `<channel>:<ts>` thread key, or undefined when the
 * key is not that shape.
 *
 * The SEPARATOR is what makes a thread key a thread key, so its absence is a
 * rejection rather than "the whole string is the channel". Guessing there is
 * not merely imprecise, it fails OPEN: a damaged key that happens to name a
 * real PUBLIC channel (its `:<ts>` suffix lost) would pass the is-public test
 * and the atom would be injected for any requester.
 *
 * Total on purpose — the previous inline parse mapped every unparseable shape
 * onto an empty string that the caller read as "legacy → allow". Returning
 * undefined forces the caller to make that a denial.
 */
export function parseAtomChannel(threadKey: string): string | undefined {
  const separator = threadKey.indexOf(":");
  if (separator <= 0) return undefined; // absent, or an empty channel segment
  return threadKey.slice(0, separator);
}

/** Channel-membership access checker for atom retrieval. Caches is_private +
 *  member sets for TTL_MS. Fail-closed on any lookup error AND on a thread key
 *  that carries no resolvable channel. */
export function makeAtomAccessChecker(
  web: WebClient,
  now: () => number = () => Date.now(),
  onLog: (msg: string) => void = () => {},
) {
  const pubCache = new Map<string, Cached<boolean>>();
  const memberCache = new Map<string, Cached<Set<string>>>();

  /** A channel is public ONLY if it is a real public Slack channel. DMs, group
   *  DMs, private channels, and any ambiguous response are NOT public. */
  async function isPublicChannel(channel: string): Promise<boolean> {
    const c = pubCache.get(channel);
    if (c && now() - c.at < TTL_MS) return c.value;
    const r = (await web.conversations.info({ channel })) as { channel?: { is_channel?: boolean; is_private?: boolean } };
    const value = r.channel?.is_channel === true && r.channel?.is_private === false;
    pubCache.set(channel, { value, at: now() });
    return value;
  }
  async function members(channel: string): Promise<Set<string>> {
    const c = memberCache.get(channel);
    if (c && now() - c.at < TTL_MS) return new Set(c.value); // copy — never hand out the live cached Set
    const r = (await web.conversations.members({ channel })) as { members?: string[] };
    const value = new Set(r.members ?? []);
    memberCache.set(channel, { value, at: now() });
    return new Set(value); // copy — protect the cached Set from caller mutation
  }

  return {
    async canUserAccessAtom(userId: string, atom: KnowledgeAtom, destinationChannel?: string): Promise<boolean> {
      const channel = parseAtomChannel(atom.source?.threadKey ?? "");
      // No resolvable channel → we cannot prove the asker may see this atom, so
      // we do not inject it. Logged (never silently), because the only way this
      // happens in practice is a damaged atom file, and the operator needs the
      // id to repair the front-matter and bring the atom back.
      if (!channel) {
        onLog(
          `atom-access: denied atom ${atom.id} — thread key ${JSON.stringify(
            atom.source?.threadKey ?? "",
          )} names no channel; repair its front-matter to restore retrieval`,
        );
        return false;
      }
      try {
        if (await isPublicChannel(channel)) return true; // open public channel
        // A private answer may only reach its original channel or the asker's
        // one-to-one DM. Membership of the asker says nothing about other readers.
        if (destinationChannel && destinationChannel !== channel && !destinationChannel.startsWith("D")) return false;
        return (await members(channel)).has(userId);
      } catch {
        return false; // present-but-unresolvable channel → fail closed
      }
    },
  };
}
