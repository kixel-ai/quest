// `quest pr`: read, open, edit, and comment on pull requests.

import { type Cli, FORGE_WRITES, WRITE_EXITS } from "./cli";
import { registerCausedBy } from "./pr/caused-by";
import { registerComment } from "./pr/comment";
import { registerCreate } from "./pr/create";
import { registerDecide } from "./pr/decide";
import { registerEdit } from "./pr/edit";
import { registerHold } from "./pr/hold";
import { registerLand } from "./pr/land";
import { registerList } from "./pr/list";
import { registerPark } from "./pr/park";
import { registerReady } from "./pr/ready";
import { registerRelease } from "./pr/release";
import { registerResolveThreads } from "./pr/resolve";
import { registerStatus } from "./pr/status";
import { registerView } from "./pr/view";
/** Register `quest pr`. */
export function registerPr(cli: Cli): void {
	const { program } = cli;
	const pr = program
		.command("pr")
		.summary("Read, open, edit, hold, and land pull requests")
		.description(
			"Hold, hand back, and land pull requests, and read, open, edit, and comment on them and resolve their " +
				"review threads, as gh pr does, with its flags.\n\n" +
				FORGE_WRITES +
				WRITE_EXITS,
		);
	registerStatus(cli, pr);
	registerHold(cli, pr);
	registerReady(cli, pr);
	registerLand(cli, pr);
	registerRelease(cli, pr);
	registerView(cli, pr);
	registerList(cli, pr);
	registerCreate(cli, pr);
	registerEdit(cli, pr);
	registerComment(cli, pr);
	registerDecide(cli, pr);
	registerPark(cli, pr);
	registerCausedBy(cli, pr);
	registerResolveThreads(cli, pr);
}
