/**
 * A gateway.json that cannot be loaded or changed. Its `message` is all that
 * may reach Slack or admin.log: the file, the field, a fixed reason and the
 * next step. `detail` may quote the file, so it goes to the local log only.
 */
export class GatewayConfigError extends Error {
  override readonly name = "GatewayConfigError";

  constructor(message: string, readonly detail: string) {
    super(message);
  }
}

/** The answer to give for a config error; its detail is written to the local log. */
export function configErrorAnswer(err: GatewayConfigError): string {
  console.warn(`[pmk] ${err.message} (${err.detail})`);
  return err.message;
}
