// `quest pr`: read, open, edit, and comment on pull requests.

import { type Cli, FORGE_WRITES } from "./cli";
import { registerCausedBy } from "./pr/caused-by";
import { registerClassifyBot } from "./pr/classify-bot";
import { registerComment } from "./pr/comment";
import { registerCreate } from "./pr/create";
import { registerDecide } from "./pr/decide";
import { registerEdit } from "./pr/edit";
import { registerList } from "./pr/list";
import { registerPark } from "./pr/park";
import { registerResolveThreads } from "./pr/resolve";
import { registerView } from "./pr/view";

/** Register `quest pr`. */
export function registerPr(cli: Cli): void {
	const pr = cli.program
		.command("pr")
		.summary("Read, open, edit, and comment on pull requests, and resolve their review threads")
		.description(
			"Read, open, edit, and comment on pull requests, and resolve their review threads, as gh pr " +
				"does, with its flags.\n\n" +
				FORGE_WRITES +
				"Exits 0 when done, 3 when refused, 2 for invalid arguments, and 1 for other failures.",
		);
	registerView(cli, pr);
	registerList(cli, pr);
	registerClassifyBot(cli, pr);
	registerCreate(cli, pr);
	registerEdit(cli, pr);
	registerComment(cli, pr);
	registerDecide(cli, pr);
	registerPark(cli, pr);
	registerCausedBy(cli, pr);
	registerResolveThreads(cli, pr);
}
