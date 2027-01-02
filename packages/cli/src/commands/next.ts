import { s } from "@kixel-ai/quest-protocol/schema";
import { Option } from "commander";
import type { Target } from "../pr/claims";
import { hostList, instant } from "./arguments";
import { type Cli, DOCS, JsonOption, PR_ARGUMENT, UsageError } from "./cli";

/** Register `quest next`. */
export function registerNext(cli: Cli): void {
	const { fail, outputs, print, printJson, program, root, settle, warn } = cli;
	outputs.set("next --apply", async () => (await import("../pr/next/apply")).applyOutput);

	program
		.command("next")
		.summary("Sort every open PR, ready quest, and wait, or the PRs given, into ranked next actions")
		.description(
			"Sort the upstream's open PRs, ready quests, and waits into one action each: merge_candidate, " +
				"dispatch_iterate, dispatch_review, decide, ask_human, dispatch_start, or wait, in that order, PRs longest idle " +
				"first. Read-only unless given --apply.\n\n" +
				"Given PRs of the upstream, it reads those alone, against the same quests, and lists only their actions, each " +
				"with the PR's full quest pr status in --json. A PR no longer open gets none, as stderr says.\n\n" +
				"Every action gives its reasons, and under judge each gate the command cannot decide, which you settle " +
				"before acting: a merge_candidate passed only the mechanical gates.\n\n" +
				"Prints action, PR or quest, reasons, and judge per line, tab-separated. --json adds to each " +
				"dispatch_* action the size and models that run it, each with the routeCommand its session runs first; `quest schema " +
				"next` prints its fields. Without --apply, stale_blocked_draft names the quest pr park command to run (treat a refusal " +
				"as ask_human), dispatch_start's cleared means start with --cleared once verified, and localHostMismatch means this " +
				"host cannot run it.\n\n" +
				"--hosts probes each host at once, this one as local and the rest over SSH, and adds to every dispatch_* " +
				"action a fleet of {ranked, excluded}: the hosts that can take it, best first, and why each other cannot. Hosts " +
				"with room rank first, then by the best model they run, then in the order given. It counts each dispatch on its " +
				"first host, or with --apply on the host that admits it. A host whose probe fails ranks last with " +
				"its error, which stderr also names.\n\n" +
				"--review-hosts ranks reviews on hosts of their own, whatever platform the quest's ## Hosts names. A host marked " +
				"readOnly may only run quest review on the PR from a clean base, never edit, build, or run checks; its findings " +
				"come back as a dispatch_iterate on --hosts. Reviews with needsEdits stay on --hosts, since they must edit the PR " +
				"or answer findings. Without --hosts or --apply, only reviews get a fleet.\n\n" +
				"--apply runs one round on the whole upstream, printing JSON. It fast-forwards the clean default branch (--no-ff in " +
				"a linked worktree or dirty checkout), skips targets in the loop checkpoint's delegates, lands and parks eligible PRs " +
				"(turning park refusals into ask_human), and admits dispatches without starting them (valid for 5 minutes; skipped " +
				"items recur). It leaves judge gates, caused_by/conventional_title/landing_stopped iterates, and quest-import/* and " +
				"quest-plan/* merge candidates in remaining[]. --exclude skips the PRs another loop owns. Exits 3 for another loop " +
				"owner and 1 on partial failure. See quest schema next --apply.\n\n" +
				"--back prints what /quest-back goes over instead: the PRs an AFK (unsure) decision holds, those that wait " +
				"only for a merge pick, every other question for the user, and the merged PRs that record AFK: " +
				"decisions, each line led by afk-unsure, held-ready, blocker, or merged-afk.\n\n" +
				"Stderr also says when this quest is older than the latest release.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 on success, 2 for invalid arguments, " +
				"and 1 for other failures. When the default branch's quests are invalid, it reports why on stderr, prints the " +
				"PRs alone, and exits 1; with --json stderr gives them as an error of category domain_finding.\n\n" +
				`${DOCS}/pull-requests.md#plan-the-next-actions`,
		)
		.argument("[pr...]", `Sort only these: ${PR_ARGUMENT}`)
		.addOption(new JsonOption(loadNextOutput, "Print a deterministic JSON array, or with --back an object"))
		.addOption(
			new Option("--apply", "Apply mechanical actions and print JSON (--hosts defaults to local)").conflicts("back"),
		)
		.option("--no-ff", "With --apply, skip updating the checkout")
		.addOption(
			new Option(
				"--exclude <pr|branch-glob,...>",
				"With --apply, leave these PRs alone: numbers, URLs, or head branches, where * matches any characters and ? one " +
					"(repeatable)",
			).argParser((value: string, earlier: string[] | undefined) => [...(earlier ?? []), value]),
		)
		.option("--afk", "Mark each ask_human as one /quest-afk may decide or must hold for /quest-back")
		.addOption(
			new Option(
				"--hosts <host,...>",
				"Rank these hosts for each dispatch, preferred first: local, or SSH destinations",
			).argParser(hostList),
		)
		.addOption(
			new Option(
				"--review-hosts <host,...>",
				"Rank these hosts for reviews, read-only where --hosts could not build (default: --hosts)",
			).argParser(hostList),
		)
		.addOption(new Option("--back", "Print only what /quest-back goes over").conflicts(["hosts", "reviewHosts"]))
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
					apply?: boolean;
					exclude?: string[];
					ff: boolean;
					hosts?: string[];
					reviewHosts?: string[];
					back?: boolean;
					since?: number;
					remote: string;
				},
			) => {
				if (options.exclude && !options.apply) throw new UsageError("--exclude needs --apply");
				const exclude = options.exclude && (await import("../pr/next/exclude")).parseExclude(options.exclude);
				const { claimDependencies, pulls } = await cli.forge();

				const { localHost } = await import("../ci/probe");
				const { back, mergedAfk } = await import("../pr/back");
				const { target } = await import("../pr/claims");
				const { admitHost, probeFleet, rankFleet } = await import("../pr/fleet");
				const { gather } = await import("../pr/next/gather");
				const { plan } = await import("../pr/next/plan");
				const { nextLine } = await import("../pr/next/render");
				const { staleRelease } = await import("../telemetry/release");

				const { treeHelpers, InvalidTree, today } = await import("./tree");
				const { validate } = treeHelpers(cli);

				if (options.since !== undefined && !options.back) throw new UsageError("--since needs --back");
				if (options.back && values.length > 0) throw new UsageError("--back goes over every PR, so it takes none");
				if (options.apply && values.length > 0) throw new UsageError("--apply takes no PR arguments");
				if (!options.ff && !options.apply) throw new UsageError("--no-ff needs --apply");
				const deps = claimDependencies();
				const upstream = () => target(root(), options.remote, deps);
				const read = async (at: Target) => {
					const release = staleRelease(process.env, fetch);
					const hosts = options.hosts ?? (options.apply ? ["local"] : []);
					const pools = options.reviewHosts ? { hosts, reviewHosts: options.reviewHosts } : null;
					// A host in both pools is probed once.
					const probing = probeFleet([...new Set([...hosts, ...(options.reviewHosts ?? [])])], process.env);
					const only = await pulls(values);
					// An invalid tree starts nothing, but the PR that repairs it still has to land, and a named PR keeps its quest.
					let invalid: InstanceType<typeof InvalidTree> | null = null;
					try {
						validate(at.tree);
					} catch (error) {
						if (options.apply || !(error instanceof InvalidTree)) throw error;
						invalid = error;
					}
					const facts = await gather(
						root(),
						at.up,
						{ base: at.base, branches: at.branches, docs: invalid === null || values.length > 0 ? at.tree.docs : [] },
						{
							afk: options.afk ?? false,
							today: today(),
							now: Date.now(),
							host: localHost(process.env),
							only: values.length > 0 ? only : null,
						},
						{ ...deps, env: process.env, fetch },
					);
					if (pools !== null && !facts.push)
						throw new UsageError(
							"--review-hosts needs write access to the upstream: a review of your own PR records its pass in the PR body",
						);
					const actions = plan(facts);
					const stale = await release;
					if (stale !== null) warn(stale);
					const probes = await probing;
					for (const { host, error } of probes) if (error !== null) warn(`${host}: ${error}`);
					return { invalid, facts, probes, actions, pools };
				};
				if (options.apply) {
					const { Refusal } = await import("@kixel-ai/quest-core/errors");
					const { applyNext, applyOutput } = await import("../pr/next/apply");
					const { landHead } = await import("./pr/land");
					const { parkDraft } = await import("./pr/park");
					return settle(
						applyNext(
							root(),
							{ ff: options.ff, afk: options.afk, exclude },
							{
								target: upstream,
								read: async (at) => {
									const { facts, ...rest } = await read(at);
									return { ...rest, branches: new Map(facts.pulls.map(({ sweep, pull }) => [sweep.url, pull.branch])) };
								},
								land: (pr, head) => landHead(cli, pr, head, { unattended: true }),
								park: (pr) => parkDraft(cli, pr, options.remote),
								admit: (at) => admitHost(at, process.env),
							},
						),
						(report) => {
							printJson(applyOutput, report);
							const conflict = report.errors.find(({ stage, code }) => stage === "loop" && code === "refused");
							if (conflict) {
								return fail(new Refusal(conflict.message), "see stdout for the full round");
							}
							if (report.errors.length)
								return fail(new Error(report.errors[0]!.message), "see stdout for the full round");
						},
					);
				}
				settle(
					(async () => {
						const at = await upstream();
						const { invalid, facts, actions, probes, pools } = await read(at);
						if (options.back) {
							const { repository } = at.up.github!;
							const merged = await mergedAfk(await deps.reader(repository), repository, options.since ?? null);
							const undecided = facts.pulls
								.filter(({ sweep, status }) => (status?.afkUnsure ?? sweep.afkUnsure ?? 0) > 0)
								.map(({ sweep }) => sweep.url);
							return { invalid, actions: back(actions, new Set(undecided), merged) };
						}
						return { invalid, actions: probes.length ? rankFleet(actions, probes, pools) : actions };
					})(),
					async ({ invalid, actions }) => {
						if (options.json) printJson(await loadNextOutput(), actions);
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

const loadNextOutput = async () =>
	s.union(s.array((await import("../pr/next/action")).nextAction), (await import("../pr/back")).backOutput);
