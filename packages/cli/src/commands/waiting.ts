// `quest waiting`: what waits on the maintainer or an outside party.

import { s } from "@kixel-ai/quest-protocol/schema";
import { positiveInteger } from "./arguments";
import { type Cli, DOCS, JsonOption } from "./cli";

/** What `quest waiting --json` prints: each entry, with its `## Hosts` when it is a quest. */
const waitingOutput = async () => {
	const { hostsNamed } = await import("@kixel-ai/quest-core/doc");
	const { waitingQuest } = await import("@kixel-ai/quest-core/unblocked");
	return s.array(s.object({ ...waitingQuest.shape, hosts: s.optional(hostsNamed) }));
};

/** Register `quest waiting`. */
export function registerWaiting(cli: Cli): void {
	const { forge, print, printJson, program, root, settle, warn } = cli;
	program
		.command("waiting")
		.summary("List quests and draft PRs waiting on the maintainer or an outside party")
		.description(
			"List each ## Waiting item of the quests and of the open draft PRs handed back with one, the " +
				"maintainer's first, then in quest unblocked's order. An item is a decision (a Maintainer: item with " +
				"choices), an action (Maintainer (action): or (PC):), or prose.\n\n" +
				"Prints a line per item: dependents, blocked quests its quest stalls alone and jointly, ready or " +
				"blocked, the quest's path or the draft's URL, and the item. `quest schema " +
				"waiting` prints the fields of --json.\n\n" +
				"--check adds evidence that a PR, issue, quest, or date an item names has gone stale, never that its " +
				"whole condition cleared, and fails when GitHub cannot be read. Without it, unreadable drafts are " +
				"skipped with a warning.\n\n" +
				`${DOCS}/quest-log.md#find-what-waits-on-you`,
		)
		.addOption(new JsonOption(waitingOutput, "Print a deterministic JSON array"))
		.option("--maintainer", "Only items waiting on the maintainer")
		.option("--no-pc", "Skip the steps only the maintainer's computers can take, Maintainer (PC): actions")
		.option("--limit <count>", "Maximum number of entries to print", positiveInteger("limit"))
		.option("--remote <name>", "Remote whose upstream holds the draft PRs", "origin")
		.option("--check", "Check referenced PRs, issues, quest paths, and dates, adding evidence to each item")
		.action(
			async (options: {
				json?: boolean;

				maintainer?: boolean;
				pc: boolean;
				limit?: number;
				remote: string;
				check?: boolean;
			}) => {
				const { hosts } = await import("@kixel-ai/quest-core/doc");
				const { waiting } = await import("@kixel-ai/quest-core/unblocked");
				const { waitLine } = await import("@kixel-ai/quest-core/waiting");
				const { openDrafts } = await import("../pr/claims");
				const { checkedWaiting, evidenceColumn } = await import("../pr/liveness");
				const { checkout } = await import("../quest/tree");
				const { today, treeHelpers } = await import("./tree");
				const { valid } = treeHelpers(cli);
				const tree = checkout(root(), warn);
				if (!valid(tree)) return;
				const { claimDependencies } = await forge();
				const deps = claimDependencies();
				const output = await waitingOutput();
				const kept = { maintainer: options.maintainer, pc: options.pc, limit: options.limit };
				const listed = options.check
					? checkedWaiting(root(), options.remote, tree.docs, today(), Date.now(), kept, deps)
					: openDrafts(root(), options.remote, deps).then((drafts) => waiting(tree.docs, today(), { ...kept, drafts }));
				settle(listed, (found) => {
					for (const quest of found)
						for (const problem of quest.problems)
							warn(`${quest.pr}: line ${problem.line}: '## Waiting' ${problem.message}; read as prose`);
					if (options.json) {
						const byPath = new Map(tree.docs.map((doc) => [doc.path, doc]));
						printJson(
							output,
							found.map((entry) => {
								if (entry.pr !== null || entry.path === null) return entry;
								const doc = byPath.get(entry.path);
								return { ...entry, hosts: doc && hosts(doc) };
							}),
						);
						return;
					}
					for (const quest of found) {
						for (const wait of quest.waits) {
							const marker = options.check ? `${evidenceColumn(wait.evidence)}\t` : "";
							print(
								`${quest.dependents}\t${quest.gates.alone}\t${quest.gates.jointly}\t${quest.ready ? "ready" : "blocked"}\t${quest.pr ?? quest.path}\t${marker}${waitLine(wait)}`,
							);
						}
					}
				});
			},
		);
}
