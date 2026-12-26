// `quest records`: agent sessions' records.

import type { Cli } from "./cli";
import { registerFlush } from "./records/flush";
import { registerIncident } from "./records/incident";
import { registerInstall } from "./records/install";
import { registerRoute } from "./records/route";

/** Register `quest records`. */
export function registerRecords(cli: Cli): void {
	const records = cli.program.command("records").summary("Send agent sessions' records to Kixel Quest");
	registerRoute(records);
	registerFlush(cli, records);
	registerInstall(cli, records);
	registerIncident(cli, records);
}
