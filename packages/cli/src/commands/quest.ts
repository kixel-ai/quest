// The commands that read, claim, and edit the quest tree.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	type Doc,
	hostMismatch,
	hosts,
	hostsNamed,
	QUEST_ROLES,
	questBranch,
	SIZES,
	size,
	treeIndex,
} from "@kixel-ai/quest-core/doc";
import { InputError, Refusal } from "@kixel-ai/quest-core/forge";
import { type Blocker, blockers, label, lookup, ready, renderBlocker } from "@kixel-ai/quest-core/ready";
import { ARMS } from "@kixel-ai/quest-core/record";
import { check, formatFinding } from "@kixel-ai/quest-core/rules";
import {
	gating,
	type RankedQuest,
	rankedQuest,
	unblocked,
	waiting,
	waitingQuest,
} from "@kixel-ai/quest-core/unblocked";
import { onMaintainer, standingWaits, waitLine, waits } from "@kixel-ai/quest-core/waiting";
import { s } from "@kixel-ai/quest-protocol/schema";
import { Option } from "commander";
import { localHost } from "../ci/probe";
import { manifestProblems } from "../ci/test";
import { back, backOutput, mergedAfk } from "../pr/back";
import { held, openDrafts, reach, target, upstreamRefs } from "../pr/claims";
import { hostList, probeFleet, rankFleet } from "../pr/fleet";
import { parsePull } from "../pr/github";
import { checkTree, PREEXISTING } from "../pr/landed";
import { checkedWaiting, evidenceColumn, orphanIssues } from "../pr/liveness";
import { clearLoop, currentSession, loopOutput, parseLoop, readLoop, saveLoop, takeLoop } from "../pr/loop";
import { nextAction } from "../pr/next/action";
import { gather } from "../pr/next/gather";
import { plan } from "../pr/next/plan";
import { nextLine } from "../pr/next/render";
import { abortQuest, notUpstream, skipped, startQuest } from "../pr/start";
import { fixQuests, moveQuests, type Report, removeQuest } from "../quest/move";
import { type ResolveOptions, resolveStatus } from "../quest/resolve";
import { checkoutRoot } from "../quest/rules";
import { referenced, referenceFindings, stubFindings } from "../quest/setup";
import { checkout, collect, load, type Snapshot, snapshot, under } from "../quest/tree";
import { model, questWriters } from "../review/models";
import { noteBranch } from "../review/routing";
import { staleRelease } from "../telemetry/release";
import { instant, positiveInteger, withinRoot } from "./arguments";
import { type Cli, DOCS, JsonOption, PR_ARGUMENT, UsageError } from "./cli";
import { InvalidTree } from "./failure";

/** The local calendar date as `## Scheduled` writes it, `YYYY-MM-DD`. */
const today = () => {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

/** `doc`'s own `## Waiting` items, then each epic above it holding some, nearest first, with its items under it. */
const waitBlockers = (docs: Doc[], doc: Doc): Blocker[] => {
	const items = (d: Doc): Blocker[] =>
		waits(d).map((wait) => ({ path: null, text: `Waiting: ${waitLine(wait)}`, blockers: [] }));
	const epics = treeIndex(docs)
		.ancestors(doc.path)
		.map((epic) => ({ path: epic.path, text: epic.path, blockers: items(epic) }))
		.filter((epic) => epic.blockers.length > 0);
	return [...items(doc), ...epics];
};

/** Changes on stdout; mentions and check findings on stderr, which fail the command. */
const report =
	({ print, warn }: Cli) =>
	(result: Report): number => {
		for (const line of result.changes) print(line);
		for (const line of result.warnings) warn(line);
		for (const line of result.findings) warn(line);
		return result.findings.length > 0 ? 1 : 0;
	};

/** What the quest commands read of the tree. */
function treeHelpers(cli: Cli) {
	const { print, root, warn } = cli;
	/** The quest document `path` names, as the tree writes it, as the shell completes it, or as a filesystem path. */
	const locate = (docs: Doc[], path: string): Doc | null => {
		const inside = withinRoot(root(), path);
		return lookup(docs, path) ?? (inside === null ? null : lookup(docs, inside));
	};

	/** Like `locate`, failing when `path` names no quest. */
	const find = (docs: Doc[], path: string): Doc => {
		const doc = locate(docs, path);
		if (doc === null) throw new InputError(`${path} is not a quest document under ${under(root(), "quest")}`);
		return doc;
	};

	/** Fail with what `quest check` finds in the tree, if anything. */
	const validate = ({ docs, exists }: Snapshot): void => {
		const findings = check(docs, exists);
		if (findings.length > 0) throw new InvalidTree(findings.map(formatFinding));
	};

	/** Print what blocks `doc`, its `## Waiting` items and its epics' included, with advice on stderr. */
	const explain = (docs: Doc[], doc: Doc, path: string) => {
		const found = [...blockers(docs, doc, today()), ...waitBlockers(docs, doc)];
		for (const blocker of found) {
			for (const line of renderBlocker(blocker)) print(line);
			warn(`blocked by ${label(blocker)}`);
		}
		if (found.length > 0 && blockers(docs, doc, today()).length === 0) {
			// Only waits remain: settling them, not splitting the plan, is what lets it start.
			const outside = standingWaits(docs, doc).every((wait) => !onMaintainer(wait));
			warn(
				outside
					? `${path} is waiting on outside parties; once you verify each wait has cleared, claim it with \`quest start --cleared\`, or delete the cleared items on the default branch`
					: `${path} is waiting on the maintainer; settle each Maintainer item and delete it from '## Waiting' on the default branch before starting it`,
			);
		} else if (found.length > 0) {
			// Blocked is not a verdict on the whole plan: the piece of it that
			// does not need the blocker is split into its own quest.
			warn(
				`${path} is blocked; split any independently landable piece into its own quest (\`quest guide\`, Creation) rather than starting this one as it stands`,
			);
		}
	};

	return { locate, find, validate, explain };
}

interface CheckOptions {
	base?: string;
	branch?: string;
	fix?: boolean;
	issues?: boolean;
	remote?: string;
	stubs: boolean;
}

/** Register `quest check`. */
export function registerCheck(cli: Cli): void {
	const { claimDependencies, outcome, print, program, root, settle, warn } = cli;
	program
		.command("check")
		.summary("Report every structural mistake in the tree; exit non-zero if any")
		.description(
			"Report every structural mistake in the tree, the skill stubs, and quest.toml.\n\n" +
				"--base fails only on findings introduced since HEAD's merge base with <ref>, printing older ones as " +
				"warnings, and also checks that a PR from a quest's branch deletes or edits that quest and adds none; " +
				"fetch <ref> first, since a stale base misjudges them all. --fix first drops links to finished quests, as " +
				"after merging the base, and repairs misleveled section headings, printing M for each document it " +
				"edits and leaving the edits unstaged.\n\n" +
				"--issues also reads GitHub for open issues labeled quest that no quest here mentions, and prints each one's " +
				"URL, the PRs it links with their state, and title, tab-separated. It changes nothing, and what it lists fails " +
				"no check. Fast-forward the checkout first.\n\n" +
				"Prints the document count when nothing fails, and each finding on stderr. Exits 0 when the tree is " +
				"sound or --base finds only older mistakes, 1 on any other finding or failure, and 2 for invalid " +
				"arguments.\n\n" +
				`${DOCS}/quest-log.md#check-a-quests-pr`,
		)
		.option(
			"--base <ref>",
			"Fail only on findings introduced since this ref, and check that a quest branch deletes or edits its quest and adds none",
		)
		.option("--branch <name>", "The PR's head branch, when it differs from the current branch (needs --base)")
		.option("--no-stubs", "Skip skill stub validation, and skip the quest.toml check")
		.option(
			"--fix",
			"First drop links to finished quests and repair misleveled section headings, leaving the edits unstaged",
		)
		.option("--issues", "Also list the upstream's open issues labeled quest that no quest mentions")
		.option("--remote <name>", "Remote whose upstream holds the issues (needs --issues)")
		.action((options: CheckOptions) => {
			if (options.branch !== undefined && options.base === undefined) {
				throw new UsageError("--branch requires --base");
			}
			if (options.remote !== undefined && !options.issues) throw new UsageError("--remote requires --issues");
			if (options.fix) {
				for (const line of fixQuests(root())) print(line);
			}
			// A tree nested in another checkout, such as an example, has no stubs or quest.toml of its own.
			// quest.toml applies at any checkout's root, as quest pr land checks it, and outside any checkout, such as a
			// flake's source in the Nix store.
			const own = existsSync(join(resolve(root()), ".git"));
			const manifest = checkoutRoot(resolve(root())) === resolve(root());
			const { introduced, existing } = checkTree(
				root(),
				warn,
				({ checkout, read }) => [
					// Only a tree that uses Quest has stubs, which the merge base may not yet.
					...(options.stubs && own && referenced(checkout) ? stubFindings(checkout) : []),
					...(options.stubs && manifest ? manifestProblems(read) : []),
					...(options.stubs && manifest ? referenceFindings(checkout) : []),
				],
				options,
			);
			for (const finding of existing) warn(`${PREEXISTING} ${options.base}: ${finding}`);
			for (const finding of introduced) warn(finding);
			if (introduced.length > 0) outcome.code = 1;
			else {
				const count = collect(root()).length;
				print(`quest: ${count} documents ${existing.length > 0 ? `add no findings since ${options.base}` : "ok"}`);
			}
			if (!options.issues) return;
			const { code } = outcome;
			const quests = collect(root()).map((path) => readFileSync(under(root(), path), "utf8"));
			settle(orphanIssues(root(), options.remote ?? "origin", quests, claimDependencies()), (orphans) => {
				for (const { url, links, title } of orphans) {
					const shown = links.map(({ kind, detail }) => `${kind} ${detail}`).join(", ");
					print(`${url}\t${shown}\t${title.replace(/\p{Cc}/gu, " ")}`);
				}
				return code;
			});
		});
}

/** What `quest unblocked --json` prints: each ready quest, and the entries that run it, ranked. */
const unblockedOutput = s.array(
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

/** What `quest waiting --json` prints: each entry, with its `## Hosts` when it is a quest. */
const waitingOutput = s.array(s.object({ ...waitingQuest.shape, hosts: s.optional(hostsNamed) }));

const nextOutput = s.union(s.array(nextAction), backOutput);

/** Register `quest unblocked`. */
export function registerUnblocked(cli: Cli): void {
	const { claimDependencies, print, printJson, program, root, settle, warn } = cli;
	const { explain, find, validate } = treeHelpers(cli);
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
			(path: string | undefined, options: { json?: boolean; limit?: number; unclaimed?: boolean; remote: string }) => {
				if (path !== undefined) {
					if (options.json || options.limit !== undefined || options.unclaimed) {
						throw new UsageError("--json, --limit, and --unclaimed apply to the ranking; omit the path");
					}
					const docs = load(root());
					explain(docs, find(docs, path), path);
					return;
				}
				const show = (quests: RankedQuest[], docs: Doc[]) => {
					for (const gate of gating(docs, today()))
						warn(
							`${gate.path}: its waits stall ${gate.alone} blocked quest(s) alone and ${gate.jointly} jointly with other waits; settle them, or ask whether those quests' ## Required links should become ## Related`,
						);
					const shown = quests.slice(0, options.limit);
					if (options.json) {
						const byPath = new Map(docs.map((doc) => [doc.path, doc]));
						printJson(
							unblockedOutput,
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

/** Register `quest waiting`. */
export function registerWaiting(cli: Cli): void {
	const { claimDependencies, print, printJson, program, root, settle, warn } = cli;
	const { validate } = treeHelpers(cli);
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
			(options: {
				json?: boolean;
				maintainer?: boolean;
				pc: boolean;
				limit?: number;
				remote: string;
				check?: boolean;
			}) => {
				const tree = checkout(root(), warn);
				validate(tree);
				const deps = claimDependencies();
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
							waitingOutput,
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

/** Register `quest next`. */
export function registerNext(cli: Cli): void {
	const { claimDependencies, fail, print, printJson, program, pulls, root, settle, warn } = cli;
	const { validate } = treeHelpers(cli);
	program
		.command("next")
		.summary("Sort every open PR, ready quest, and wait, or the PRs given, into ranked next actions")
		.description(
			"Sort the upstream's open PRs, ready quests, and waits into one action each: merge_candidate, " +
				"dispatch_iterate, dispatch_review, ask_human, dispatch_start, or wait, in that order, PRs longest idle " +
				"first. It reads live state and changes nothing.\n\n" +
				"Given PRs of the upstream, it reads those alone, against the same quests, and lists only their actions, each " +
				"with the PR's full quest pr status in --json. A PR no longer open gets none, as stderr says.\n\n" +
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
				`${DOCS}/pull-requests.md#plan-the-next-actions`,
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
			(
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
				const deps = claimDependencies();
				settle(
					(async () => {
						const release = staleRelease(process.env, fetch);
						const probing = options.hosts && probeFleet(options.hosts, process.env);
						const [at, only] = await Promise.all([target(root(), options.remote, deps), pulls(values)]);
						// An invalid tree starts nothing, but the PR that repairs it still has to land, and a named PR keeps its quest.
						let invalid: InvalidTree | null = null;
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
						if (options.json) printJson(nextOutput, actions);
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

/** Register `quest loop`. */
export function registerLoop(cli: Cli): void {
	const { outputs, print, program, root, settle } = cli;
	outputs.set("loop", loopOutput);
	program
		.command("loop")
		.summary("Keep a coordinator's state for a compacted or fresh session to continue")
		.description(
			"Print the checkpoint of this clone's coordinator loop as JSON, or null without one. It is kept in " +
				".git/quest/loop.json, which every worktree shares, and `quest schema loop` prints its fields.\n\n" +
				"--save replaces it with the object on stdin, which has exactly these fields: command (the loop skill now in effect, " +
				'such as "/quest-yolo m0" or, once winding down, "/quest-finish", without afk), delegates (running threads, as {thread, environment, target}, environment null when ' +
				"local), decisions (strings awaiting the user), picks (URLs of PRs whose merge pick stands), afk (when " +
				"/quest-afk started, or null), and retries (consecutive failures by PR or quest).\n\n" +
				"The session that first saves owns the loop until it clears it or its process is proven ended. --save " +
				"--hand-off leaves the loop for the next --take, which makes that session the owner and prints the " +
				"state; the session it replaces can then save no more. Take it only when handed over.\n\n" +
				"Exits 0 when done, 3 when the loop is another session's or there is none to take, 2 for invalid " +
				"arguments or state, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#hand-a-loop-to-a-fresh-session`,
		)
		.addOption(new Option("--save", "Replace the state with the JSON on stdin").conflicts(["take", "clear"]))
		.option("--hand-off", "With --save, leave the loop for a fresh session to --take")
		.addOption(new Option("--take", "Continue another session's loop as this one").conflicts("clear"))
		.option("--clear", "Delete the state of a loop that ended")
		.action((options: { save?: boolean; handOff?: boolean; take?: boolean; clear?: boolean }) => {
			if (options.handOff && !options.save) throw new UsageError("--hand-off needs --save");
			settle(
				(async () => {
					if (!options.save && !options.take && !options.clear) return readLoop(root());
					const session = currentSession();
					if (session === null)
						throw new InputError("only an agent session can own the loop, and this command runs under none");
					if (options.take) return takeLoop(root(), session);
					if (options.save)
						await saveLoop(root(), session, parseLoop(readFileSync(0, "utf8")), { handOff: options.handOff });
					else await clearLoop(root(), session);
					return undefined;
				})(),
				(kept) => {
					if (kept !== undefined) print(JSON.stringify(kept, null, 2));
				},
			);
		});
}

/** Register `quest start`. */
export function registerStart(cli: Cli): void {
	const { claimDependencies, print, program, record, root, settle, warn } = cli;
	const { explain, find, locate, validate } = treeHelpers(cli);
	program
		.command("start")
		.summary("Claim a ready quest with a draft PR, or abort that claim")
		.description(
			"Claim a ready quest: push an empty commit on the upstream default branch to the quest's branch (its " +
				"path without .md), open a draft PR from it, and print the PR's URL. Off GitHub it only pushes, and " +
				"prints the branch.\n\n" +
				"A checkout on the default branch stays there, and a second line prints the worktree to work in, new " +
				"under .worktrees/ unless one has the branch. Any other checkout switches to the claim, keeping " +
				"uncommitted changes and leaving unlanded commits in place; when another worktree has the branch, " +
				"the second line prints that one.\n\n" +
				"Readiness comes from the upstream default branch, not the checkout. It refuses a quest that is " +
				"blocked, waiting, or held by a branch or open PR, and a branch name git cannot create beside " +
				"another; the refusal names what is in the way. It also refuses a quest whose ## Hosts, or an epic's above " +
				"it, this host does not meet. A quest quest pr park parked starts from its kept commits. A fork claims on the project it forked when that " +
				"keeps quests, pushing to itself and opening the PR upstream.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 when done, 3 when refused, 2 for invalid " +
				"arguments, and 1 for other failures.\n\n" +
				`${DOCS}/quest-log.md#claim-a-quest`,
		)
		.argument("<quest>", "Quest to claim, as /quest/..., quest/..., or a filesystem path")
		.option("--abort", "Give up the claim instead: delete the branch and close its PR, only while no work is on it")
		.option(
			"--cleared",
			"Claim a waiting quest once you verified every outside wait on it and its epics cleared; Maintainer items still refuse",
		)
		.option("--force", "Claim it even though this host does not meet its ## Hosts")
		.option("--remote <name>", "Remote to push the claim to", "origin")
		.option(
			"--base <branch>",
			"Upstream branch to build the claim on and open its PR against, instead of the default branch",
		)
		.action(
			(
				path: string,
				options: { abort?: boolean; cleared?: boolean; force?: boolean; remote: string; base?: string },
			) => {
				const onto = options.base ?? null;
				const deps = claimDependencies();
				if (options.abort) {
					settle(
						(async () => {
							// A backport quest may be missing from a checkout on the release branch; the default branch names it.
							const at = await target(root(), options.remote, deps);
							const doc = locate(at.tree.docs, path) ?? find(load(root()), path);
							return abortQuest(root(), doc.path, options.remote, deps, onto);
						})(),
						(released) => {
							print(`deleted ${released.branch}`);
							for (const url of released.closed) print(`closed ${url}`);
						},
					);
					return;
				}
				settle(
					(async () => {
						// Readiness comes from the upstream default branch the claim builds on, not the checkout.
						const at = await target(root(), options.remote, deps, onto);
						const doc = locate(at.tree.docs, path);
						if (doc === null) throw notUpstream(find(load(root()), path).path);
						// A malformed tree can hide a blocker, as a misspelled `## Required` does.
						validate(at.tree);
						if (blockers(at.tree.docs, doc, today()).length > 0) {
							explain(at.tree.docs, doc, path);
							return 3;
						}
						// `--cleared` vouches only for outside parties' waits; a Maintainer item is settled on the default branch.
						const index = treeIndex(at.tree.docs);
						const held = standingWaits(index, doc);
						if (held.length > 0 && !(options.cleared && held.every((wait) => !onMaintainer(wait)))) {
							explain(at.tree.docs, doc, path);
							return 3;
						}
						const mismatch = options.force ? null : hostMismatch(index, doc, localHost(process.env));
						if (mismatch !== null)
							throw new Refusal(
								`${doc.path} cannot start here: this host ${mismatch}; start it on a host that does, or pass --force`,
							);
						return startQuest(root(), at, doc.path, doc.title?.text ?? doc.path, deps, async (claim) => {
							noteBranch({ branch: claim.branch }, warn);
							if (claim.repositoryId === null || claim.url === null) return;
							const { owner, repo, number } = parsePull(claim.url)!;
							await record({
								repository: `${owner}/${repo}`,
								repositoryId: claim.repositoryId,
								number,
								key: claim.first,
							});
						});
					})(),
					(started) => {
						if (typeof started === "number") return started;
						print(started.url ?? started.branch);
						if (started.worktree !== null) print(started.worktree);
					},
				);
			},
		);
}

/** Register `quest mv`. */
export function registerMv(cli: Cli): void {
	const { claimDependencies, program, root, settle } = cli;
	program
		.command("mv")
		.summary("Move quests or epics and rewrite the links to them")
		.description(
			"Move quests or epic directories with git mv and rewrite every link to them under quest/. The last " +
				"path is the destination, as in git mv: an existing directory, or a single source's new name. It " +
				"checks every move first and changes nothing if one is refused, such as a milestone or a quest with " +
				"a claim branch or open PR.\n\n" +
				"Prints R for each move and M for each edited document, reports other mentions of the old paths on " +
				"stderr. Exits 0 when done, 1 if quest check fails on the staged result, 2 for a path it cannot move, and " +
				"3 for a claimed quest, a milestone, or the root.\n\n" +
				`${DOCS}/quest-log.md#move-and-delete-quests`,
		)
		.argument(
			"<paths...>",
			"Quest files or epic directories, then the destination, as /quest/..., quest/..., or filesystem paths",
		)
		.action((paths: string[]) => {
			settle(moveQuests(root(), paths, claimDependencies()), report(cli));
		});
}

/** Register `quest rm`. */
export function registerRm(cli: Cli): void {
	const { claimDependencies, program, root, settle } = cli;
	program
		.command("rm")
		.summary("Delete a quest or epic and drop the links to it")
		.description(
			"Delete a quest, or an epic with -r, with git rm, dropping the list entries that link to it and " +
				"turning other links into plain text. A milestone goes only once it is empty and unclaimed. Files " +
				"that are not tracked quests stay, named on stderr.\n\n" +
				"Prints D for each deleted quest and M for each edited document, reports other mentions on stderr, " +
				"and exits 0 when done, 1 if quest check fails on the staged result, 2 for a path it cannot delete, and 3 " +
				"for the root or a milestone that is claimed or holds quests.\n\n" +
				`${DOCS}/quest-log.md#move-and-delete-quests`,
		)
		.argument("<path>", "Quest file, or epic directory or README")
		.option("-r, --recursive", "Remove an epic with the quests under it")
		.action((path: string, options: { recursive?: boolean }) => {
			settle(removeQuest(root(), path, options.recursive ?? false, claimDependencies()), report(cli));
		});
}

/** Register `quest resolve`. */
export function registerResolve(cli: Cli): void {
	const { outcome, program, warn } = cli;
	program
		.command("resolve")
		.summary("Merge driver: resolve concurrent edits to a quest's link lists and links")
		.description(
			"Merge <theirs> into <ours> from <base> as git merge-file does, resolving conflicts that only edit " +
				"entries of one Required, Related, or Closes list, or different links on one line. Other conflicts " +
				"keep their markers. quest init registers it as the merge.quest driver for quest/**/*.md.\n\n" +
				"Exits 1 when a conflict remains or the file is binary, and 2 on a failure, where the driver falls " +
				"back to git merge-file.\n\n" +
				`${DOCS}/quest-log.md#merge-quest-lists`,
		)
		.argument("<ours>", "Our version, overwritten with the result (git's %A)")
		.argument("<base>", "The common ancestor (git's %O)")
		.argument("<theirs>", "Their version (git's %B)")
		.option("--marker-size <size>", "Conflict marker length (git's %L; default: 7)", positiveInteger("marker-size"))
		.option("--ours-label <label>", "Our conflict label (git's %X; default: ours)")
		.option("--base-label <label>", "Ancestor conflict label (git's %S; default: base)")
		.option("--theirs-label <label>", "Their conflict label (git's %Y; default: theirs)")
		.action((ours: string, base: string, theirs: string, options: ResolveOptions) => {
			outcome.code = resolveStatus([ours, base, theirs], options, warn);
		});
}
