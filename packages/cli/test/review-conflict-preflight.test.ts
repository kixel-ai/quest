// Local reviews check the fetched base before spending a round, without merging it into the checkout.
import { afterEach, expect } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { accept, fakes, git, quest, reviewed, seatTwo, setup, UNRECORDED, write } from "./review-fakes";
import { moveBase, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllGlobals();
	unstubAllEnvs();
});

const local = (repo: string) => quest("--root", repo, "review", "--size", "S");

fakes("an unrelated change on the fetched base lets the local review proceed", async () => {
	const { repo, calls } = setup();
	moveBase(repo, (dir) => write(dir, "new.txt", "new\n"));
	const result = await local(repo);
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(reviewed(calls())).toHaveLength(1);
});

fakes("the base's quest driver settles competing link edits before review", async () => {
	const { repo, calls } = setup();
	const path = "quest/m0/x.md";
	const links = (...names: string[]) =>
		`# [S] Example\n\n## Goal\n\nDo it.\n\n## Related\n\n${names.map((name) => `- [${name}](/quest/${name}.md)\n`).join("")}`;
	moveBase(repo, (dir) => write(dir, path, links("a", "b", "c")));
	git(repo, "merge", "-q", "--no-edit", "origin/main");
	write(repo, path, links("a", "b", "x", "c"));
	git(repo, "commit", "-qam", "add link");
	moveBase(repo, (dir) => {
		write(dir, ".gitattributes", "quest/**/*.md merge=quest\n");
		write(dir, path, links("a", "c"));
	});
	const result = await local(repo);
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(reviewed(calls())).toHaveLength(1);
});

const generated = (path: string) => `[land.generated]\npaths = ["${path}"]\ncommand = ["regenerate"]\n`;

fakes("a conflict the fetched base declares regenerable lets review proceed", async () => {
	const { repo, calls } = setup();
	moveBase(repo, (dir) => {
		write(dir, "quest.toml", generated("src/lib.ts"));
		write(dir, "src/lib.ts", "generated on main\n");
	});
	const result = await local(repo);
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(reviewed(calls())).toHaveLength(1);
});

fakes("the queue can regenerate a protected file even though review cannot carry across it", async () => {
	seatTwo();
	const { repo, calls } = setup();
	const path = ".github/workflows/generated.yml";
	write(repo, path, "name: feature\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "generated workflow");
	moveBase(repo, (dir) => {
		write(dir, "quest.toml", generated(path));
		write(dir, path, "name: main\n");
	});
	const result = await local(repo);
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(reviewed(calls())).toHaveLength(2);
});

fakes("local review refuses only the unresolved paths before any probe or round and leaves Git untouched", async () => {
	const { repo, calls, probes } = setup();
	write(repo, "docs/a guide.md", "feature\n");
	write(repo, ".gitattributes", "src/lib.ts merge=union\n");
	write(repo, "quest.toml", generated("src"));
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "head");
	moveBase(repo, (dir) => {
		write(dir, "src/lib.ts", "change on main\n");
		write(dir, "docs/a guide.md", "main\n");
	});
	const snapshot = () => [
		git(repo, "show-ref", "--head"),
		git(repo, "ls-files", "--stage"),
		git(repo, "status", "--porcelain"),
		git(repo, "cat-file", "--batch-all-objects", "--batch-check"),
	];
	const before = snapshot();
	const result = await local(repo);
	expect(result.code, result.stderr).toBe(3);
	expect(result.stderr).toContain("merge origin/main first");
	expect(result.stderr).toContain('"docs/a guide.md"\n"src/lib.ts"');
	expect(calls()).toEqual([]);
	expect(probes()).toEqual([]);
	expect(snapshot()).toEqual(before);
});

fakes("a PR URL can still review a conflicting head", async () => {
	const { repo, calls } = setup();
	moveBase(repo, (dir) => write(dir, "src/lib.ts", "change on main\n"));
	const sha = git(repo, "rev-parse", "HEAD");
	git(repo, "push", "-q", "origin", "HEAD:refs/pull/7/head");
	onGitHub(repo, [{ number: 7, body: "", sha }]);
	const result = await quest("--root", repo, "review", "https://github.com/acme/widget/pull/7");
	expect(result.code, result.stderr).toBe(0);
	expect(reviewed(calls()).length).toBeGreaterThan(0);
});

fakes("a newly conflicting base blocks the next local round but leaves acceptance alone", async () => {
	const { repo, calls } = setup();
	onGitHub(repo, [{ number: 7, body: "" }]);
	const first = await local(repo);
	expect(first.code, first.stderr).toBe(0);
	const count = calls().length;
	moveBase(repo, (dir) => write(dir, "src/lib.ts", "change on main\n"));
	const next = await local(repo);
	expect(next.code, next.stderr).toBe(3);
	expect(next.stderr).toContain('"src/lib.ts"');
	const accepted = await accept(repo, "Accepted in the fixture.");
	expect(accepted.code, accepted.stderr).toBe(0);
	expect(calls()).toHaveLength(count);
});

fakes("shallow history without a common ancestor warns before the usual no-history refusal", async () => {
	const { repo, calls } = setup();
	write(repo, ".git/shallow", `${git(repo, "rev-parse", "HEAD")}\n`);
	const result = await local(repo);
	expect(result.code).toBe(3);
	expect(result.stderr).toContain("shallow");
	expect(result.stderr).toContain("HEAD shares no history with origin/main");
	expect(calls()).toEqual([]);
});

fakes("a partial clone needs the missing merge inputs locally and can review once they are fetched", async () => {
	const { repo, calls } = setup();
	const origin = git(repo, "remote", "get-url", "origin");
	git(origin, "config", "uploadpack.allowFilter", "true");
	git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
	const path = "src/lib.ts";
	const lines = "first\nsecond\nthird\n";
	moveBase(repo, (dir) => write(dir, path, lines));
	const clone = join(repo, "..", "partial");
	git(repo, "clone", "-q", "--filter=blob:none", pathToFileURL(origin).href, clone);
	git(clone, "switch", "-qc", "feature");
	write(clone, path, lines.replace("first", "ours"));
	git(clone, "commit", "-qam", "feature");
	moveBase(repo, (dir) => write(dir, path, lines.replace("third", "theirs")));
	const missing = await local(clone);
	expect(missing.code, missing.stderr).toBe(3);
	expect(missing.stderr).toContain("partial clone");
	expect(calls()).toEqual([]);
	expect(git(clone, "rev-list", "--objects", "--missing=print", "origin/main")).toMatch(/^\?/m);
	git(clone, "fetch", "-q", "--refetch", "--no-filter", "origin", "main");
	const result = await local(clone);
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(reviewed(calls())).toHaveLength(1);
});
