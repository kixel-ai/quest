// `quest next`: the ranked next actions across PRs, quests, and waits.

import { s } from "@kixel-ai/quest-protocol/schema";
import { hostList } from "./arguments";
import { type Cli, DOCS, JsonOption } from "./cli";

/** What `quest next --json` prints: each action, ranked. */
const nextOutput = async () => s.array((await import("../pr/next/action")).nextAction);

/** Register `quest next`. */
export function registerNext(cli: Cli): void {
	const { forge, print, printJson, program, root, settle, warn } = cli;
	program
		.command("next")
		.summary("Sort every open PR, ready quest, and wait into ranked next actions")
		.description(
			"Sort the upstream's open PRs, ready quests, and waits into one action each: merge_candidate, " +
				"dispatch_iterate, dispatch_review, ask_human, dispatch_start, or wait, in that order, PRs longest idle " +
				"first. It reads live state and changes nothing. A rotate leads them, with no PR or quest, once this agent " +
				"session has compacted, its spend is runaway, or it has run the loop for 60 minutes or 25 rounds: hand the loop to a fresh session, with quest loop.\n\n" +
				"Every action gives its reasons, and under judge each gate the command cannot decide, which you settle " +
				"before acting: a merge_candidate passed only the mechanical gates.\n\n" +
				"Prints action, PR or quest, reasons, and judge per line, tab-separated. --json adds to each " +
				"dispatch_start and dispatch_iterate the size and models that run it, each with the routeCommand its session runs first; `quest schema " +
				"next` prints its fields.\n\n" +
				"--hosts probes each host at once, this one as local and the rest over SSH, and adds to every dispatch_* " +
				"action a fleet of {ranked, excluded}: the hosts that can take it, best first, and why each other cannot. It " +
				"counts each action on its first host before ranking the next. A host whose probe fails ranks last with " +
				"its error, which stderr also names, and changes no exit code.\n\n" +
				"Stderr also says when this quest is older than the latest release.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 whatever it finds, 2 for invalid arguments, " +
				"and 1 for other failures. When the default branch's quests are invalid, it reports why on stderr, prints the " +
				"PRs alone, and exits 1.\n\n" +
				`${DOCS}/pull-requests/next.md`,
		)
		.addOption(new JsonOption(nextOutput, "Print a deterministic JSON array"))
		.option("--afk", "Mark each ask_human as one /quest-afk may decide or must hold for /quest-back")
		.option("--hosts <host,...>", "Rank these hosts for each dispatch: local, or SSH destinations", hostList)
		.option("--remote <name>", "Remote whose upstream to read", "origin")
		.action(async (options: { json?: boolean; afk?: boolean; hosts?: string[]; remote: string }) => {
			const { localHost } = await import("../ci/probe");
			const { target } = await import("../pr/claims");
			const { probeFleet, rankFleet } = await import("../pr/fleet");
			const { gather, rotation } = await import("../pr/next/gather");
			const { plan } = await import("../pr/next/plan");
			const { nextLine } = await import("../pr/next/render");
			const { staleRelease } = await import("../telemetry/release");
			const { today, treeHelpers } = await import("./tree");
			const { valid } = treeHelpers(cli);
			const { claimDependencies } = await forge();
			const output = await nextOutput();
			const deps = claimDependencies();
			settle(
				(async () => {
					const release = staleRelease(process.env, fetch);
					const probing = options.hosts && probeFleet(options.hosts, process.env);
					const at = await target(root(), options.remote, deps);
					// An invalid tree starts nothing, but the PR that repairs it still has to land.
					const sound = valid(at.tree);
					const facts = await gather(
						root(),
						at.up,
						{ base: at.base, branches: at.branches, docs: sound ? at.tree.docs : [] },
						{
							afk: options.afk ?? false,
							today: today(),
							now: Date.now(),
							rotation: rotation(process.env, root()),
							host: localHost(process.env),
						},
						{ ...deps, env: process.env, fetch },
					);
					const actions = plan(facts);
					const stale = await release;
					if (stale !== null) warn(stale);
					if (probing === undefined) return { sound, actions };
					const probes = await probing;
					for (const { host, error } of probes) if (error !== null) warn(`${host}: ${error}`);
					return { sound, actions: rankFleet(actions, probes) };
				})(),
				({ sound, actions }) => {
					if (options.json) printJson(output, actions);
					else for (const item of actions) print(nextLine(item));
					return sound ? 0 : 1;
				},
			);
		});
}
