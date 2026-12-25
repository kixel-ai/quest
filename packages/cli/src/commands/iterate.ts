// `quest iterate`: take a PR to work on it.

import { InputError } from "@kixel-ai/quest-core/errors";
import { type Cli, OWNERSHIP, PR_ARGUMENT } from "./cli";

/** Register `quest iterate`. */
export function registerIterate(cli: Cli): void {
	const { forge, print, program, settle, warn } = cli;
	program
		.command("iterate")
		.summary("Take a PR to work on it, such as to settle its decisions, fix CI and review findings, and push")
		.description(
			"Take a PR before pushing to it, such as to settle its decisions or fix CI and review findings, and " +
				"print a hold token to pass to quest ready and quest release. Given the token of a hold this session " +
				"has, it keeps that hold. --takeover-ended prints the previous session and host, or refuses with why " +
				"it cannot prove that session ended. Refuses a PR its merge queue is testing, unless a check on its head " +
				"failed or --interrupt-queue is given. The author of a fork PR who cannot set labels proceeds without " +
				"a token, as a notice on stderr says.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("[token]", "Hold token this session already has")
		.option("--takeover", "Take a starter-held draft (no ## Waiting) without editing its body")
		.option("--takeover-ended", "Take a hold of yours only if its session is proven to have ended")
		.option("--interrupt-queue", "Take a PR its merge queue is testing; only when the user asks to cancel that build")
		.option("--hand-off", "Keep the hold for the session you are about to give its token to")
		.action(
			async (
				value: string,

				token: string | undefined,
				options: { takeover?: boolean; takeoverEnded?: boolean; interruptQueue?: boolean; handOff?: boolean },
			) => {
				if ((options.takeover || options.takeoverEnded) && token !== undefined)
					throw new InputError("--takeover cannot be combined with a hold token");
				if (options.interruptQueue && token !== undefined)
					throw new InputError("--interrupt-queue cannot be combined with a hold token");
				if (options.takeover && options.takeoverEnded)
					throw new InputError("--takeover cannot be combined with --takeover-ended");
				if (options.handOff && token === undefined) throw new InputError("--hand-off needs the hold token");
				const { dropTaken, noteBranch } = await import("../review/routing");
				const { ends, located, record } = await forge();
				let held: { url: string; repositoryId: number; branch: string } | null = null;
				const work = located(value).then(async ({ pull, writes }) => ({
					pull,
					hold: await writes.hold(pull, token ?? null, {
						takeover: options.takeover,
						ended: options.takeoverEnded ? ends : undefined,
						interruptQueue: options.interruptQueue,
						taken: (taken) => (held = taken),
					}),
				}));
				settle(work, async ({ pull, hold }) => {
					// A detached checkout names no branch, so the hold does.
					if (held !== null) {
						if (options.handOff) dropTaken(held.url, warn);
						else noteBranch({ branch: held.branch, pull: held.url }, warn);
					}
					if (hold === null) return;
					print(hold.token);
					if (held !== null)
						await record(
							{
								repository: `${pull.owner}/${pull.repo}`,
								repositoryId: held.repositoryId,
								number: pull.number,
								key: hold.token,
							},
							{ handOff: options.handOff ?? false },
						);
				});
			},
		);
}
