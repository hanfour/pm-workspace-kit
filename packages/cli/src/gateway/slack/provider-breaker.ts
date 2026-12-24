import type { ReviewProviderMode } from "../../adapters/mra-review-protocol";
import type { ProviderFailover } from "../config";

interface BreakerState {
  readonly consecutiveFailures: number;
  readonly lastFailureAt: number;
}

const CLOSED: BreakerState = { consecutiveFailures: 0, lastFailureAt: 0 };

/**
 * Chooses the provider for a new review from how codex has been doing.
 *
 * The review path (protocol or legacy) is fixed before a run is claimed, so
 * the choice has to be made there, never in the middle of a run. A failure is
 * a codex review that ended in `provider_unavailable` after its retry; the
 * first review to hit a rate limit still fails, and the ones after it move.
 *
 * Open: `afterFailures` failures in a row, the last one inside the window.
 * Once the window has passed the next review goes to codex as a probe: a
 * success closes the breaker, a failure opens it again at once (the count was
 * not reset, only the window ran out).
 */
export class ProviderBreaker {
  private state: BreakerState = CLOSED;

  constructor(private readonly now: () => number = Date.now) {}

  recordFailure(): void {
    this.state = { consecutiveFailures: this.state.consecutiveFailures + 1, lastFailureAt: this.now() };
  }

  recordSuccess(): void {
    this.state = CLOSED;
  }

  /**
   * Whether one more codex failure would send reviews to the failover
   * provider. When it would, running codex a second time for the same review
   * only delays the run that can succeed.
   */
  opensOnNextFailure(review: { providerMode: ReviewProviderMode; providerFailover?: ProviderFailover }): boolean {
    const failover = review.providerFailover;
    if (!failover || review.providerMode !== "codex") return false;
    return this.state.consecutiveFailures + 1 >= failover.afterFailures;
  }

  choose(review: { providerMode: ReviewProviderMode; providerFailover?: ProviderFailover }): ReviewProviderMode {
    const failover = review.providerFailover;
    if (!failover || review.providerMode !== "codex") return review.providerMode;
    const { consecutiveFailures, lastFailureAt } = this.state;
    const open = consecutiveFailures >= failover.afterFailures
      && this.now() - lastFailureAt < failover.windowMinutes * 60_000;
    return open ? failover.to : review.providerMode;
  }
}
