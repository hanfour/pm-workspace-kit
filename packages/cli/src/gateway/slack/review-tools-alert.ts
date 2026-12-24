/**
 * At start, say so when the gateway process cannot find a model CLI its
 * review configuration needs (see ../review-tools.ts for why it has to be the
 * process itself that looks).
 */

import { appendGatewayEvent, type GatewayEvent } from "../events";
import { resolveReviewConfig, type GatewayConfig } from "../config";
import { missingReviewTools, missingReviewToolsNotice } from "../review-tools";

export interface ReviewToolsAlertDeps {
  config: Pick<GatewayConfig, "review" | "admins">;
  alertAdmins: (adminIds: string[], text: string) => Promise<void>;
  onLog: (msg: string) => void;
  /** Test seams. */
  onPath?: (name: string) => boolean;
  appendEvent?: (event: GatewayEvent) => void;
}

/**
 * Returns the missing CLI names. Never throws: a gateway that is otherwise
 * able to answer must still come up.
 */
export async function reportMissingReviewTools(deps: ReviewToolsAlertDeps): Promise<string[]> {
  try {
    const review = resolveReviewConfig(deps.config.review);
    if (!review.enabled) return [];
    const missing = missingReviewTools(review, deps.onPath);
    if (missing.length === 0) return [];
    deps.onLog(`review tools missing on PATH: ${missing.join(", ")}`);
    (deps.appendEvent ?? appendGatewayEvent)({ type: "review.tools-missing", missing });
    if (deps.config.admins.length > 0) {
      await deps.alertAdmins(deps.config.admins, missingReviewToolsNotice(missing, review));
    }
    return missing;
  } catch (err) {
    deps.onLog(`review tools check failed: ${(err as Error)?.message ?? String(err)}`);
    return [];
  }
}
