// Where a fork's review records its status and rounds.

import { afterEach, expect } from "bun:test";
import { join } from "node:path";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { configureIngest } from "./kixel-fakes";
import { accept, FINDING, fakes, git, KIXEL, quest, questFrom, setup, UNRECORDED, write } from "./review-fakes";
import { type FakePull, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

fakes("a private fork of a public repository reviews only its own PR", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 11, body: "Public" }], true, [{ number: 12, body: "Private" }]);
	writes.privateFork = true;
	writes.pushAccess["acme/widget"] = true;
	try {
		const result = await quest("--root", repo, "review");
		expect(result.code, result.stderr).toBe(0);
		expect(writes.upstreamLists).toBe(0);
		expect(writes.attestedIn).toEqual(["acme/widget"]);
		expect(writes.posts).toHaveLength(0);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a review from a subdirectory of a fork records on the upstream PR", async () => {
	const s = setup();
	const pull = { number: 11, body: "Body." };
	const writes = onGitHub(s.repo, [pull], true);
	try {
		const result = await quest("--root", join(s.repo, "src"), "review");
		expect(result.stderr).toBe("");
		expect(result.stdout).toContain("record https://github.com/upstream/widget/pull/11\n");
		expect(writes.posts.at(-1)!.runs[0]).toMatchObject({ repository: "upstream/widget", number: 11 });
	} finally {
		unstubAllGlobals();
	}
});

fakes(
	"an external contributor without push access reviews a fork PR locally without ingest configuration or repo coverage",
	async () => {
		const s = setup();
		const pulls: FakePull[] = [{ number: 11, body: "Body.", author: { login: "acme", association: "NONE" } }];
		const writes = onGitHub(s.repo, pulls, true);
		writes.pushAccess = { "upstream/widget": false, "acme/widget": true };
		writes.served = [];
		// A contributor cannot verify a member through the collaborators query.
		writes.comments.push({
			body: "Keep the default.",
			user: { login: "member", type: "User" },
			author_association: "MEMBER",
			created_at: "2026-10-01T00:00:00Z",
		});
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		try {
			// Signed out: review runs locally and skips recording instead of asking for `ingest configuration`.
			configureIngest(process.env);
			const signedOut = await quest("--root", s.repo, "review");
			expect(signedOut.code, signedOut.stderr).toBe(UNRECORDED);
			expect(signedOut.stdout).toContain(
				"status skipped: you cannot push to upstream/widget, so only a maintainer's round counts",
			);
			expect(signedOut.stdout).toContain("next stop: the head has no status, since you cannot push to upstream/widget");
			expect(writes.posts).toHaveLength(0);
			expect(writes.statuses).toHaveLength(0);

			// Signed in as an external contributor (`GET /ingest/repositories` returns `repositories: []`): still skips cleanly.
			configureIngest(process.env, KIXEL);
			const signedIn = await quest("--root", s.repo, "review", "--new");
			expect(signedIn.code, signedIn.stderr).toBe(UNRECORDED);
			expect(signedIn.stdout).toContain(
				"status skipped: you cannot push to upstream/widget, so only a maintainer's round counts",
			);
			expect(writes.posts).toHaveLength(0);
			expect(writes.statuses).toHaveLength(0);

			// Revoked Kixel Quest token (401 from `/ingest/repositories`): still skips cleanly instead of exiting 1.
			const baseFetch = globalThis.fetch;
			stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
				const url = new URL(input);
				if (url.origin === KIXEL && url.pathname === "/ingest/repositories")
					return new Response(JSON.stringify({ error: "revoked" }), { status: 401 });
				return baseFetch(input, init);
			});
			const revoked = await questFrom(undefined, "--root", s.repo, "review", "--new");
			expect(revoked.code, revoked.stderr).toBe(UNRECORDED);
			expect(revoked.stdout).toContain(
				"status skipped: you cannot push to upstream/widget, so only a maintainer's round counts",
			);
			expect(writes.posts).toHaveLength(0);
			expect(writes.statuses).toHaveLength(0);
			stubGlobal("fetch", baseFetch);

			writes.served = ["upstream/widget"];
			// Before opening a PR, still runs locally without requiring `ingest configuration`.
			pulls.length = 0;
			configureIngest(process.env);
			const noPr = await quest("--root", s.repo, "review", "--new");
			expect(noPr.code, noPr.stderr).toBe(UNRECORDED);
			expect(noPr.stdout).toContain(
				"record skipped: no open PR from feature into main in upstream/widget or acme/widget\n",
			);
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("an external contributor without push access cannot accept findings", async () => {
	const s = setup();
	const pull = { number: 11, body: "Body.", author: { login: "acme", association: "NONE" } };
	const writes = onGitHub(s.repo, [pull], true);
	writes.pushAccess = { "upstream/widget": false, "acme/widget": true };
	writes.served = [];
	configureIngest(process.env);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 5, rationale: "Fix bug.", findings: [FINDING] }));
	try {
		const first = await quest("--root", s.repo, "review");
		expect(first.code, first.stderr).toBe(UNRECORDED);
		const accepted = await accept(s.repo, "not a bug");
		expect(accepted.code).toBe(1);
		expect(accepted.stdout).toContain(
			"next stop: an acceptance counts only once a maintainer's token sets the quest review status on the pushed head\n",
		);
		expect(writes.posts).toHaveLength(0);
		expect(writes.statuses).toHaveLength(0);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a fork's own PR records its review without a Worker login", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [], true, [{ number: 5, body: "Own." }]);
	configureIngest(process.env);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	try {
		const result = await quest("--root", s.repo, "review");
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toContain(
			`record https://github.com/acme/widget/pull/5; post skipped: this host has no ingest configuration\n`,
		);
		expect(writes.posts).toHaveLength(0);
		expect(writes.statuses.map(({ state }) => state)).toEqual(["success"]);
		expect(writes.statuses[0]!.description).toEndWith(": passed");
	} finally {
		unstubAllGlobals();
	}
});

fakes(
	"a fork with no PR upstream records its status on its own PR, posting only where Kixel Quest serves it",
	async () => {
		const s = setup();
		const own: FakePull[] = [];
		const up: FakePull[] = [];
		const writes = onGitHub(s.repo, up, true, own);
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		try {
			const none = await quest("--root", s.repo, "review");
			expect(none.code, none.stderr).toBe(UNRECORDED);
			expect(none.stdout).toContain(
				"record skipped: no open PR from feature into main in upstream/widget or acme/widget\n",
			);

			// Another repository's PR in the fork is not the fork's own.
			own.push({ number: 4, body: "Theirs.", head: "stranger/widget" });
			const stranger = await quest("--root", s.repo, "review");
			expect(stranger.stdout).toContain("record skipped: no open PR from feature into main");

			own.push({ number: 5, body: "Own." });
			// The fork advanced during review. Its new commit exists only on the remote, with the same merge base.
			const origin = join(s.repo, "..", "origin.git");
			writes.liveForkTip = git(origin, "commit-tree", "main^{tree}", "-p", "main", "-m", "advance");
			const result = await quest("--root", s.repo, "review");
			expect(result.code, result.stderr).toBe(0);
			expect(git(s.repo, "rev-parse", `${writes.liveForkTip}^{commit}`)).toBe(writes.liveForkTip);
			writes.liveForkTip = undefined;

			expect(result.stdout).toContain(`record https://github.com/acme/widget/pull/5\n`);
			expect(writes.posts).toEqual([]);
			const head = git(s.repo, "rev-parse", "HEAD");
			// With nothing to post, the status is set once, as the run ends.
			expect(writes.statuses.map(({ sha, state }) => ({ sha, state }))).toEqual([{ sha: head, state: "success" }]);
			expect(writes.statuses[0]!.description).toEndWith(": passed");
			expect(writes.attestedIn).toEqual(["acme/widget"]);

			// A token that cannot push sets no status, so with no post either, nothing records the run.
			writes.forbidden = true;
			const outsider = await quest("--root", s.repo, "review");
			expect(outsider.code, outsider.stderr).toBe(UNRECORDED);
			expect(outsider.stdout).toContain(
				`record https://github.com/acme/widget/pull/5; status skipped: you cannot push to acme/widget, so only a maintainer's round counts\n`,
			);
			expect(writes.statuses).toHaveLength(1);
			writes.forbidden = false;

			// An upstream PR from the branch that opens during the round, after it was sized on the fork's, gets no status.
			const lists: number[] = [];
			writes.listing = (count) => {
				lists.push(count);
				if (lists.length === 4) up.push({ number: 12, body: "Up." });
			};
			const opened = await quest("--root", s.repo, "review");
			expect(lists).toHaveLength(4);
			expect(opened.code).toBe(1);
			expect(opened.stderr).toContain(
				"the round was sized for acme/widget#5, but feature's open PR is now https://github.com/upstream/widget/pull/12; review it again",
			);
			expect(writes.statuses).toHaveLength(1);
			writes.listing = undefined;
			up.length = 0;

			// A fetch that reads another base than the fork's, as through a mirror behind it, sets no status GitHub's
			// merge base would not bind.
			writes.liveForkTip = head;
			const mirrored = await quest("--root", s.repo, "review");
			expect(mirrored.code).toBe(1);
			expect(mirrored.stdout).toContain(
				`; status refused: GitHub's merge base of ${head} with acme/widget's main is ${head}, but this checkout reviewed it from `,
			);
			expect(writes.statuses).toHaveLength(1);
			writes.liveForkTip = undefined;

			// A fetched base behind the fork's, even with the same merge base, fails before any reviewer runs, since the
			// reviewers would read rules the fork may have changed.
			writes.forkBaseTip = "f".repeat(40);
			const calls = s.calls().length;
			const behind = await quest("--root", s.repo, "review");
			expect(behind.code).not.toBe(0);
			expect(behind.stderr).toContain(
				`but acme/widget's main is at ${"f".repeat(40)}; fetch main from acme/widget itself`,
			);
			expect(s.calls()).toHaveLength(calls);
			expect(writes.statuses).toHaveLength(1);
			writes.forkBaseTip = undefined;
			expect(writes.statuses[0]!.target_url).toMatch(/^https:\/\/github\.com\/acme\/widget\/compare\//);

			// A remote still naming the fork by a former name fetches from the fork, as GitHub names it now.
			const former = /^url\.(.+)\.insteadof /.exec(
				git(s.repo, "config", "--get-regexp", "^url\\..*\\.insteadof$"),
			)![1]!;
			git(s.repo, "config", "--add", `url.${former}.insteadOf`, "https://github.com/acme/widget-old.git");
			git(s.repo, "remote", "set-url", "origin", "https://github.com/acme/widget-old.git");
			const renamed = await quest("--root", s.repo, "review");
			expect(renamed.code, renamed.stderr).toBe(0);
			expect(renamed.stdout).toContain(`record https://github.com/acme/widget/pull/5\n`);
			expect(writes.statuses).toHaveLength(2);

			// A remote that fetches upstream and pushes to the fork reads upstream's base, which the fork's PR may not
			// share, so it records nothing there and names the remote to use instead.
			const local = /^url\.(.+)\.insteadof /.exec(git(s.repo, "config", "--get-regexp", "^url\\..*\\.insteadof$"))![1]!;
			git(s.repo, "config", "--unset-all", `url.${local}.insteadOf`);
			git(s.repo, "config", "--add", `url.${local}.insteadOf`, "https://github.com/upstream/widget.git");
			git(s.repo, "config", "--add", `url.${local}.pushInsteadOf`, "https://github.com/acme/widget.git");
			git(s.repo, "remote", "set-url", "origin", "https://github.com/upstream/widget.git");
			git(s.repo, "remote", "set-url", "--push", "origin", "https://github.com/acme/widget.git");
			write(s.repo, "src/lib.ts", "export const x = 9;\n");
			git(s.repo, "commit", "-qam", "another constant");
			const split = await quest("--root", s.repo, "review");
			expect(split.code, split.stderr).toBe(UNRECORDED);
			expect(split.stdout).toContain(
				"record skipped: no open PR from feature into main in upstream/widget; for a PR into acme/widget, pass a base on a remote that fetches from it\n",
			);
			expect(writes.attestedIn).toHaveLength(2);

			writes.privateFork = true;
			const before = writes.upstreamLists;
			const isolated = await quest("--root", s.repo, "review");
			expect(isolated.code, isolated.stderr).toBe(UNRECORDED);
			expect(isolated.stdout).toContain("pass a base on a remote that fetches from it");
			expect(writes.upstreamLists).toBe(before);
			expect(writes.attestedIn).toEqual(["acme/widget", "acme/widget"]);
		} finally {
			unstubAllGlobals();
		}
	},
);
