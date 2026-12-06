import chalk from "chalk";
import { println } from "../../io";
import { localErrorText } from "../../gateway/config-error";
import { GATEWAY_ACTIONS, resolveInvocation, type GatewayAction } from "./actions";

export { buildAtomTelemetryReport } from "./atoms";

export interface GatewayDispatchDeps {
  table: readonly GatewayAction[];
  print: (line: string) => void;
  /** The command the table belongs to, as messages name it. */
  command?: string;
}

/**
 * Run one `pmk gateway <action>` invocation. Returns the exit code this layer
 * decided on (help, a refused invocation, a handler that threw), or undefined
 * when the handler ran and owns the exit code itself.
 */
export async function dispatchGateway(
  action: string,
  rest: string[],
  deps: GatewayDispatchDeps = { table: GATEWAY_ACTIONS, print: println },
): Promise<number | undefined> {
  const command = deps.command ?? "pmk gateway";
  const invocation = resolveInvocation(action, rest, deps.table, command);
  switch (invocation.kind) {
    case "help":
      deps.print(invocation.text);
      return 0;
    case "error":
      deps.print(chalk.yellow(invocation.message));
      return 1;
    case "run":
      try {
        await invocation.action.run(rest);
        return undefined;
      } catch (error) {
        const reason = localErrorText(error);
        deps.print(chalk.red(`${command} ${action}: ${reason.replace(/\r?\n/g, "\\n")}`));
        return 1;
      }
  }
}

export async function gatewayCommand(action: string, rest: string[]): Promise<void> {
  const code = await dispatchGateway(action, rest);
  if (code !== undefined) process.exit(code);
}
