// `quest next`: the ranked next actions across PRs, quests, and waits.

import { s } from "@kixel-ai/quest-protocol/schema";
import { Option } from "commander";
import { hostList, instant } from "./arguments";
import { type Cli, DOCS, JsonOption, PR_ARGUMENT, UsageError } from "./cli";

/** What `quest next --json` prints: each action, ranked. */
const nextOutput = async () =>
	s.union(s.array((await import("../pr/next/action")).nextAction), (await import("../pr/back")).backOutput);

/** Register `quest next`. */
export function registerNext(cli: Cli): void {
	const { fail, forge, print, printJson, program, root, settle, warn } = cli;
	program
		.command("next")
		.summary("Sort every open PR, ready quest, and wait, or the PRs given, into ranked next actions")
		.description(
			"Sort the upstream's open PRs, ready quests, and waits into one action each: merge_candidate, " +
				"dispatch_iterate, dispatch_review, ask_human, dispatch_start, or wait, in that order, PRs longest idle " +
				"first. It reads live state and changes nothing.\n\n" +
				"Given PRs of the upstream, it reads those alone, against the same quests, and lists only their actions, each " +
				"with the PR's full quest status in --json. A PR no longer open gets none, as stderr says.\n\n" +
				"Every action gives its reasons, and under judge each gate the command cannot decide, which you settle " +
				"before acting: a merge_candidate passed only the mechanical gates.\n\n" +
				"Prints action, PR or quest, reasons, and judge per line, tab-separated. --json adds to each " +
				"dispatch_start and dispatch_iterate the size and models that run it, each with the routeCommand its session runs first; `quest schema " +
				"next` prints its fields.\n\n" +
				"--hosts probes each host at once, this one as local and the rest over SSH, and adds to every dispatch_* " +
				"action a fleet of {ranked, excluded}: the hosts that can take it, best first, and why each other cannot. Hosts " +
				"with room rank first, then by the best model they run, then in the order given. It counts each action on its " +
				"first host before ranking the next, so a batch fills one host before the next. A host whose probe fails ranks last with " +
				"its error, which stderr also names, and changes no exit code.\n\n" +
				"--back prints what /quest-back goes over instead: the PRs an AFK (unsure) decision holds, those that wait " +
				"only for a merge pick, every other question for the user, and the merged PRs that record AFK: " +
				"decisions, each line led by afk-unsure, held-ready, blocker, or merged-afk.\n\n" +
				"Starts past the default branch's caps on unfinished work, quest.toml's [repo] max_waiting_prs (5 unless " +
				"set) and max_open_drafts (15 unless set), print as wait with wip_capped; --no-wip-cap lists them all.\n\n" +
				"Stderr also says when this quest is older than the latest release.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 whatever it finds, 2 for invalid arguments, " +
				"and 1 for other failures. When the default branch's quests are invalid, it reports why on stderr, prints the " +
				"PRs alone, and exits 1; with --json stderr gives them as an error of category domain_finding.\n\n" +
				`${DOCS}/pull-requests/next.md`,
		)
		.argument("[pr...]", `Sort only these: ${PR_ARGUMENT}`)
		.addOption(new JsonOption(nextOutput, "Print a deterministic JSON array, or with --back an object"))
		.option("--afk", "Mark each ask_human as one /quest-afk may decide or must hold for /quest-back")
		.addOption(
			new Option(
				"--hosts <host,...>",
				"Rank these hosts for each dispatch, preferred first: local, or SSH destinations",
			).argParser(hostList),
		)
		.option("--no-wip-cap", "List every ready start, however many PRs wait on the maintainer or are drafts")
		.addOption(new Option("--back", "Print only what /quest-back goes over").conflicts("hosts"))
		.option(
			"--since <time>",
			"With --back, when /quest-afk started, in ISO 8601 (default: the 100 last updated PRs)",
			instant,
		)
		.option("--remote <name>", "Remote whose upstream to read", "origin")
		.action(
			async (
				values: string[],
				options: {
					json?: boolean;
					afk?: boolean;
					hosts?: string[];
					back?: boolean;
					since?: number;
					wipCap: boolean;
					remote: string;
				},
			) => {
				if (options.since !== undefined && !options.back) throw new UsageError("--since needs --back");
				if (options.back && values.length > 0) throw new UsageError("--back goes over every PR, so it takes none");
				const { localHost } = await import("../ci/probe");
				const { target } = await import("../pr/claims");
				const { probeFleet, rankFleet } = await import("../pr/fleet");
				const { gather } = await import("../pr/next/gather");
				const { plan } = await import("../pr/next/plan");
				const { nextLine } = await import("../pr/next/render");
				const { staleRelease } = await import("../telemetry/release");
				const { InvalidTree, today, treeHelpers } = await import("./tree");
				const { validate } = treeHelpers(cli);
				const { claimDependencies, pulls } = await forge();
				const output = await nextOutput();
				const { back, mergedAfk } = await import("../pr/back");
				const deps = claimDependencies();
				settle(
					(async () => {
						const release = staleRelease(process.env, fetch);
						const probing = options.hosts && probeFleet(options.hosts, process.env);
						const [at, only] = await Promise.all([target(root(), options.remote, deps), pulls(values)]);
						// An invalid tree starts nothing, but the PR that repairs it still has to land, and a named PR keeps its quest.
						let invalid: InstanceType<typeof InvalidTree> | null = null;
						try {
							validate(at.tree);
						} catch (error) {
							if (!(error instanceof InvalidTree)) throw error;
							invalid = error;
						}
						const facts = await gather(
							root(),
							at.up,
							{ base: at.base, branches: at.branches, docs: invalid === null || values.length > 0 ? at.tree.docs : [] },
							{
								afk: options.afk ?? false,
								wipCap: options.wipCap,
								today: today(),
								now: Date.now(),
								host: localHost(process.env),
								only: values.length > 0 ? only : null,
							},
							{ ...deps, env: process.env, fetch },
						);
						const actions = plan(facts);
						const stale = await release;
						if (stale !== null) warn(stale);
						if (options.back) {
							const { repository } = at.up.github!;
							const merged = await mergedAfk(await deps.reader(repository), repository, options.since ?? null);
							const undecided = facts.pulls
								.filter(({ sweep, status }) => (status?.afkUnsure ?? sweep.afkUnsure ?? 0) > 0)
								.map(({ sweep }) => sweep.url);
							return { invalid, actions: back(actions, new Set(undecided), merged) };
						}
						if (probing === undefined) return { invalid, actions };
						const probes = await probing;
						for (const { host, error } of probes) if (error !== null) warn(`${host}: ${error}`);
						return { invalid, actions: rankFleet(actions, probes) };
					})(),
					({ invalid, actions }) => {
						if (options.json) printJson(output, actions);
						else if (Array.isArray(actions)) for (const item of actions) print(nextLine(item));
						else {
							for (const item of actions.afkUnsure) print(`afk-unsure\t${nextLine(item)}`);
							for (const item of actions.heldReady) print(`held-ready\t${nextLine(item)}`);
							for (const item of actions.blockers) print(`blocker\t${nextLine(item)}`);
							for (const { pr, decisions } of actions.mergedAfk) print(`merged-afk\t${pr}\t${decisions.join(" | ")}`);
						}
						if (invalid !== null)
							return fail(
								invalid,
								options.back
									? "stdout lists what the PRs hold, without the quests'"
									: "stdout lists the PRs' actions, without the quests'",
							);
					},
				);
			},
		);
}
