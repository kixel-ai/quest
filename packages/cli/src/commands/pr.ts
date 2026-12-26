// The commands that watch, hold, and land pull requests.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { FINDERS, type Finder } from "@kixel-ai/quest-core/breakage";
import {
	InputError,
	type PullRequest,
	pullFiles,
	pullView as pullViewed,
	Refusal,
	type Status,
	status as statusShown,
} from "@kixel-ai/quest-core/forge";
import { causedByItem, DECIDERS, decisions } from "@kixel-ai/quest-core/pr-body";
import { lookup } from "@kixel-ai/quest-core/ready";
import { SEVERITIES, type Severity } from "@kixel-ai/quest-core/reviews";
import { GitHubReader, METADATA_TTL } from "@kixel-ai/quest-github/client";
import { openPullFiles } from "@kixel-ai/quest-github/files";
import { pullRequestStatuses } from "@kixel-ai/quest-github/status";
import { pullView } from "@kixel-ai/quest-github/view";
import { s } from "@kixel-ai/quest-protocol/schema";
import { type Command, Option } from "commander";
import { OWN_MERGE, runsFromCheckout, runsFromHead } from "../ci/own-build";
import { checkpoint } from "../pr/checkpoint";
import { resolvePulls, same, target, upstream } from "../pr/claims";
import { parsePull, requireRemote } from "../pr/github";
import { forgetHold } from "../pr/hold-owners";
import { currentBranch, landingCheck } from "../pr/landed";
import { currentSession } from "../pr/loop";
import { parkPull } from "../pr/park";
import { ownToken, readOnlyState, type SessionRecord, sessionRecord, takingAlone } from "../pr/session-holds";
import {
	NON_WRITER_POST_LIMIT,
	pullFileLines,
	runawayRotationLine,
	runawayStatusLine,
	statusLines,
	viewLines,
} from "../pr/status";
import { takeover } from "../pr/takeover";
import { type WaitTarget, WaitTimeout, waitForActivity, waitForDecisions, waitForLanding } from "../pr/wait";
import { logWait, pullWaitKind } from "../pr/waits";
import { GitHubWrites } from "../pr/writes";
import { queueMerge } from "../review/queue";
import { dropTaken, noteBranch } from "../review/routing";
import { GitError, git } from "../sys/git";
import { interrupts } from "../sys/interrupt";
import { version } from "../sys/version";
import { runawaySessionSignal } from "../telemetry/health";
import { gateTimeout, oneLine, positiveInteger } from "./arguments";
import { type Cli, DOCS, FORGE_WRITES, JsonOption, PR_ARGUMENT, UsageError } from "./cli";

/** The exit codes of a `quest pr` command that only reads. */
const READ_EXITS = "Exits 0 when done, 2 for invalid arguments, and 1 for other failures.";

/** The exit codes of one that writes, which may be refused. */
const WRITE_EXITS = "Exits 0 when done, 3 when refused, 2 for invalid arguments, and 1 for other failures.";

const OWNERSHIP =
	"One session works on a PR at a time, marked by its quest:active label. Inside an agent session these commands find " +
	"the hold it took by themselves; --token names one another session handed over, or yours outside an agent session. " +
	"A command refuses a PR another session holds, a merged or closed one, and a draft its starter still holds (no " +
	"## Waiting section). quest pr status shows the holder's token; releasing a stale hold is the user's choice.\n\n" +
	FORGE_WRITES +
	`${WRITE_EXITS}\n\n` +
	`${DOCS}/pull-requests.md#own-a-pull-request`;

const TOKEN = "Hold token, instead of the one this session took";

/** The hold on `pull` a command acts under: the one `token` names, else the calling session's own. */
function holdOf(pull: PullRequest, token: string | undefined): { token: string | null; record: SessionRecord | null } {
	const record = sessionRecord(process.env, pull);
	return { token: token ?? ownToken(record), record };
}

/** Refuse a command that needs a hold this session does not have. */
function required(token: string | null, value: string): string {
	if (token === null)
		throw new Refusal(`this session took no hold on ${value}; pass --token to act on one another session handed over`);
	return token;
}

/** Register `quest wait`. */
export function registerWait(cli: Cli): void {
	const { print, program, readDeps, root, settle, warn } = cli;
	const wait = program
		.command("wait")
		.summary("Wait for pull request activity, landing, or held decisions")
		.description(
			"Wait for a pull request's activity, for queued pull requests to land, or while maintainer decisions " +
				"are held. There is no deadline without --timeout.\n\n" +
				"Exits 0 on activity or a signal that stops decisions, 3 on timeout, 2 for invalid arguments, and 1 " +
				"for other failures.\n\n" +
				`${DOCS}/pull-requests.md#wait-for-pull-request-activity`,
		);
	/** Watch the PRs `values` name with `poll`, logging the wait as `kind` reads the activity that ended it. */
	const watch = (
		values: string[],
		poll: (target: WaitTarget) => Promise<string[]>,
		kind: (until: string | null) => ReturnType<typeof pullWaitKind>,
	) => {
		const started = new Date().toISOString();
		// An agent session's wait is logged for its record, named by the first activity, or by none on timeout.
		const log = (until: string | null): void => {
			try {
				logWait({ kind: kind(until), start: started, end: new Date().toISOString(), until });
			} catch (error) {
				warn(error instanceof Error ? error.message : String(error));
			}
		};
		const target: WaitTarget = async (deadline) => {
			const pulls = await resolvePulls(
				root(),
				values,
				async (repository) => new GitHubReader(await readDeps(repository, "wait"), deadline),
			);
			const [first] = pulls;
			return { pulls, deps: await readDeps(pulls.every((pull) => same(pull, first!)) ? first : undefined, "wait") };
		};
		settle(
			poll(target).catch((error: unknown) => {
				if (error instanceof WaitTimeout) {
					if (error.cursor) print(error.cursor);
					log(null);
				}
				throw error;
			}),
			(lines) => {
				for (const line of lines) print(line);
				log(lines[0]?.split(" ")[1] ?? null);
			},
		);
	};
	const timeout = () =>
		new Option("--timeout <duration>", "Maximum wait, such as 90s, 10m, or 2h (a bare number is seconds)").argParser(
			gateTimeout,
		);
	wait
		.command("pr")
		.summary("Wait for activity on a pull request")
		.description(
			"Wait for a review, comment, reply, reaction, push, merge, close, label change, CI result, or " +
				"stopped landing on a pull request, polling every 5 minutes. Your own account's thread replies, " +
				"reactions, comment edits, and labels do not count, but its new comments and reviews do.\n\n" +
				"Prints a line per event: time or commit SHA, type, actor, and URL. The last line ends in a cursor " +
				"to pass to --since on the next call, and a timeout prints only that cursor.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 on activity, 3 on timeout, 2 for invalid " +
				"arguments, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#wait-for-pull-request-activity`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--since <point>", "ISO timestamp, branch-tip SHA, or resume cursor (default: current head push time)")
		.addOption(timeout())
		.action((value: string, options: { since?: string; timeout?: number }) =>
			watch([value], (target) => waitForActivity(target, options, { now: Date.now, sleep }), pullWaitKind),
		);
	wait
		.command("land")
		.summary("Wait for a queued pull request to land or stop landing")
		.description(
			"Watch queued or auto-merging pull requests, polling them together every 2 minutes, until one merges, " +
				"closes, or stops landing.\n\n" +
				"Prints a line per pull request that settled or stopped: time or commit SHA, type, actor, and URL, " +
				"with no cursor, and nothing on timeout.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 once one settles or stops, 3 on timeout, 2 " +
				"for invalid arguments, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#wait-for-pull-request-activity`,
		)
		.argument("<pr...>", PR_ARGUMENT)
		.addOption(timeout())
		.action((values: string[], options: { timeout?: number }) =>
			watch(
				values,
				(target) => waitForLanding(target, options, { now: Date.now, sleep }),
				() => "merge-queue",
			),
		);
	wait
		.command("decisions")
		.summary("Hold open while maintainer decisions wait")
		.description(
			"Hold open until stopped (SIGINT, SIGTERM, or SIGHUP) with no GitHub access, so a coordinator loop can " +
				"mark it as awaiting user action while other work runs. Prints nothing.\n\n" +
				"Exits 0 when stopped, 3 on timeout, 2 for invalid arguments, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#wait-for-pull-request-activity`,
		)
		.addOption(timeout())
		.action((options: { timeout?: number }) => {
			const stop = interrupts();
			settle(
				waitForDecisions(
					options,
					{ now: Date.now, sleep: (ms) => sleep(ms, undefined, { signal: stop.signal }) },
					stop.signal,
				).finally(() => stop.close()),
				() => undefined,
			);
		});
}

/** What `quest pr status --json` prints. */
const statusesShown = s.array(statusShown);

/** Register `quest pr status`. */
function registerStatus(cli: Cli, pr: Command): void {
	const { print, printJson, pulls, readDeps, settle } = cli;
	pr.command("status")
		.summary("Print pull requests' current state on GitHub")
		.description(
			"Print a pull request's head, checks, merge state, reviews, unresolved threads, holds, and what " +
				"keeps it from landing, in one call. It reports facts and does not decide whether the PR is ready. " +
				"Pass several PRs at once: they share reads and cost less quota than a call each.\n\n" +
				"Prints a record per line, its type first and any free text last, with - for a missing value; each " +
				"PR starts at its url line, and an open one ends with how long and why it is idle. --json prints them as one array. " +
				"After the PRs, plain output may add fleet-runaway-sessions, how many recent sessions of any agent reached " +
				"the shared 7-day p98 cost and, unless coordinating, their role's 28-day one, and this-session-runaway rotate, which asks this one to hand off to a fresh session.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 for any PR state, 2 for invalid arguments, " +
				"and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#read-a-pull-requests-state`,
		)
		.argument("<pr...>", PR_ARGUMENT)
		.addOption(new JsonOption(statusesShown, "Print a deterministic JSON array, an object per PR"))
		.action((values: string[], options: { json?: boolean }) => {
			const current = currentSession();
			const readStatuses = async () => {
				const prs = await pulls(values);
				const groups = new Map<
					string,
					{ repo: { owner: string; repo: string }; entries: { index: number; pr: (typeof prs)[number] }[] }
				>();
				for (const [index, pr] of prs.entries()) {
					const key = `${pr.owner}/${pr.repo}`.toLowerCase();
					const group = groups.get(key) ?? { repo: { owner: pr.owner, repo: pr.repo }, entries: [] };
					group.entries.push({ index, pr });
					groups.set(key, group);
				}
				const ordered = new Array<Status>(prs.length);
				await Promise.all(
					[...groups.values()].map(async ({ repo, entries }) => {
						const results = await pullRequestStatuses(
							entries.map((entry) => entry.pr),
							await readDeps(repo),
						);
						for (const [offset, entry] of entries.entries()) ordered[entry.index] = results[offset]!;
					}),
				);
				return ordered;
			};
			settle(
				Promise.all([readStatuses(), !options.json ? runawaySessionSignal(process.env) : Promise.resolve(null)]),
				([found, runaway]) => {
					if (options.json) return printJson(statusesShown, found);
					for (const status of found) for (const line of statusLines(status)) print(line);
					if (runaway !== null && runaway.count > 0) {
						print(runawayStatusLine(runaway.count));
						if (
							current !== null &&
							runaway.sessions.some((item) => item.harness === current.harness && item.session === current.session)
						)
							print(runawayRotationLine());
					}
				},
			);
		});
}

/** Register `quest pr hold` and `quest pr handoff`. */
function registerHold(cli: Cli, pr: Command): void {
	const { claimDependencies, ends, located, print, record: recordOwner, root, settle, warn } = cli;
	pr.command("hold")
		.summary("Take a PR to work on it, such as to settle its decisions, fix CI and review findings, and push")
		.description(
			"Take a PR before pushing to it, such as to settle its decisions or fix CI and review findings, and " +
				"print its hold token, which this session never has to pass. Run again, it keeps the hold. " +
				"--takeover=ended prints the previous session and host, or refuses with why " +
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
			(
				value: string,
				options: {
					token?: string;
					takeover?: "starter" | "ended";
					interruptQueue?: boolean;
					checkpoint?: string;
					remote?: string;
				},
			) => {
				if (options.remote !== undefined && options.checkpoint === undefined)
					throw new InputError("--remote needs --checkpoint");
				if (options.checkpoint !== undefined) {
					if (options.takeover === "ended" || options.interruptQueue)
						throw new InputError("--checkpoint cannot combine with --takeover=ended or --interrupt-queue");
					const saved = located(value).then(async ({ pull }) => {
						const { token, record } = holdOf(pull, options.token);
						const result = await checkpoint(root(), pull, token, options.checkpoint!, claimDependencies().github(), {
							remote: options.remote ?? "origin",
							takeover: options.takeover === "starter",
						});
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
		.action((value: string, options: { token?: string }) => {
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

/** The hold `token` names on `pull`, as Kixel Quest records its owner. */
const owned = ({ owner, repo, number }: PullRequest, repositoryId: number, token: string) => ({
	repository: `${owner}/${repo}`,
	repositoryId,
	number,
	key: token,
});

/** Drop this host's records of who holds `token`, once released. */
function forget({ warn }: Cli, record: SessionRecord | null, token: string): void {
	try {
		if (record?.read()?.token === token) record.drop();
		forgetHold(process.env, token);
	} catch (error) {
		warn(`cannot forget who held the PR: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Queue the record that `pull` was picked in `mode`, once it lands or queues; a failure never undoes the landing. */
function recordPick(
	{ flushRecords, warn }: Cli,
	pull: PullRequest,
	mode: "auto_merge" | "manual",
): (repositoryId: number, repository: string, head: string) => void {
	return (repositoryId, repository, head) => {
		try {
			const queued = queueMerge(process.env, repositoryId, {
				repository,
				number: pull.number,
				head,
				mode,
				at: new Date().toISOString(),
				rulesVersion: version,
			});
			if (queued) flushRecords();
		} catch (error) {
			warn(`cannot schedule merge pick upload: ${String(error)}`);
		}
	};
}

/** Where the quest tree at `root` sits in its repository, such as `app/`, or `""` at the top level or with no tree there. */
function treePrefix(root: string): string {
	if (!existsSync(join(root, "quest"))) return "";
	try {
		return git(root, ["rev-parse", "--show-prefix"]);
	} catch (error) {
		if (error instanceof GitError) return "";
		throw error;
	}
}

/** Land the ready, unheld `pull` when no gate needs a pick, or say why it waits for one. */
async function landUnpicked(cli: Cli, pull: PullRequest, writes: GitHubWrites) {
	try {
		return await writes.enqueue(pull, {
			prefix: treePrefix(cli.root()),
			own: (head) => runsFromCheckout(cli.root(), cli.out.entry) || runsFromHead(head, cli.out.entry),
			picked: recordPick(cli, pull, "auto_merge"),
		});
	} catch (error) {
		cli.warn("the PR is ready and unheld; rerun quest pr ready to try landing it again");
		throw error;
	}
}

/** Register `quest pr ready`. */
function registerReady(cli: Cli, pr: Command): void {
	const { located, print, settle } = cli;
	pr.command("ready")
		.summary("Hand a PR to reviewers, landing it when nobody needs to pick it")
		.description(
			"Mark a draft ready for review, drop the PR body's settled Waiting section, release this session's hold, and " +
				"land the head as quest pr land does when no gate needs a pick. Prints queued, armed, or merged, then the " +
				"SHA, or not landed: and why. Works on a draft its starter never took a hold on, and on a PR already ready.\n\n" +
				"It lands only a clean, reviewed PR of a writer: a quest's own, a settled add-only plan or import, or a " +
				"parked quest, never one the base's [repo] auto_merge = false in quest.toml, its review, or its paths " +
				"leave to a person. --keep-hold instead lands nothing and prints the hold's token.\n\n" +
				"Refuses while a Maintainer: item under ## Waiting is not checked off as - [x], a head whose quest/* " +
				"branch leaves its quest untouched, and an incomplete ## Caused by line. " +
				"Dropping a Waiting section leaves the PR for a pick, which still exits 0, and labels it quest:awaiting-pick: no " +
				"later quest pr ready or quest pr land --auto lands it until a person picks it with quest pr land or removes the label.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--token <id>", TOKEN)
		.option("--keep-hold", "Only mark it ready, keeping the hold")
		.action((value: string, options: { token?: string; keepHold?: boolean }) => {
			const work = async (): Promise<string | null> => {
				const { pull, writes } = await located(value);
				const { token, record } = holdOf(pull, options.token);
				const { hold, cleared } = await writes.ready(pull, token);
				if (options.keepHold) return hold?.token ?? null;
				if (hold) {
					await writes.release(pull, hold.token);
					forget(cli, record, hold.token);
				}
				// Only the session says those items are settled, so a person confirms it.
				if (cleared) return "not landed: it had a ## Waiting section, now dropped, so a person picks it";
				const landed = await landUnpicked(cli, pull, writes);
				if ("skipped" in landed) return `not landed: ${landed.skipped.replace(/\s*\n\s*/g, "; ")}`;
				return `${landed.outcome} ${landed.head}`;
			};
			settle(work(), (line) => (line === null ? undefined : print(line)));
		});
}

/** Register `quest pr land`. */
function registerLand(cli: Cli, pr: Command): void {
	const { located, out, root, settle } = cli;
	pr.command("land")
		.summary("Land a PR's reviewed head")
		.description(
			"Land a PR's reviewed head: enable auto-merge bound to that SHA, enter the base's merge queue, or " +
				"merge at once when nothing is left to wait for. Prints queued, armed, or merged, then the SHA.\n\n" +
				"Refuses while another session holds the PR, once the head has moved, while a check on it failed, while a " +
				"finding, maintainer decision, or AFK (unsure) item is unsettled, while a contributor's head lacks a " +
				"security pass, and when quest check fails on the head. It releases this session's own hold once nothing " +
				"refuses. Pending checks do not block.\n\n" +
				"Without --squash or --rebase it uses the only method the repository allows, else a merge commit; a " +
				"merge queue applies its own. A quest PR into a branch other than the default first opens the PR " +
				"that retires the quest there.\n\n" +
				"Follow the repository's landing instructions, and never retry with --direct unless the user asks. " +
				"GitHub keeps auto-merge across a push, so disable it before pushing. Run an installed quest: a PR's " +
				"own build never lands it.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("[sha]", "Land this full 40-character head SHA")
		.option("--land <sha>", "The same SHA, as an option")
		.option("--token <id>", TOKEN)
		.addOption(new Option("--squash", "Squash and merge").conflicts("rebase"))
		.option("--rebase", "Rebase and merge")
		.option(
			"--auto",
			"Record a coordinator auto-merge pick (default: manual). Refuses a PR labeled quest:awaiting-pick, with a " +
				"## Waiting section, or whose review flagged decisions no Maintainer: entry in ## Decisions settles, " +
				"unless it only parks a quest",
		)
		.option("--direct", "Merge at once when repository auto-merge is disabled; wait for checks to pass first")
		.action(
			(
				value: string,
				positional: string | undefined,
				options: {
					land?: string;
					token?: string;
					auto?: boolean;
					squash?: boolean;
					rebase?: boolean;
					direct?: boolean;
				},
			) => {
				if (positional !== undefined && options.land !== undefined)
					throw new UsageError("pass the SHA once, as an argument or with --land");
				const sha = positional ?? options.land;
				if (sha === undefined || !/^[\da-f]{40}$/i.test(sha))
					throw new UsageError("pass the full 40-character SHA of the head to land");
				// The URL names the PR whatever --root is, so the head it pins is checked as well.
				if (runsFromCheckout(root(), out.entry) || runsFromHead(sha, out.entry)) throw new UsageError(OWN_MERGE);
				const method = options.squash ? "squash" : options.rebase ? "rebase" : null;
				settle(
					located(value).then(({ pull, writes }) => {
						const { token, record } = holdOf(pull, options.token);
						return writes.pick(
							pull,
							{ head: sha, method, direct: options.direct ?? false },
							{
								picked: recordPick(cli, pull, options.auto ? "auto_merge" : "manual"),
								auto: options.auto,
								prefix: treePrefix(root()),
								token,
								released: () => forget(cli, record, token!),
							},
						);
					}),
					({ outcome, head }) => out.stdout(`${outcome} ${head}\n`),
				);
			},
		);
}

/** Register `quest pr release`. */
function registerRelease(cli: Cli, pr: Command): void {
	const { located, print, settle } = cli;
	pr.command("release")
		.summary("Hand back a PR this session holds")
		.description(
			"Hand back a PR by removing the label this session's hold, or the one --token names, added. Refuses when " +
				"another session holds it now. Unlike the other ownership commands, it works on a merged or closed PR.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--token <id>", TOKEN)
		.action((value: string, options: { token?: string }) => {
			settle(
				located(value).then(async ({ pull, writes }) => {
					const { token, record } = holdOf(pull, options.token);
					const hold = await writes.release(pull, required(token, value));
					forget(cli, record, hold.token);
					return hold;
				}),
				(hold) => print(`released ${hold.label}`),
			);
		});
}

/** Who `quest pr decide` records: everyone with a current workflow, which leaves out the retired advisor. */
const RECORDED = ["maintainer", "afk", "afk-unsure", "agent", "triage"] as const;

/** Register `quest takeover`. */
export function registerTakeover(cli: Cli): void {
	const { claimDependencies, located, print, program, record, root, settle, warn } = cli;
	program
		.command("takeover")
		.summary("Continue a contributor's cleared PR in a draft PR of your own")
		.description(
			"Open a draft PR from a contributor's head on a branch of yours, in a new worktree under .worktrees/, and " +
				"print its URL and the worktree's path. It keeps their commits and description, but not their ## Waiting, " +
				"## Decisions, ## Models, or Supersedes: lines, so add your own Size: line. It adds a Supersedes: line so " +
				"landing it closes the original, which it links there and leaves open.\n\n" +
				"Refuses unless a writer commented `Maintainer decision: takeover` and the security pass on the PR's " +
				"exact head and body is clear or exempt, as quest pr status shows.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--token <id>", TOKEN)
		.option("--branch <name>", "Branch for the replacement (default: takeover/pr-<number>)")
		.option("--remote <name>", "Remote to fetch from and push to", "origin")
		.action((value: string, options: { token?: string; branch?: string; remote: string }) => {
			const work = located(value).then(({ pull, writes }) => {
				const own = holdOf(pull, options.token);
				const branch = options.branch ?? `takeover/pr-${pull.number}`;
				return takeover(root(), pull, own.token, claimDependencies().github(), writes, {
					remote: options.remote,
					branch,
					released: () => {
						if (own.token !== null) forget(cli, own.record, own.token);
					},
					taken: async ({ repositoryId, number, key }) => {
						noteBranch({ branch }, warn);
						await record({ repository: `${pull.owner}/${pull.repo}`, repositoryId, number, key });
					},
				});
			});
			settle(work, ({ url, path }) => {
				print(url);
				print(path);
			});
		});
}

/** Register `quest pr`. */
export function registerPr(cli: Cli): void {
	const { claimDependencies, located, print, printJson, program, pulls, readDeps, root, settle } = cli;
	const pr = program
		.command("pr")
		.summary("Read, open, edit, hold, and land pull requests")
		.description(
			"Hold, hand back, and land pull requests, and read, open, edit, and comment on them and resolve their " +
				"review threads, as gh pr does, with its flags.\n\n" +
				FORGE_WRITES +
				WRITE_EXITS,
		);
	registerStatus(cli, pr);
	registerHold(cli, pr);
	registerReady(cli, pr);
	registerLand(cli, pr);
	registerRelease(cli, pr);
	pr.command("view")
		.summary("Print a PR's title, body, comments, reviews, and review threads")
		.description(
			"Print a PR's title, body, comments, reviews, and review threads, resolved ones included. Each post " +
				`follows a -- line, as a header line and its indented text. A post by anyone without verified write access is ` +
				`marked untrusted-data and cut at ${NON_WRITER_POST_LIMIT} characters, which --json is not.\n\n${READ_EXITS}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.addOption(new JsonOption(pullViewed, "Print a deterministic JSON object"))
		.action((value: string, options: { json?: boolean }) => {
			settle(
				(async () => {
					const [pull] = await pulls([value]);
					return pullView(new GitHubReader(await readDeps(pull)), pull!);
				})(),
				(view) => {
					if (options.json) printJson(pullViewed, view);
					else for (const line of viewLines(view)) print(line);
				},
			);
		});
	pr.command("list")
		.summary("List the upstream's open PRs with every path each changes")
		.description(
			"List the upstream's open PRs with every path each changes, one `file <url> <path>` line per path, " +
				"so a grep for a path names the PRs changing it. --json adds each PR's draft, merge, hold, and " +
				`review state, and since when and why it is idle. Fails rather than list incompletely.\n\n${READ_EXITS}`,
		)
		.addOption(new JsonOption(s.array(pullFiles), "Print a deterministic JSON array"))
		.action((options: { json?: boolean }) => {
			settle(
				(async () => {
					const deps = claimDependencies();
					const up = await upstream(root(), requireRemote(root(), "origin"), deps, METADATA_TTL);
					if (up.github === null) throw new InputError("origin does not name a github.com repository");
					// Verifies a search, so it reads GitHub itself, directly.
					return openPullFiles(await deps.reader(up.github.repository), up.github.repository);
				})(),
				(found) => {
					if (options.json) printJson(s.array(pullFiles), found);
					else for (const line of pullFileLines(found)) print(line);
				},
			);
		});
	const bodyOptions = (command: Command) =>
		command
			.addOption(new Option("-b, --body <text>", "Body text").conflicts("bodyFile"))
			.option("-F, --body-file <file>", "Read the body from a file, or - for stdin");
	/** The body the options give, `null` when they give none. */
	const body = (options: { body?: string; bodyFile?: string }): string | null =>
		options.body ??
		(options.bodyFile === undefined ? null : readFileSync(options.bodyFile === "-" ? 0 : options.bodyFile, "utf8"));
	bodyOptions(
		pr
			.command("create")
			.summary("Open a PR from a branch already pushed")
			.description(
				"Open a PR from a branch already pushed to the remote and print its URL. A fork's PR opens on its " +
					`upstream, as quest start finds it.\n\n${WRITE_EXITS}`,
			)
			.requiredOption("-t, --title <title>", "Title")
			.option("-B, --base <branch>", "Branch to merge into (default: the upstream's default branch)")
			.option("-H, --head <branch>", "Branch to merge from (default: the current branch)")
			.option("-d, --draft", "Open it as a draft")
			.option("--remote <name>", "Remote the branch was pushed to", "origin"),
	).action(
		(options: {
			title: string;
			body?: string;
			bodyFile?: string;
			base?: string;
			head?: string;
			draft?: boolean;
			remote: string;
		}) => {
			const text = body(options);
			if (text === null) throw new UsageError("pass --body or --body-file");
			const branch = options.head ?? currentBranch(root(), "--head");
			settle(
				(async () => {
					const deps = claimDependencies();
					const up = await upstream(root(), requireRemote(root(), options.remote), deps);
					if (up.github === null) throw new Error(`${options.remote} is not on GitHub`);
					const { repository, head, defaultBranch } = up.github;
					return new GitHubWrites(deps.github(), landingCheck(root())).open({
						repository,
						head,
						branch,
						base: options.base ?? defaultBranch,
						title: options.title,
						body: text,
						draft: options.draft ?? false,
					});
				})(),
				(opened) => print(opened.url),
			);
		},
	);
	bodyOptions(
		pr
			.command("edit")
			.summary("Replace a PR's title, body, or both")
			.description(`Replace a PR's title, body, or both.\n\n${WRITE_EXITS}`)
			.argument("<pr>", PR_ARGUMENT)
			.option("-t, --title <title>", "New title"),
	).action((value: string, options: { title?: string; body?: string; bodyFile?: string }) => {
		const change = { title: options.title ?? null, body: body(options) };
		if (change.title === null && change.body === null) throw new UsageError("pass --title, --body, or --body-file");
		settle(
			located(value).then(({ pull, writes }) => writes.edit(pull, change)),
			() => undefined,
		);
	});
	bodyOptions(
		pr
			.command("comment")
			.summary("Comment on a PR, or reply in a review thread")
			.description(`Comment on a PR, or reply in a review thread, and print the comment's URL.\n\n${WRITE_EXITS}`)
			.argument("<pr>", PR_ARGUMENT)
			.option("--thread <id>", "Reply in this review thread"),
	).action((value: string, options: { thread?: string; body?: string; bodyFile?: string }) => {
		const text = body(options);
		if (text === null) throw new UsageError("pass --body or --body-file");
		settle(
			located(value).then(({ pull, writes }) => writes.comment(pull, { body: text, thread: options.thread ?? null })),
			(url) => print(url),
		);
	});
	pr.command("decide")
		.summary("Add a decision to a PR body, or settle an AFK (unsure) one")
		.description(
			"Add a decision to a PR body's ## Decisions, or with --settle-afk relabel an AFK (unsure) one as the " +
				"maintainer's, and print the line. It edits the live body and leaves the rest of it alone.\n\n" +
				"--comment also posts it as a `Maintainer decision:` comment and prints its URL. That comment holds the " +
				"PR from landing until a new head or a reply answers it, so leave it off for a choice the head already " +
				`implements.\n\n${WRITE_EXITS}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.addOption(
			new Option("--by <who>", "Who decided; required without --settle-afk, which takes only maintainer, its default")
				.choices(RECORDED)
				.makeOptionMandatory(),
		)
		.option("--text <text>", "The decision, on one line; with --settle-afk, what replaces the AFK choice", oneLine)
		.addOption(
			new Option("--settle-afk", "Settle the AFK (unsure) decision --index names as the maintainer's").implies({
				by: "maintainer",
			}),
		)
		.option(
			"--index <n>",
			"Its place in ## Decisions, from 1; leave it out to list the unsettled ones",
			positiveInteger("index"),
		)
		.option("--comment", "Also post a maintainer's decision as a comment")
		.action(
			(
				value: string,
				options: {
					by: (typeof RECORDED)[number];
					text?: string;
					settleAfk?: boolean;
					index?: number;
					comment?: boolean;
				},
			) => {
				const { by, text, index } = options;
				if (options.comment && by !== "maintainer") throw new UsageError("--comment needs --by maintainer");
				if (options.settleAfk && by !== "maintainer") throw new UsageError("--settle-afk needs --by maintainer");
				if (!options.settleAfk && index !== undefined) throw new UsageError("--index needs --settle-afk");
				if (!options.settleAfk && text === undefined) throw new UsageError("pass --text");
				settle(
					(async () => {
						const { pull, writes } = await located(value);
						const item = `${DECIDERS[by]}: ${text}`;
						const body = await writes.patch(pull, [
							options.settleAfk
								? // No item is numbered 0, so the refusal lists the unsettled ones.
									{ op: "settle", index: index ?? 0, text: text ?? null }
								: { op: "append", section: "Decisions", item },
						]);
						const said = text ?? decisions(body)[index! - 1]!.text;
						print(`- ${DECIDERS[by]}: ${said}`);
						if (!options.comment) return;
						const comment = { body: `Maintainer decision: ${said}`, thread: null };
						print(
							await writes.comment(pull, comment).catch((error: unknown) => {
								throw new Error(
									`the PR body has the decision, but its comment failed, so post only that with quest pr comment: ${error instanceof Error ? error.message : String(error)}`,
								);
							}),
						);
					})(),
					() => undefined,
				);
			},
		);
	pr.command("park")
		.summary("Fold a blocked draft back into its quest")
		.description(
			"Fold a blocked draft back into its quest. It keeps the draft's commits on parked/<quest>, opens a " +
				"quest-park/* PR adding the draft's ## Waiting and ## Scheduled items to the quest, and lands that as quest pr " +
				"ready does. The draft closes and its quest/* branch goes once it lands, and quest start resumes the work.\n\n" +
				"Prints the kept branch, the PR's URL, and queued, armed, merged, or not landed: and why. Run it again on " +
				"the same draft to finish a run that stopped, or to park a head pushed since.\n\n" +
				"Refuses a PR that is ready, held, from a fork, or into another base, a draft without a ## Waiting " +
				"section, and a base whose auto-merge no quest-land watches.\n\n" +
				"Exits 0 when done, not landed included, 3 when refused, 2 for invalid arguments, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#park-a-blocked-draft`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--quest <path>", "The quest to park it on, when its branch names none on the default branch")
		.action((value: string, options: { quest?: string }) => {
			settle(
				(async () => {
					const { pull, writes } = await located(value);
					const deps = claimDependencies();
					const at = await target(root(), "origin", deps);
					const quest = options.quest === undefined ? null : lookup(at.tree.docs, options.quest);
					if (options.quest !== undefined && quest === null)
						throw new InputError(`${options.quest} is not a quest on the default branch`);
					return parkPull(root(), at, pull, quest?.path ?? null, {
						...deps,
						sleep,
						land: async (parking) => {
							await writes.ready(parking, null);
							return landUnpicked(cli, parking, writes);
						},
					});
				})(),
				(lines) => {
					for (const line of lines) print(line);
				},
			);
		});
	pr.command("caused-by")
		.summary("Name the PR whose regression this one fixes or redoes")
		.description(
			"Add the PR whose regression this one fixes or redoes to its body's ## Caused by, replacing any line that " +
				"names it for the same incident, and print the line. It " +
				`edits the live body and leaves the rest of it alone.\n\n${WRITE_EXITS}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("<culprit>", "The PR at fault, as owner/repo#N")
		.addOption(new Option("--found <finder>", "What found it").choices(FINDERS).makeOptionMandatory())
		.option("--reviewer <name>", "The reviewer that found it, with --found reviewer")
		.addOption(new Option("--severity <level>", "Who it reached").choices(SEVERITIES).makeOptionMandatory())
		.requiredOption("--why <text>", "What it got wrong, on one line", oneLine)
		.option("--replaces <url>", "The closed, unmerged fix this one redoes, as its PR URL")
		.option("--incident <id>", "The incident it closes, as quest records incident named it")
		.action(
			(
				value: string,
				culprit: string,
				options: {
					found: Finder;
					reviewer?: string;
					severity: Severity;
					why: string;
					replaces?: string;
					incident?: string;
				},
			) => {
				const { found, reviewer, severity, why, incident } = options;
				const named = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(culprit);
				if (named === null) throw new UsageError("name the culprit as owner/repo#N");
				const replaces = options.replaces === undefined ? null : parsePull(options.replaces);
				if (options.replaces !== undefined && replaces === null)
					throw new UsageError("--replaces needs a GitHub pull request URL");
				const caused = {
					repository: named[1]!.toLowerCase(),
					culprit: Number(named[2]),
					found,
					reviewer: reviewer ?? null,
					severity,
					why,
					replaces: replaces && {
						repository: `${replaces.owner}/${replaces.repo}`.toLowerCase(),
						number: replaces.number,
					},
					incident: incident ?? null,
				};
				const item = causedByItem(caused);
				settle(
					(async () => {
						const { pull, writes } = await located(value);
						if (`${pull.owner}/${pull.repo}#${pull.number}`.toLowerCase() === `${caused.repository}#${caused.culprit}`)
							throw new InputError("a PR cannot be its own culprit");
						await writes.patch(pull, [{ op: "cause", caused }]);
					})(),
					() => print(`- ${item}`),
				);
			},
		);
	pr.command("resolve")
		.summary("Resolve review threads")
		.description(`Resolve review threads, each named by its ID as quest pr status prints it.\n\n${WRITE_EXITS}`)
		.argument("<pr>", PR_ARGUMENT)
		.argument("<threads...>", "Review thread IDs")
		.action((value: string, threads: string[]) => {
			settle(
				(async () => {
					const { pull, writes } = await located(value);
					for (const thread of threads) await writes.resolve(pull, thread);
				})(),
				() => undefined,
			);
		});
}
