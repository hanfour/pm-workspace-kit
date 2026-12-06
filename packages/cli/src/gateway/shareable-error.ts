/**
 * What admin.log (which `/pmk admin audit` shows in Slack) may record about
 * an error. A GatewayConfigError's message is its public part by design. A
 * JSON SyntaxError quotes the text it failed on, which can hold a token, so
 * only its class is kept.
 */
export function shareableReason(err: unknown): string {
  if (err instanceof SyntaxError) return err.name;
  return (err as Error | undefined)?.message ?? String(err);
}
