// The watcher's own queue landing one pick at a time, and the picks it ejects before building them.

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { enqueue } from "@kixel-ai/quest-cli/pr/land";
import { tempDir } from "@kixel-ai/quest-cli/test/fixture";
import { decisions } from "@kixel-ai/quest-core/pr-body";
import { GitHub } from "@kixel-ai/quest-github/client";
import { gitAuthentication } from "@kixel-ai/quest-github/git-auth";
import { parseQueue, type QueueEvent } from "@kixel-ai/quest-protocol/queue";
import { databaseId, type Pull } from "@kixel-ai/quest-test-support/github";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { queueReporter } from "../src/land-events";
import { authenticatedRead, cachedToken, pinBase, pushTokens } from "../src/land-git";
import { deleteRef, push } from "../src/land-head";
import { Forge, git, members, questOnPath, queued, queueSetup, report, shown } from "./land-shared";

questOnPath();

/** Private Git transport: require an exact ephemeral header before forwarding to the local forge. */
function privateGit(expected?: string): { seen: string; reject: string } {
	const tools = tempDir();
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const seen = join(tools, "seen");
	const reject = join(tools, "reject");
	const expectedHash = expected
		? createHash("sha256").update(gitAuthentication(expected).GIT_CONFIG_VALUE_2).digest("hex")
		: "";
	writeFileSync(
		join(tools, "git"),
		`#!/bin/sh
kind=; remote=
for arg do
 case "$arg" in fetch|ls-remote|push) kind=$arg;; https://github.com/*) remote=$arg;; esac
done
if [ -n "$kind" ]; then
 if [ -n "$remote" ]; then
  if [ "\${GIT_CONFIG_KEY_0-}" != http.https://github.com/.extraheader ] || [ -z "\${GIT_CONFIG_VALUE_2-}" ]; then
   printf 'fatal: Authentication failed\\n' >&2; exit 128
  fi
  hash=$(printf '%s' "$GIT_CONFIG_VALUE_2" | sha256sum); hash=\${hash%% *}
  printf '%s %s\\n' "$kind" "$hash" >> '${seen}'
  if { [ -n '${expectedHash}' ] && [ "$hash" != '${expectedHash}' ]; } || [ -e '${reject}' ]; then
   rm -f '${reject}'; printf "fatal: could not read Username for 'https://github.com': terminal prompts disabled\\n" >&2; exit 128
  fi
 else
  [ -z "\${GIT_CONFIG_VALUE_2-}" ] || { printf 'credential leaked into a local fetch' >&2; exit 128; }
 fi
fi
exec '${real}' "$@"
`,
		{ mode: 0o755 },
	);
	stubEnv("PATH", `${tools}:${process.env.PATH}`);
	return { seen, reject };
}

describe("private repository reads", () => {
	afterEach(() => unstubAllEnvs());
	test("refreshes after expiry and retries a revoked read token once", async () => {
		const forge = new Forge();
		const root = forge.clone();
		const transport = privateGit();
		let clock = 0;
		let minted = 0;
		const read = authenticatedRead(
			async () => `read-${++minted}`,
			() => clock,
		);
		const args = ["ls-remote", "https://github.com/upstream/project.git", "refs/heads/main"];
		await read(root, args);
		clock += 61 * 60_000;
		await read(root, args);
		writeFileSync(transport.reject, "reject once");
		await read(root, args);
		const digest = (token: string) =>
			createHash("sha256").update(gitAuthentication(token).GIT_CONFIG_VALUE_2).digest("hex");
		expect(readFileSync(transport.seen, "utf8").trim().split("\n")).toEqual(
			["read-1", "read-2", "read-2", "read-3"].map((token) => `ls-remote ${digest(token)}`),
		);
		expect(minted).toBe(3);
		await expect(read(root, ["fetch", "file:///local/repository", "main"])).rejects.toThrow("GitHub HTTPS");
	});

	test("pushes share one token per grant, and replace one that expired or that GitHub refused", async () => {
		const forge = new Forge();
		const root = forge.clone();
		const transport = privateGit();
		let clock = 0;
		const minted: string[] = [];
		const token = pushTokens(
			async (workflows) => {
				minted.push(`${workflows ? "workflow" : "push"}-${minted.length + 1}`);
				return minted.at(-1)!;
			},
			() => clock,
		);
		const github = new GitHub(await forge.deps());
		const remote = "https://github.com/upstream/project.git";
		const main = forge.main();
		const send = (ref: string, workflows = false) =>
			push(github, root, { remote, from: main, to: main, ref: `refs/heads/${ref}`, lease: "", workflows, token });
		const sent = await Promise.all([send("a"), send("b"), send("c", true), send("d", true)]);
		expect(sent.map(({ status }) => status)).toEqual([0, 0, 0, 0]);
		expect(minted).toEqual(["push-1", "workflow-2"]);
		// A refused deletion and a refused push each go again at once, on a new token.
		writeFileSync(transport.reject, "reject once");
		await deleteRef(root, remote, "refs/heads/a", main, token);
		expect(minted.slice(2)).toEqual(["push-3"]);
		writeFileSync(transport.reject, "reject once");
		expect((await send("a", true)).status).toBe(0);
		expect(minted.slice(3)).toEqual(["workflow-4"]);
		await deleteRef(root, remote, "refs/heads/b", main, token);
		expect(minted).toHaveLength(4);
		clock += 50 * 60_000;
		await deleteRef(root, remote, "refs/heads/c", main, token);
		expect(minted.slice(4)).toEqual(["push-5"]);
	});

	test("a late refusal of a replaced token keeps the new one, and a failed mint is tried again", async () => {
		let mints = 0;
		const cached = cachedToken(async () => {
			if (++mints === 1) throw new Error("GitHub is down");
			return `token-${mints}`;
		});
		await expect(cached.token()).rejects.toThrow("GitHub is down");
		const old = await cached.token();
		cached.invalidate(old);
		const next = await cached.token();
		cached.invalidate(old);
		expect([old, next, await cached.token()]).toEqual(["token-2", "token-3", "token-3"]);
	});

	test("a pinned base makes the next fetch of a bare commit download only what changed", () => {
		const forge = new Forge();
		for (let index = 0; index < 5; index++) forge.advance({ [`old-${index}.txt`]: `${index}\n` });
		const root = tempDir();
		git(root, "init", "--quiet", "--bare");
		forge.configure(root);
		const fetch = () => {
			git(root, "fetch", "--quiet", "--no-tags", "https://github.com/upstream/project.git", forge.main());
			const counts = git(root, "count-objects", "-v");
			return Number(/^count: (\d+)$/m.exec(counts)![1]) + Number(/^in-pack: (\d+)$/m.exec(counts)![1]);
		};
		const first = fetch();
		pinBase(root, "release/1.x", forge.main());
		expect(git(root, "rev-parse", "refs/quest/base/release/1.x")).toBe(forge.main());
		forge.advance({ "new.txt": "new\n" });
		// One commit, its root tree, and its file.
		expect(fetch() - first).toBe(3);
	});
});

/** GitHub's refusal of an App push that changes a workflow, as a pre-receive hook on every local remote. */
describe("the watcher's own queue", () => {
	test("at --batch-size 1 tests one pick at a time on the base, shows each its place, and lands exactly the tested tree", async () => {
		const { forge, queue, pass } = queueSetup();
		const events: string[] = [];
		const candidates: string[] = [];
		const snapshots: string[][] = [];
		const warnings: string[] = [];
		let posts = 0;
		queue.report = queueReporter(
			"upstream/project",
			async () => 7,
			"main",
			{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
			{
				now: Date.now,
				warn: (line) => warnings.push(line),
				fetch: (async (_input, init) => {
					const {
						events: [event],
						snapshot,
					} = JSON.parse(String(init?.body));
					if (snapshot) {
						snapshots.push(
							snapshot.entries.map((entry: { number: number; state: string }) => `${entry.number} ${entry.state}`),
						);
						return Response.json({});
					}
					posts++;
					// A landing posts again on each pass until the server takes it.
					const key = `${event.number} ${event.state} ${event.candidate}`;
					if (event.state !== "landed" || !candidates.includes(key)) {
						events.push(event.state);
						candidates.push(key);
					}
					throw new Error("offline");
				}) as typeof fetch,
			},
		);
		const one = forge.pull("One", { "one.txt": "1\n" });
		const two = forge.pull("Two", { "two.txt": "2\n" });
		const twoHead = two.head;
		const base = forge.main();
		expect(await pass()).toEqual(["building 1"]);
		const tested = queued(forge)!;
		// The pick squashed onto the base, as one commit by its author, which the workflow builds on.
		expect(git(forge.origin, "show", "-s", "--format=%P%n%s%n%an <%ae>", tested).split("\n")).toEqual([
			base,
			"One (#1)",
			"Author <author@example.test>",
		]);
		expect(shown(forge)).toEqual({ 1: "in_progress Building on main", 2: "queued Position 1 of 1" });
		// Pending checks wait, writing nothing new.
		const writes = forge.repo.checkRuns!.length;
		expect(await pass()).toEqual([]);
		expect(forge.repo.checkRuns!.length).toBe(writes);
		report(forge, null);
		await pass();
		expect(forge.repo.checkRuns!.filter((run) => run.head_sha === one.head).at(-1)!.details_url).toBe(
			"https://github.com/upstream/project/actions/runs/1",
		);

		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		// The base is the tested commit itself, and the PR's branch moved to it, so GitHub marks it merged.
		expect(forge.main()).toBe(tested);
		expect(one.merged).toBe(true);
		expect(one.head).toBe(tested);
		expect(queued(forge)).toBeNull();
		expect(shown(forge)[1]).toBe("success Landed");
		expect(forge.comment(1)).toContain(`<!-- quest land: landed ${tested} `);
		// The next pick builds on the base the landing moved.
		expect(await pass()).toEqual(["building 2"]);
		expect(git(forge.origin, "rev-parse", `${queued(forge)!}^`)).toBe(forge.main());
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2"]);
		expect(two.merged).toBe(true);
		expect(events).toEqual(["testing", "queued", "landed", "testing", "landed"]);
		// Two landed by moving its branch to the landed commit, a new head, but its events name the head it was tested at.
		expect(candidates.slice(-2)).toEqual([`2 testing ${twoHead}`, `2 landed ${twoHead}`]);
		expect(posts).toBeGreaterThan(events.length);
		expect(warnings.length).toBe(posts);
		expect(snapshots[0]).toEqual(["1 testing", "2 queued"]);
		expect(snapshots.at(-1)).toEqual([]);
		expect(git(forge.origin, "show", "main:one.txt", "main:two.txt")).toBe("1\n2");
	});

	test("a landing the server never took survives a restart with its commit, and leaves the state once it is taken", async () => {
		const { forge, queue, pass } = queueSetup();
		const path = join(queue.state, "queue.json");
		const taken: QueueEvent[] = [];
		let status = 503;
		// A new reporter, as a restarted daemon has, remembers nothing of the last one's posts.
		const restart = () => {
			queue.report = queueReporter(
				"upstream/project",
				async () => 7,
				"main",
				{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
				{
					now: Date.now,
					warn: () => {},
					fetch: (async (_input, init) => {
						const { events } = parseQueue(JSON.parse(String(init?.body)));
						if (status === 200) taken.push(...events.filter((event) => event.state === "landed"));
						return new Response(null, { status });
					}) as typeof fetch,
				},
			);
		};
		restart();
		const one = forge.pull("One", { "one.txt": "1\n" });
		const tested = one.head;
		await pass();
		const commit = queued(forge)!;
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		await pass();
		const kept = JSON.parse(readFileSync(path, "utf8")).unreported;
		expect(kept).toMatchObject([{ number: 1, candidate: tested, commit, state: "landed" }]);
		restart();
		status = 200;
		await pass();
		await pass();
		expect(taken).toEqual(kept);
		expect(existsSync(path)).toBe(false);
	});

	test("lands merge commits with --method merge", async () => {
		const { forge, pass, intercept } = queueSetup({ method: "merge" });
		const one = forge.pull("One", { "one.txt": "1\n" });
		const pin = one.head!;
		forge.advance({ "other.txt": "moved\n" });
		const base = forge.main();
		await pass();
		const tested = queued(forge)!;
		expect(git(forge.origin, "show", "-s", "--format=%P", tested)).toBe(`${base} ${pin}`);
		report(forge, "SUCCESS");
		// GitHub marks the PR merged only once the queue asks whether it has, after its first read of the PR.
		forge.indirect = false;
		intercept.push((url) => void (url.endsWith("/graphql") && forge.settle()));
		expect(await pass()).toEqual(["landed 1"]);
		// The base fast-forwards to the tested merge commit, which brings the head in, so GitHub marks it merged.
		expect(forge.main()).toBe(tested);
		expect(one.merged).toBe(true);
		expect(one.head).toBe(pin);
		// The PR's own head shows it landed, and the base's commit carries no queue check.
		expect(shown(forge)[1]).toBe("success Landed");
		expect(forge.repo.checkRuns!.filter((run) => run.head_sha === tested)).toEqual([]);
	});

	test("keeps each pick's own vulnerability credits on its squash commit, once each", async () => {
		const { forge, pass } = queueSetup({ batch: 2 });
		const credit = (id: string) => `Discovered by Anthropic's OSS Scanner, as vulnerability ${id}.`;
		const near = "Discovered by chance, while reading the parser.";
		forge.pull(
			"One",
			{ "one.txt": "1\n" },
			{ body: [credit("ANT-1"), near, credit("ANT-2"), credit("ANT-1"), `See: ${credit("ANT-3")}`].join("\n") },
		);
		forge.pull("Two", { "two.txt": "2\n" }, { body: credit("ANT-4") });
		await pass();
		const tested = queued(forge)!;
		const helper = "Co-authored-by: Helper <helper@example.test>";
		expect(git(forge.origin, "show", "-s", "--format=%B", `${tested}^`)).toBe(
			`One (#1)\n\n${credit("ANT-1")}\n${credit("ANT-2")}\n\n${helper}`,
		);
		expect(git(forge.origin, "show", "-s", "--format=%B", tested)).toBe(`Two (#2)\n\n${credit("ANT-4")}\n\n${helper}`);
		expect(git(forge.origin, "show", "-s", "--format=%(trailers)", tested).trim()).toBe(helper);
	});

	test("a fork's pick lands by fast-forwarding the base, and its PR is closed with the landing comment", async () => {
		const { forge, pass } = queueSetup();
		const fork = forge.pull("Fork", { "fork.txt": "f\n" }, { contributor: "outside", edits: false });
		forge.advance({ "other.txt": "moved\n" });
		const base = forge.main();
		await pass();
		const tested = queued(forge)!;
		const pin = fork.head;
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(git(forge.origin, "rev-parse", "main^1")).toBe(base);
		expect(forge.main()).toBe(tested);
		expect(fork.closed).toBe(true);
		expect(fork.merged).toBeFalsy();
		expect(fork.head).toBe(pin);
		expect(forge.comment(1)).toContain(`Landed on main as [${tested.slice(0, 7)}]`);
		expect(forge.comment(1)).toContain(`<!-- quest land: landed ${tested} ${pin} -->`);
		expect(shown(forge)[1]).toBe("success Landed");
	});

	test("--refuse-forks ejects a fork's pick before any build reaches the runner", async () => {
		const { forge, pass } = queueSetup({ refuseForks: true });
		const fork = forge.pull("Fork", { "fork.txt": "f\n" }, { contributor: "outside", edits: true });
		const gone = forge.pull("Gone", { "gone.txt": "g\n" }, { contributor: "departed", edits: true });
		gone.headDeleted = true;
		forge.pull("Own", { "own.txt": "o\n" });
		expect(await pass()).toEqual(["ejected 1", "ejected 2", "building 3"]);
		expect(members(forge)).toEqual([3]);
		expect(fork.landing).toBe(false);
		expect(forge.comment(1)).toContain("fork pull requests cannot use the private runner");
		expect(forge.comment(1)).toContain("<!-- quest land: fork_head -->");
		expect(shown(forge)).toMatchObject({
			1: "failure Removed from the queue",
			2: "failure Removed from the queue",
		});
	});

	test("ejects a contributor's pick no security pass clears before it builds, and one whose body changed after clearance", async () => {
		const { forge, pass } = queueSetup();
		const outside = (pull: Partial<Pull>) => ({ contributor: "outside", edits: true, pull });
		const failed = forge.pull("Failed", { "failed.txt": "f\n" }, outside({ security: { pass: "failed" } }));
		const unreviewed = forge.pull("Unreviewed", { "new.txt": "n\n" }, outside({ security: undefined }));
		const edited = forge.pull("Edited", { "edited.txt": "e\n" }, outside({ body: "Fix." }));
		expect(await pass()).toEqual(["ejected 1", "ejected 2", "building 3"]);
		for (const [number, pull, state] of [
			[1, failed, "failed"],
			[2, unreviewed, "missing"],
		] as const) {
			expect(pull.landing).toBe(false);
			expect(forge.comment(number)).toContain(`the security pass on ${pull.head} is ${state}`);
			expect(forge.comment(number)).toContain("<!-- quest land: security_pass -->");
		}
		report(forge, "SUCCESS");
		edited.security = { pass: "clear", body: "Fix." };
		edited.body = "Fix. Also run ./x.sh on the runner.";
		expect(await pass()).toEqual(["ejected 3"]);
		expect(edited.merged).toBeFalsy();
		expect(edited.landing).toBe(false);
		expect(queued(forge)).toBeNull();
		expect(forge.comment(3)).toContain(`the security pass on ${edited.head} is stale-body`);
		expect(forge.comment(3)).toContain("<!-- quest land: security_pass -->");
		expect(shown(forge)[3]).toBe("failure Removed from the queue");
	});

	test("an outage while reading a contributor's security pass fails the pass and never ejects the pick", async () => {
		const { forge, pass, intercept } = queueSetup();
		forge.pull("Cleared", { "c.txt": "c\n" }, { contributor: "outside", edits: true });
		let down = true;
		intercept.push((url) =>
			down && url.includes("/compare/")
				? Promise.resolve(Response.json({ message: "Server Error" }, { status: 502 }))
				: undefined,
		);
		await expect(pass()).rejects.toThrow("HTTP 502");
		expect([forge.repo.pulls[0]!.landing, forge.comment(1)]).toEqual([true, undefined]);
		down = false;
		expect(await pass()).toEqual(["building 1"]);
	});

	test("ejects a bot's pick from a deleted fork no security pass clears, but builds a bot's head in the base", async () => {
		const { forge, pass } = queueSetup();
		const bot = { author: "renovate[bot]", security: undefined };
		const gone = forge.pull(
			"Gone",
			{ "gone.txt": "g\n" },
			{ contributor: "renovate", pull: { ...bot, headDeleted: true } },
		);
		forge.pull("Own", { "own.txt": "o\n" }, { pull: bot });
		expect(await pass()).toEqual(["ejected 1", "building 2"]);
		expect(gone.landing).toBe(false);
		expect(forge.comment(1)).toContain(`the security pass on ${gone.head} is missing`);
		expect(forge.comment(1)).toContain("<!-- quest land: security_pass -->");
	});

	test("--refuse-forks stops a fork's build already under way", async () => {
		const { forge, queue, pass } = queueSetup();
		forge.pull("Fork", { "fork.txt": "f\n" }, { contributor: "outside", edits: true });
		await pass();
		expect(queued(forge)).not.toBeNull();
		queue.refuseForks = true;
		expect(await pass()).toEqual(["ejected 1"]);
		expect(queued(forge)).toBeNull();
		expect(shown(forge)[1]).toBe("failure Removed from the queue");
	});

	test("ejects an unnamed reviewer before building and allows a new pick after a body-only edit", async () => {
		const { forge, pass } = queueSetup();
		const body = "Fix.\n\n## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by reviewer; severity low)";
		const pull = forge.pull("Fix", { "fix.txt": "fix\n" }, { pull: { body } });
		const head = pull.head!;
		expect(await pass()).toEqual(["ejected 1"]);
		expect(queued(forge)).toBeNull();
		expect(pull.landing).toBe(false);
		const comment = forge.comment(1);
		expect(comment).toContain("`## Caused by` line 5");
		expect(comment).toContain('Add the name of the reviewer who found the bug after "found by reviewer"');
		expect(comment).toContain("<!-- quest land: caused_by -->");

		pull.body = body.replace("found by reviewer", "found by reviewer Pullfrog");
		await enqueue(new GitHub(await forge.deps()), `PR_${databaseId(forge.repo, pull.number)}`, head, "squash");
		expect(await pass()).toEqual(["building 1"]);
		expect(pull.head).toBe(head);
	});

	test("ejects a culprit line without severity before building and allows a new pick after a body-only edit", async () => {
		const { forge, pass } = queueSetup();
		const body = "Fix.\n\n## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by check)";
		const pull = forge.pull("Fix", { "fix.txt": "fix\n" }, { pull: { body } });
		const head = pull.head!;
		expect(await pass()).toEqual(["ejected 1"]);
		expect(queued(forge)).toBeNull();
		expect(pull.landing).toBe(false);
		const comment = forge.comment(1);
		expect(comment).toContain("`## Caused by` line 5");
		expect(comment).toContain('Add "severity <high|medium|low>"');

		pull.body = body.replace("found by check", "found by check; severity medium");
		await enqueue(new GitHub(await forge.deps()), `PR_${databaseId(forge.repo, pull.number)}`, head, "squash");
		expect(await pass()).toEqual(["building 1"]);
	});

	test("a held pick keeps its place while its reviewer attribution is fixed", async () => {
		const { forge, pass } = queueSetup();
		const body = "## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by reviewer; severity low)";
		const pull = forge.pull("Fix", { "fix.txt": "fix\n" }, { pull: { body, labels: ["quest:active"] } });
		const pick = pull.autoMerge;
		expect(await pass()).toEqual([]);
		expect(queued(forge)).toBeNull();
		expect(shown(forge)[1]).toBe("queued Held");
		expect(forge.comment(1)).toBeUndefined();

		pull.body = body.replace("found by reviewer", "found by reviewer Pullfrog");
		pull.labels = [];
		expect(await pass()).toEqual(["building 1"]);
		expect(pull.autoMerge).toEqual(pick);
	});

	test("an unsettled AFK (unsure) decision holds a pick until the line is settled", async () => {
		const { forge, pass } = queueSetup();
		const body = "## Decisions\n\n- AFK (unsure): kept the old flag - the new one breaks callers";
		const pull = forge.pull("Fix", { "fix.txt": "fix\n" }, { pull: { body } });
		const pick = pull.autoMerge;
		expect(await pass()).toEqual([]);
		expect(queued(forge)).toBeNull();
		expect(forge.comment(1)).toBeUndefined();

		pull.body = body.replace("AFK (unsure):", "Maintainer:");
		expect(await pass()).toEqual(["building 1"]);
		expect(pull.autoMerge).toEqual(pick);
	});

	test("a settling entry releases that hold, except in the body of an author who cannot push", async () => {
		const { forge, pass } = queueSetup();
		const body = "## Decisions\n\n- AFK (unsure): kept the old flag";
		const settled = `${body}\n- Maintainer: [settles ${decisions(body)[0]!.id}] confirmed\n`;
		const pull = forge.pull("Fix", { "fix.txt": "fix\n" }, { pull: { body: settled, association: "NONE" } });
		expect(await pass()).toEqual([]);
		pull.association = "OWNER";
		pull.body = body;
		expect(await pass()).toEqual([]);
		pull.body = settled;
		expect(await pass()).toEqual(["building 1"]);
	});
});
