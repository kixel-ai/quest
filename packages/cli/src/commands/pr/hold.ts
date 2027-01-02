import { InputError } from "@kixel-ai/quest-core/errors";
import { type Command, Option } from "commander";
import { requireUserAsked } from "../arguments";
import { type Cli, OWNERSHIP, PR_ARGUMENT, TOKEN } from "../cli";

/** Register `quest pr hold` and `quest pr handoff`. */
export function registerHold(cli: Cli, pr: Command): void {
	const { print, root, settle, warn } = cli;
	pr.command("hold")
		.summary("Take a PR to work on it, such as to settle its decisions, fix CI and review findings, and push")
		.description(
			"Take a PR before pushing to it, such as to settle its decisions or fix CI and review findings, and " +
				"print its hold token, which this session never has to pass. Run again, it keeps the hold. " +
				"--takeover=ended prints the previous session and host, or refuses with why " +
				"it cannot prove that session ended. Refuses a PR its merge queue is testing, unless a check on its head " +
				"failed or --interrupt-queue is given, and turns auto-merge off on any other. The author of a fork PR who " +
				"lacks upstream write access proceeds without a token, as a notice on stderr says.\n\n" +
				"--checkpoint instead stops work on the PR this checkout is on: it commits tracked and staged " +
				"changes, refusing untracked files outside .tmp/ until you add, move, or ignore them, makes " +
				"the PR a draft, pushes, adds the item to ## Waiting, and releases the token. A question's choices go below " +
				"it as nested bullets, `- label (Recommended) - why`, one of them recommended. A push only the checks " +
				"refused is retried once with QUEST_DRAFT_CHECKPOINT=1. It exits 1 when the commit or the push is still refused.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--token <id>", "Continue the hold another session handed over")
		.addOption(
			new Option(
				"--takeover <whose>",
				"Take a draft its starter still holds, or a hold of yours whose session is proven to have ended",
			)
				.choices(["starter", "ended"])
				.conflicts("token"),
		)
		.addOption(
			new Option(
				"--interrupt-queue",
				"Take a PR its merge queue is testing; only when the user asks to cancel that build",
			),
		)
		.option("--checkpoint <waiting>", "Save unfinished work and stop, for this ## Waiting item")
		.option("--remote <name>", "Remote --checkpoint pushes to (default: origin)")
		.action(
			async (
				value: string,
				options: {
					token?: string;
					takeover?: "starter" | "ended";
					interruptQueue?: boolean;
					checkpoint?: string;
					remote?: string;
				},
			) => {
				if (options.interruptQueue) requireUserAsked(process.env, "quest pr hold --interrupt-queue");
				const { claimDependencies, ends, located, record: recordOwner } = await cli.forge();
				const { checkpoint } = await import("../../pr/checkpoint");
				const { sessionRecord, takingAlone } = await import("../../pr/session-holds");

				const { noteBranch } = await import("../../review/routing");
				const { holdOf, owned, forget } = await import("../pr/ownership");

				if (options.remote !== undefined && options.checkpoint === undefined)
					throw new InputError("--remote needs --checkpoint");
				if (options.checkpoint !== undefined) {
					if (options.takeover === "ended" || options.interruptQueue)
						throw new InputError("--checkpoint cannot combine with --takeover=ended or --interrupt-queue");
					const saved = located(value).then(async ({ pull }) => {
						const { token, record } = holdOf(pull, options.token);
						const claims = claimDependencies();
						const result = await checkpoint(
							root(),
							pull,
							token,
							options.checkpoint!,
							claims.github(),
							{ remote: options.remote ?? "origin", takeover: options.takeover === "starter" },
							await claims.reader(pull),
						);
						if (token !== null) forget(cli, record, token);
						return result;
					});
					settle(saved, (result) => {
						const { commit, push, output } = result;
						print(`commit ${commit}`);
						print(`push ${push}`);
						if (commit !== "refused" && push !== "blocked") return 0;
						warn(output);
						return 1;
					});
					return;
				}
				let held: { url: string; repositoryId: number; branch: string } | null = null;
				const work = located(value).then(async ({ pull, writes }) => ({
					pull,
					hold: await takingAlone(
						process.env,
						pull,
						(persistent) =>
							writes.hold(pull, options.token ?? null, {
								takeover: options.takeover === "starter",
								ended: options.takeover === "ended" ? ends : undefined,
								interruptQueue: options.interruptQueue,
								record: persistent ? sessionRecord(process.env, pull) : null,
								taken: (taken) => (held = taken),
							}),
						warn,
					),
				}));
				settle(work, async ({ pull, hold }) => {
					// A detached checkout names no branch, so the hold does.
					if (held !== null) noteBranch({ branch: held.branch, pull: held.url }, warn);
					if (hold === null) return;
					print(hold.token);
					if (held !== null) await recordOwner(owned(pull, held.repositoryId, hold.token));
				});
			},
		);
	pr.command("handoff")
		.summary("Give this session's hold to another session, printing its token")
		.description(
			"Give this session's hold on a PR to another session, on this host or another, and print its token, which " +
				"that session passes to quest pr hold --token. This session then acts on the hold only with --token.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--token <id>", TOKEN)
		.action(async (value: string, options: { token?: string }) => {
			const { located, record: recordOwner } = await cli.forge();
			const { ownToken, readOnlyState, sessionRecord } = await import("../../pr/session-holds");
			const { dropTaken } = await import("../../review/routing");
			const { required, owned } = await import("../pr/ownership");

			let held: { url: string; repositoryId: number } | null = null;
			const work = located(value).then(async ({ pull, writes }) => {
				const record = sessionRecord(process.env, pull);
				// One already handed off prints again, as for a dispatch that failed.
				const token = required(options.token ?? record?.read()?.token ?? null, value);
				await writes.hold(pull, token, { taken: (taken) => (held = taken) });
				try {
					record?.save({ token, nonce: null, after: null, handedOff: true });
				} catch (error) {
					// Never leave a local token usable after handing it off.
					if (!readOnlyState(error) || ownToken(record) !== null) throw error;
					warn("cannot save the handoff locally. Keep the printed token and pass it with --token");
				}
				return { pull, token };
			});
			settle(work, async ({ pull, token }) => {
				print(token);
				if (held === null) return;
				dropTaken(held.url, warn);
				await recordOwner(owned(pull, held.repositoryId, token), { handOff: true });
			});
		});
}
