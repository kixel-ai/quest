// `quest pr park`: fold a blocked draft back into its quest. The draft's commits stay on a `parked/*` branch, and a
// quest-only PR moves its waits onto the default branch. The draft and its claim go only once that PR lands, so the
// quest is never free while nothing on the base says it waits. Running it again finishes whatever a run left undone.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { branchQuest, entries, parse, questBranch } from "@kixel-ai/quest-core/doc";
import { type LandingReceipt, type PullRequest, Refusal, type Repository } from "@kixel-ai/quest-core/forge";
import { parkedBranch, park as parkText } from "@kixel-ai/quest-core/parked";
import { questItems } from "@kixel-ai/quest-core/pr-body";
import { check, formatFinding } from "@kixel-ai/quest-core/rules";
import { supersededPulls } from "@kixel-ai/quest-core/supersedes";
import { mergedPull } from "@kixel-ai/quest-github/claims";
import { GitHub, type ObjectValue, object, repositoryPath, requirements, string } from "@kixel-ai/quest-github/client";
import { readSnapshot, starterHeld } from "@kixel-ai/quest-github/hold";
import { type ClaimDependencies, ensure, remoteTip, same, type Target } from "@kixel-ai/quest-local/pr/claims";
import { landingCheck } from "@kixel-ai/quest-local/pr/landed";
import { snapshot } from "@kixel-ai/quest-local/quest/tree";
import { git } from "@kixel-ai/quest-local/sys/git";
import { parkedLanding } from "./routine";
import { deleteBranch, keepParked, push } from "./start";
import { GitHubWrites } from "./writes";

interface ParkDependencies extends ClaimDependencies {
	/** Mark the parking PR ready and land it as `quest ready` does, or say why it waits for a pick. */
	land(pull: PullRequest): Promise<LandingReceipt | { skipped: string }>;
	sleep(milliseconds: number): Promise<unknown>;
}

/** How long GitHub gets to compute whether a new PR merges, which it does only once asked, and how often to ask. */
const MERGEABLE_WAIT_MS = 30_000;
const MERGEABLE_POLL_MS = 2_000;

/** A PR as GitHub's REST API gives it. */
interface Pull {
	number: number;
	url: string;
	state: string;
	merged: boolean;
	draft: boolean;
	branch: string;
	sha: string;
	base: string;
	body: string;
	/** The head repository, null once deleted. */
	from: string | null;
	mergeable: boolean | null;
}

function pullOf(row: ObjectValue): Pull {
	const [head, base] = [object(row.head), object(row.base)];
	return {
		number: Number(row.number),
		url: string(row.html_url),
		state: string(row.state),
		merged: row.merged === true || row.merged_at != null,
		draft: row.draft === true,
		branch: string(head.ref),
		sha: string(head.sha),
		base: string(base.ref),
		body: typeof row.body === "string" ? row.body : "",
		from: head.repo == null ? null : string(object(head.repo).full_name),
		mergeable: typeof row.mergeable === "boolean" ? row.mergeable : null,
	};
}

/**
 * Park the draft `pull` on the quest `named`, or the one its branch claims, and return what happened, a line each.
 * Refuses, before writing anything, a PR that is not an unheld same-repository draft handed back on the default
 * branch, and a base where nothing would retire its claim.
 */
export async function parkPull(
	root: string,
	at: Target,
	pull: PullRequest,
	named: string | null,
	deps: ParkDependencies,
): Promise<string[]> {
	const hosting = at.up.github;
	if (hosting === null) throw new Refusal(`${at.remote} is not on GitHub`);
	const { repository, defaultBranch, prefix } = hosting;
	const name = `${repository.owner}/${repository.repo}`;
	const url = `https://github.com/${pull.owner}/${pull.repo}/pull/${pull.number}`;
	if (!same(repository, pull)) throw new Refusal(`${url} is not on ${name}, where this checkout's quests are`);
	if (hosting.push !== true) throw new Refusal(`you cannot push to ${name}, so you cannot park its drafts`);
	if (!same(hosting.head, repository))
		throw new Refusal(`${at.remote} pushes to a fork; park ${url} from a clone that pushes to ${name}`);

	const github = new GitHub(deps.github());
	const writes = new GitHubWrites(deps.github(), landingCheck(root));
	const path = repositoryPath(repository);
	const read = async (number: number) => pullOf(object(await (await github.request(`${path}/pulls/${number}`)).json()));
	const draft = await read(pull.number);
	if (draft.from?.toLowerCase() !== name.toLowerCase())
		throw new Refusal(`${url} is from a fork, whose branch is not yours to park`);
	const quest = named ?? branchQuest(draft.branch);
	if (!at.tree.docs.some((doc) => doc.path === quest))
		throw new Refusal(`${defaultBranch} has no quest ${quest} to park ${url} on; name one with --quest`);
	const claim = questBranch(quest);
	if (draft.branch !== claim && at.branches.has(claim))
		throw new Refusal(`${quest} is claimed by branch ${claim}, not by ${url}`);

	// Its number keeps each draft's parking PR apart, and finds it again.
	const branch = `quest-park/${claim.slice("quest/".length).replaceAll("/", "-")}-${pull.number}`;
	const query = new URLSearchParams({ state: "all", head: `${repository.owner}:${branch}`, per_page: "100" });
	const earlier = (await github.all(`${path}/pulls?${query}`)).map(pullOf).filter(({ base }) => base === defaultBranch);
	const pins = (parking: Pull) =>
		supersededPulls(parking.body, name, parking.number).some(
			({ number, head }) => number === pull.number && head === draft.sha,
		);
	for (const parking of earlier.filter((each) => each.state !== "open" && pins(each))) {
		const by = await mergedPull(github, repository, repository, branch, parking.sha, defaultBranch);
		if (by !== null) return retire(root, at.remote, writes, read, repository, draft, by);
	}

	if (draft.merged || draft.state !== "open") throw new Refusal(`${url} is ${draft.merged ? "merged" : draft.state}`);
	if (!draft.draft) throw new Refusal(`${url} is ready for review, so land it or hand it back first`);
	if (draft.base !== defaultBranch)
		throw new Refusal(`${url} is into ${draft.base}, and only a draft into ${defaultBranch} can be parked`);
	const held = await readSnapshot(github, pull);
	if (held.labels.length > 0)
		throw new Refusal(`${url} is held by ${held.labels[0]}; if the hold is yours, run quest release first`);
	if (starterHeld(held))
		throw new Refusal(
			`${url} is a draft its starter still holds; say what blocks it under ## Waiting in its body first`,
		);
	const landing = parkedLanding(await requirements(github, repository, defaultBranch));
	if (landing === null)
		throw new Refusal(
			`${defaultBranch} lands PRs later through GitHub's auto-merge, with no quest-land to close ${url} and free its claim then; run quest-land there, or close the draft by hand`,
		);

	const open = earlier.find(({ state }) => state === "open");
	if (open !== undefined && pins(open)) {
		const { autoMerge, queued } = await readSnapshot(github, { ...repository, number: open.number });
		if (autoMerge || queued) return [open.url, `already landing ${open.sha}`];
	}

	const text = parkedText(root, at, draft, quest, `${prefix}${quest}`);
	const commit = commitFile(root, at.base, `${prefix}${quest}`, text, `docs(quest): park ${quest}`);
	const tree = snapshot(root, commit, deps.warn);
	const findings = check(tree.docs, tree.exists);
	if (findings.length > 0)
		throw new Refusal(
			`${quest} would fail quest check with ${url}'s waits; fix them in its body, then park it again:\n${findings.map(formatFinding).join("\n")}`,
		);

	const kept = parkedBranch(quest);
	keepParked(root, at.remote, kept, draft.sha);
	const tip = remoteTip(root, at.remote, branch);
	push(
		root,
		at.remote,
		[`--force-with-lease=refs/heads/${branch}:${tip ?? ""}`, `${commit}:refs/heads/${branch}`],
		`someone pushed ${branch} just now`,
	);
	const body = [
		`Parks [${quest}](${hosting.link(quest)}), blocked on what its \`## Waiting\` and \`## Scheduled\` now list. The draft's commits stay on \`${kept}\`, and \`quest start\` resumes them.`,
		`Supersedes: #${pull.number} (head ${draft.sha})`,
	].join("\n\n");
	let parking: { number: number; url: string };
	if (open === undefined)
		parking = await writes.open({
			repository,
			head: repository,
			branch,
			base: defaultBranch,
			title: `docs(quest): park ${quest.replace(/^quest\//, "").replace(/\.md$/, "")}`,
			body,
			draft: true,
		});
	else {
		await writes.edit({ ...repository, number: open.number }, { title: null, body });
		parking = open;
	}

	for (let waited = 0; waited < MERGEABLE_WAIT_MS; waited += MERGEABLE_POLL_MS) {
		if ((await read(parking.number)).mergeable !== null) break;
		await deps.sleep(MERGEABLE_POLL_MS);
	}
	const lines = [`kept ${kept} ${draft.sha}`, parking.url];
	const landed = await deps.land({ ...repository, number: parking.number });
	if (!("skipped" in landed) && landed.outcome === "merged")
		return [
			...lines,
			`merged ${landed.head}`,
			...(await retire(root, at.remote, writes, read, repository, draft, parking.url)),
		];
	if (landing === "immediate")
		deps.warn(`once ${parking.url} lands, run quest pr park ${url} again to close the draft`);
	return [...lines, "skipped" in landed ? `not landed: ${landed.skipped}` : `${landed.outcome} ${landed.head}`];
}

/** The quest's text on the base with what `draft` still waits on, and where its work is kept. */
function parkedText(root: string, at: Target, draft: Pull, quest: string, file: string): string {
	ensure(root, at.up.git, draft.sha);
	const base = show(root, at.base, file);
	if (base === null) throw new Error(`${at.base} has no ${file}`);
	const fork = git(root, ["merge-base", at.base, draft.sha]);
	const [before, after] = [fork, draft.sha].map((commit) => parse(quest, show(root, commit, file) ?? ""));
	const texts = (doc: typeof before, title: string) => new Set(entries(doc!, title).map(({ text }) => text));
	const [had, has] = [texts(before, "Waiting"), texts(after, "Waiting")];
	const items = (title: "Waiting" | "Scheduled") => {
		const { items, problems } = questItems(draft.body, title);
		if (problems.length > 0)
			throw new Refusal(`fix ## ${title} in ${draft.url}'s body, then park it again:\n${problems.join("\n")}`);
		// The draft's own copy of the quest may add more. What it only inherited is the base's to keep or settle.
		const source = (show(root, draft.sha, file) ?? "").split(/\r?\n/);
		const inherited = texts(before, title);
		const added = entries(after!, title)
			.filter(({ text }) => !inherited.has(text))
			.map(({ line, end }) => source.slice(line - 1, end).join("\n"));
		return { items, added };
	};
	const [waiting, scheduled] = [items("Waiting"), items("Scheduled")];
	return parkText(base, {
		parked: { branch: parkedBranch(quest), sha: draft.sha, pull: draft.url },
		waiting: [...waiting.items, ...waiting.added],
		// One date, and the PR body's is the one its session keeps current.
		scheduled: scheduled.items.length > 0 ? scheduled.items : scheduled.added,
		// A claim starts past its outside waits only once they cleared, and its draft deletes them; the maintainer's stay.
		cleared: ({ text }) => had.has(text) && !has.has(text) && !/^maintainer\b/i.test(text),
	});
}

/** `file` at `commit`, or null when it has none. */
function show(root: string, commit: string, file: string): string | null {
	const listed = git(root, ["ls-tree", "--full-tree", "--name-only", commit, "--", file]);
	if (listed === "") return null;
	const { status, stdout, stderr } = git(root, ["show", `${commit}:${file}`], { allowFailure: true });
	if (status !== 0) throw new Error(`git show ${commit}:${file}: ${stderr.trim()}`);
	return stdout;
}

/** A commit on `parent` that only sets `file` to `text`, made without touching the checkout. */
function commitFile(root: string, parent: string, file: string, text: string, message: string): string {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const scratch = mkdtempSync(join(tmpdir(), "quest-park-"));
	const env = { GIT_INDEX_FILE: join(scratch, "index") };
	try {
		const blob = git(top, ["hash-object", "-w", "--stdin"], { input: text });
		git(top, ["read-tree", parent], { env });
		git(top, ["update-index", "--cacheinfo", `100644,${blob},${file}`], { env });
		return git(top, ["commit-tree", git(top, ["write-tree"], { env }), "-p", parent, "-m", message]);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/**
 * Close `draft`, whose parking PR `by` landed, and delete its claim branch, as `quest-land` does where it watches: only
 * while each is still at the parked commit.
 */
async function retire(
	root: string,
	remote: string,
	writes: GitHubWrites,
	read: (number: number) => Promise<Pull>,
	repository: Repository,
	{ number, sha, url, branch }: Pull,
	by: string,
): Promise<string[]> {
	const now = await read(number);
	if (now.sha !== sha) return [`kept ${url}: its head moved to ${now.sha} since it was parked, so park it again`];
	const lines: string[] = [];
	// First, since its lease decides: a push since the read keeps both the branch and its PR.
	if (branch.startsWith("quest/") && remoteTip(root, remote, branch) !== null) {
		deleteBranch(root, remote, branch, sha);
		lines.push(`deleted ${branch}`);
	}
	if (now.state === "open") {
		const pull = { ...repository, number };
		await writes.comment(pull, { body: `Parked by ${by}, which names the branch keeping its commits.`, thread: null });
		// GitHub closes a PR whose branch is gone, and closing it again changes nothing.
		if ((await read(number)).state === "open") await writes.close(pull);
		lines.push(`closed ${url}`);
	}
	return lines;
}
