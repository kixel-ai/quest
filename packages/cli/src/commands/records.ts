// `quest records`: agent sessions' records.

import type { Cli } from "./cli";
import { registerFlush } from "./records/flush";
import { registerIncident } from "./records/incident";
import { registerRoute } from "./records/route";
import { registerSweep } from "./records/sweep";

/** Register `quest records`. */
export function registerRecords(cli: Cli): void {
	const records = cli.program.command("records").summary("Send agent sessions' records to Kixel Quest");
	registerRoute(cli, records);
	registerFlush(cli, records);
	registerIncident(cli, records);
	registerSweep(cli, records);
}
