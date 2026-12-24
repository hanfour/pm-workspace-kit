/**
 * One line of the gateway's own log (stdout, which launchd writes to
 * gateway.out.log). The time comes first because nothing else in that file
 * carries one: launchd adds none, and without it the log says that something
 * happened and not when. UTC ISO 8601, like the events log.
 */
export function gatewayLogLine(message: string, now: Date = new Date()): string {
  const prefix = `${now.toISOString()} [pmk-gw] `;
  return message.split("\n").map((line) => `${prefix}${line}`).join("\n");
}
