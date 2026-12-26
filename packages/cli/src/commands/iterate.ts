// `quest iterate`: take a PR to work on it.

import { InputError } from "@kixel-ai/quest-core/errors";
import { type Cli, OWNERSHIP, PR_ARGUMENT, UsageError } from "./cli";

/** Register `quest iterate`. */
export function registerIterate(cli: Cli): void {
	const { forge, print, program, root, settle, warn } = cli;
	program
		.command("iterate")
		.summary("Take a PR to work on it, such as to settle its decisions, fix CI and review findings, and push")
		.description(
			"Take a PR before pushing to it, such as to settle its decisions or fix CI and review findings, and " +
				"print a hold token to pass to quest ready and quest release. Given the token of a hold this session " +
				"has, it keeps that hold. --takeover-ended prints the previous session and host, or refuses with why " +
				"it cannot prove that session ended. Refuses a PR its merge queue is testing, unless a check on its head " +
				"failed or --interrupt-queue is given, and turns auto-merge off on any other. The author of a fork PR who " +
				"cannot set labels proceeds without a token, as a notice on stderr says.\n\n" +
				"--checkpoint instead stops work on the PR this checkout is on: it commits tracked and staged " +
				"changes, refusing untracked files outside .tmp/ until you add, move, or ignore them, makes " +
				"the PR a draft, pushes, adds the item to ## Waiting, and releases the token. A question's choices go below " +
				"it as nested bullets, `- label (Recommended) - why`, one of them recommended. A push only the checks " +
				"refused is retried once with QUEST_DRAFT_CHECKPOINT=1. It exits 1 when the commit or the push is still refused.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("[token]", "Hold token this session already has")
		.option("--takeover", "Take a starter-held draft (no ## Waiting) without editing its body")
		.option("--takeover-ended", "Take a hold of yours only if its session is proven to have ended")
		.option("--interrupt-queue", "Take a PR its merge queue is testing; only when the user asks to cancel that build")
		.option("--hand-off", "Keep the hold for the session you are about to give its token to")
		.option("--checkpoint <waiting>", "Save unfinished work and stop, for this ## Waiting item")
		.option("--remote <name>", "Remote --checkpoint pushes to (default: origin)")
		.action(
			async (
				value: string,
				token: string | undefined,
				options: {
					takeover?: boolean;
					takeoverEnded?: boolean;
					interruptQueue?: boolean;
					handOff?: boolean;
					checkpoint?: string;
					remote?: string;
				},
			) => {
				const { claimDependencies, ends, located, record } = await forge();
				if (options.remote !== undefined && options.checkpoint === undefined)
					throw new InputError("--remote needs --checkpoint");
				if (options.checkpoint !== undefined) {
					if (options.takeoverEnded || options.interruptQueue || options.handOff)
						throw new InputError("--checkpoint combines only with --takeover and --remote");
					const { checkpoint } = await import("../pr/checkpoint");
					const { forget } = await import("./landing");
					const waiting = options.checkpoint;
					const saved = located(value).then(({ pull }) =>
						checkpoint(root(), pull, token ?? null, waiting, claimDependencies().github(), {
							remote: options.remote ?? "origin",
							takeover: options.takeover ?? false,
						}),
					);
					settle(saved, ({ commit, push, output }) => {
						if (token !== undefined) forget(cli, token);
						print(`commit ${commit}`);
						print(`push ${push}`);
						if (commit !== "refused" && push !== "blocked") return 0;
						warn(output);
						return 1;
					});
					return;
				}
				if ((options.takeover || options.takeoverEnded) && token !== undefined)
					throw new UsageError("--takeover cannot be combined with a hold token");
				if (options.takeover && options.takeoverEnded)
					throw new UsageError("--takeover cannot be combined with --takeover-ended");
				if (options.handOff && token === undefined) throw new UsageError("--hand-off needs the hold token");
				const { dropTaken, noteBranch } = await import("../review/routing");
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
