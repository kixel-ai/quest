// `quest release`: hand back a held PR.

import { type Cli, OWNERSHIP, PR_ARGUMENT } from "./cli";

/** Register `quest release`. */
export function registerRelease(cli: Cli): void {
	const { forge, print, program, settle } = cli;
	program
		.command("release")
		.summary("Hand back a PR by removing the label a hold token holds")
		.description(
			"Hand back a PR by removing the label a hold token holds. Refuses when another session holds it now. " +
				"Unlike the other ownership commands, it works on a merged or closed PR.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("<token>", "Hold token printed when the label was taken")
		.action(async (value: string, token: string) => {
			const { forget } = await import("./landing");
			const { located } = await forge();
			const work = located(value).then(({ pull, writes }) => writes.release(pull, token));
			settle(work, (hold) => {
				print(`released ${hold.label}`);
				forget(cli, token);
			});
		});
}
