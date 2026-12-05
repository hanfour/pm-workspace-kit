import chalk from "chalk";
import { println } from "../../io";
import { GATEWAY_ACTIONS, resolveInvocation, type GatewayAction } from "./actions";

export { buildAtomTelemetryReport } from "./atoms";

export interface GatewayDispatchDeps {
  table: readonly GatewayAction[];
  print: (line: string) => void;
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
  const invocation = resolveInvocation(action, rest, deps.table);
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
        const reason = error instanceof Error ? error.message : String(error);
        deps.print(chalk.red(`pmk gateway ${action}: ${reason.split("\n")[0]}`));
        return 1;
      }
  }
}

export async function gatewayCommand(action: string, rest: string[]): Promise<void> {
  const code = await dispatchGateway(action, rest);
  if (code !== undefined) process.exit(code);
}
