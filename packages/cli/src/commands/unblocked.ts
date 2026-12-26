// `quest unblocked`: rank ready quests, or explain a blocked one.

import type { Doc } from "@kixel-ai/quest-core/doc";
import type { RankedQuest } from "@kixel-ai/quest-core/unblocked";
import { ARMS, SIZES } from "@kixel-ai/quest-protocol/constants";
import { s } from "@kixel-ai/quest-protocol/schema";
import { model } from "../review/roles";
import { positiveInteger } from "./arguments";
import { type Cli, DOCS, JsonOption, UsageError } from "./cli";

/** What `quest unblocked --json` prints: each ready quest, and the entries that run it, ranked. */
const unblockedOutput = async () => {
	const { hostsNamed, QUEST_ROLES } = await import("@kixel-ai/quest-core/doc");
	const { rankedQuest } = await import("@kixel-ai/quest-core/unblocked");
	return s.array(
		s.object({
			...rankedQuest.shape,
			hosts: hostsNamed,
			size: s.nullable(s.enum(SIZES)),
			role: s.enum(QUEST_ROLES),
			arm: s.nullable(s.enum(ARMS)),
			cohort: s.nullable(s.string()),
			models: s.array(model),
		}),
	);
};

/** Register `quest unblocked`. */
export function registerUnblocked(cli: Cli): void {
	const { forge, print, printJson, program, root, settle, warn } = cli;
	program
		.command("unblocked")
		.summary("Rank ready quests, or print what blocks one quest")
		.description(
			"Rank ready quests by milestone, then by how many quests transitively depend on each, then by path. " +
				"Quests with a ## Waiting item on them or their epics are left out; quest waiting lists those. Given " +
				"a path, print what blocks that quest instead, or nothing when it is ready.\n\n" +
				"Prints a count and path per line. --json adds what each quest needs and the models that run it, " +
				"ranked; `quest schema unblocked` prints its fields. Stderr names the waits that stall blocked " +
				"quests.\n\n" +
				"--unclaimed reads the upstream's default branch instead of the checkout and drops quests with a " +
				"claim branch or open PR, listing each on stderr with how long ago its PR was active.\n\n" +
				"Exits 0 whether or not a quest is blocked, 2 for a path that is no quest or other invalid arguments, such as " +
				"--json, --limit, or --unclaimed with a path, and 1 when quest check fails or for other failures.\n\n" +
				`${DOCS}/quest-log.md#prioritize-ready-work`,
		)
		.argument("[path]", "Quest to explain instead of ranking every ready quest")
		.addOption(new JsonOption(unblockedOutput, "Print the ranking as a deterministic JSON array; not with [path]"))
		.option("--limit <count>", "Maximum number of ready quests to print; not with [path]", positiveInteger("limit"))
		.option(
			"--unclaimed",
			"Leave quests with a claim branch or open PR out of the ranking, listing them on stderr; not with [path]",
		)
		.option("--remote <name>", "Remote whose upstream holds the claims", "origin")
		.action(
			async (
				path: string | undefined,
				options: { json?: boolean; limit?: number; unclaimed?: boolean; remote: string },
			) => {
				const { hosts, questBranch, size } = await import("@kixel-ai/quest-core/doc");
				const { ready } = await import("@kixel-ai/quest-core/ready");
				const { gating, unblocked } = await import("@kixel-ai/quest-core/unblocked");
				const { checkout, load, snapshot } = await import("../quest/tree");
				const { today, treeHelpers } = await import("./tree");
				const { explain, find, validate } = treeHelpers(cli);
				if (path !== undefined) {
					if (options.json || options.limit !== undefined || options.unclaimed) {
						throw new UsageError("--json, --limit, and --unclaimed apply to the ranking; omit the path");
					}
					const docs = load(root());
					explain(docs, find(docs, path), path);
					return;
				}
				const { questWriters } = await import("../review/models");
				const output = await unblockedOutput();
				const show = (quests: RankedQuest[], docs: Doc[]) => {
					for (const gate of gating(docs, today()))
						warn(
							`${gate.path}: its waits stall ${gate.alone} blocked quest(s) alone and ${gate.jointly} jointly with other waits; settle them, or ask whether those quests' ## Required links should become ## Related`,
						);
					const shown = quests.slice(0, options.limit);
					if (options.json) {
						const byPath = new Map(docs.map((doc) => [doc.path, doc]));
						printJson(
							output,
							shown.map((quest) => {
								const doc = byPath.get(quest.path)!;
								return { ...quest, hosts: hosts(doc), size: size(doc), ...questWriters(doc) };
							}),
						);
						return;
					}
					for (const quest of shown) print(`${quest.dependents}\t${quest.path}`);
				};
				if (!options.unclaimed) {
					const tree = checkout(root(), warn);
					validate(tree);
					show(unblocked(tree.docs, today()), tree.docs);
					return;
				}
				// Readiness comes from the upstream default branch, so a stale checkout cannot offer
				// a deleted quest or one whose prerequisite has since finished.
				const { held, reach, upstreamRefs } = await import("../pr/claims");
				const { skipped } = await import("../pr/start");
				const { claimDependencies } = await forge();
				const deps = claimDependencies();
				settle(
					(async () => {
						const up = await reach(root(), options.remote, deps);
						const refs = up === null ? null : upstreamRefs(root(), up.git);
						const tree = refs === null ? checkout(root(), warn) : snapshot(root(), refs.base, warn);
						validate(tree);
						const ranked = unblocked(tree.docs, today());
						// A `--cleared` claim leaves its waits on the base until it lands, so claims on ready
						// waiting quests are read too, to offer a stale one for takeover.
						const paths = ready(tree.docs, today());
						const branches = paths.map(questBranch);
						const holdings = up === null ? [] : (await held(root(), up, branches, deps, refs?.branches)).claims;
						return { ranked, paths, holdings, docs: tree.docs };
					})(),
					(result) => {
						const byBranch = new Map(result.holdings.map((claim) => [claim.branch, claim]));
						for (const line of skipped(result.paths, result.holdings, Date.now())) warn(line);
						show(
							result.ranked.filter((quest) => !byBranch.has(questBranch(quest.path))),
							result.docs,
						);
					},
				);
			},
		);
}
