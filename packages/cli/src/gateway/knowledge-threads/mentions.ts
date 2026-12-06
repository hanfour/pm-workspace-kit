import type { IdentifierPattern } from "./config";

/**
 * A link or identifier found in a thread. A mention says only that the text
 * names it; it never makes the linked change the cause or the fix.
 */
export type Mention =
  | { kind: "github-pr" | "github-issue"; repo: string; number: number; url: string; messageTs: string }
  | { kind: "github-commit"; repo: string; sha: string; url: string; messageTs: string }
  | { kind: "identifier"; identifierKind: string; value: string; project: string; messageTs: string };

const GITHUB_RE =
  /https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)\/(pull|issues|commit)\/([0-9A-Za-z]+)/g;

function githubMention(repo: string, path: string, ref: string, messageTs: string): Mention | undefined {
  const url = `https://github.com/${repo}/${path}/${ref}`;
  if (path === "commit") {
    return /^[0-9a-f]{7,40}$/.test(ref) ? { kind: "github-commit", repo, sha: ref, url, messageTs } : undefined;
  }
  if (!/^\d+$/.test(ref)) return undefined;
  return { kind: path === "pull" ? "github-pr" : "github-issue", repo, number: Number(ref), url, messageTs };
}

/** Mentions in message order, each once per message. */
export function extractMentions(
  messages: ReadonlyArray<{ ts: string; text: string }>,
  patterns: readonly IdentifierPattern[],
  project: string,
): Mention[] {
  const out: Mention[] = [];
  for (const { ts, text } of messages) {
    const seen = new Set<string>();
    const add = (m: Mention | undefined) => {
      if (!m) return;
      const key = JSON.stringify(m);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(m);
    };
    for (const [, repo, path, ref] of text.matchAll(GITHUB_RE)) add(githubMention(repo, path, ref, ts));
    for (const { kind, regex } of patterns) {
      for (const match of text.matchAll(new RegExp(regex.source, "g"))) {
        const value = match[1] ?? match[0];
        if (value) add({ kind: "identifier", identifierKind: kind, value, project, messageTs: ts });
      }
    }
  }
  return out;
}
