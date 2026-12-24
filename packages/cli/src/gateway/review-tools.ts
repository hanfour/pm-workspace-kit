/**
 * The model CLIs a review needs, and whether this process can find them.
 *
 * mra starts `codex` or `claude` by name, so it finds them through the PATH of
 * the gateway process. Under launchd that PATH comes from the service's plist,
 * not from anyone's shell: `gateway doctor`, run from a terminal, sees a
 * different PATH and cannot tell. On 2026-12-23 the plist's node directory was
 * replaced, `codex` had lived in the old one, and every review failed for a day
 * before anyone looked. So the gateway checks its own PATH when it starts.
 */

import { accessSync, constants, statSync } from "node:fs";
import * as path from "node:path";
import type { ReviewProviderMode } from "../adapters/mra-review-protocol";
import type { ProviderFailover } from "./config";

type ReviewProviders = { providerMode: ReviewProviderMode; providerFailover?: ProviderFailover };

const TOOLS_BY_MODE: Record<ReviewProviderMode, readonly string[]> = {
  codex: ["codex"],
  claude: ["claude"],
  fallback: ["codex", "claude"],
  dual: ["codex", "claude"],
};

/** The CLIs the configured provider mode can start, failover included. */
export function reviewProviderTools(review: ReviewProviders): string[] {
  const tools = [...TOOLS_BY_MODE[review.providerMode]];
  const failoverTo = review.providerFailover?.to;
  return failoverTo && !tools.includes(failoverTo) ? [...tools, failoverTo] : tools;
}

/** Whether `name` is an executable file in a directory of `pathVar`. */
export function isOnPath(name: string, pathVar: string | undefined = process.env.PATH): boolean {
  if (!pathVar) return false;
  return pathVar.split(path.delimiter).some((dir) => {
    if (!dir) return false;
    const candidate = path.join(dir, name);
    try {
      if (!statSync(candidate).isFile()) return false;
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** The CLIs a review would need and this process cannot find. */
export function missingReviewTools(
  review: ReviewProviders,
  onPath: (name: string) => boolean = isOnPath,
): string[] {
  return reviewProviderTools(review).filter((name) => !onPath(name));
}

/** What an admin is told when the gateway starts without a CLI it needs. */
export function missingReviewToolsNotice(missing: string[], review: ReviewProviders): string {
  const left = reviewProviderTools(review).filter((name) => !missing.includes(name));
  const effect = left.length > 0
    ? `review 只能由 ${left.join("、")} 執行`
    : "`:cr:` review 會全部失敗";
  return `:warning: pmk gateway 的 PATH 上找不到 ${missing.map((m) => `\`${m}\``).join("、")}，${effect}。` +
    "gateway 用的是服務設定（launchd plist）的 PATH，不是終端機的 PATH；補上後要重新載入服務。";
}
