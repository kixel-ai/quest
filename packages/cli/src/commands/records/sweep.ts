// `quest records sweep`: internal detached cleanup of local routing state.

import type { Command } from "commander";
import type { Cli } from "../cli";

/** Register the detached routing-state maintenance command. */
export function registerSweep(_cli: Cli, parent: Command): void {
	parent
		.command("sweep", { hidden: true })
		.description("Prune local routing state")
		.action(async () => {
			const { sweepRoutingState } = await import("../../review/routing");
			sweepRoutingState(process.env, Date.now());
		});
}
