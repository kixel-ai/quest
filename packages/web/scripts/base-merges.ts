// Writes test/base-merges.json: pull requests that merged their base, each merge made by real `git merge`, so the
// review lookup's tests check quest's judgment of a clean merge against git's own rather than against a fake's.
//
//   bun scripts/base-merges.ts
//
// Each case is a base commit, the pull request's reviewed commit on it, the base's next commit, and the pull request's
// merge of that into its branch, with every file of each, and whether that merge is the one git made unaided.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const lines = (n: number, tag = "") => Array.from({ length: n }, (_, i) => `line ${i + 1}${tag}\n`).join("");
const edit = (text: string, line: number, to: string) =>
	text
		.split("\n")
		.map((l, i) => (i === line - 1 ? to : l))
		.join("\n");

const BASE = {
	"README.md": "# Example\n",
	"app.ts": lines(12),
	"lib.ts": lines(6, " of lib"),
};

interface Case {
	name: string;
	/** The pull request's changes on the base, and the base's next ones. */
	pr: Record<string, string>;
	main: Record<string, string>;
	/** Resolves a conflict, or changes what git merged, before committing the merge. */
	after?: (files: Record<string, string>) => Record<string, string>;
}

const app = BASE["app.ts"];
const CASES: Case[] = [
	// Each side changed a file the other did not.
	{ name: "clean", pr: { "app.ts": edit(app, 2, "pull request") }, main: { "lib.ts": "lib moved on\n" } },
	// Both changed one file a line apart, which git merges by lines, and within each other's diff context, so the
	// merged head's diff from the base differs from the reviewed one's.
	{
		name: "line merge",
		pr: { "app.ts": edit(app, 4, "pull request") },
		main: { "app.ts": edit(app, 6, "main") },
	},
	// Both changed one line, which conflicts, and the merge commits a resolution of its own.
	{
		name: "resolved conflict",
		pr: { "app.ts": edit(app, 6, "pull request") },
		main: { "app.ts": edit(app, 6, "main") },
		after: (files) => ({ ...files, "app.ts": edit(app, 6, "both") }),
	},
	// A clean merge that also adds a line no side had.
	{
		name: "evil merge",
		pr: { "app.ts": edit(app, 2, "pull request") },
		main: { "lib.ts": "lib moved on\n" },
		after: (files) => ({ ...files, "lib.ts": `${files["lib.ts"]}added in the merge\n` }),
	},
];

function git(dir: string, ...args: string[]): { status: number | null; out: string } {
	const done = spawnSync("git", args, {
		cwd: dir,
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
	});
	if (done.error) throw done.error;
	return { status: done.status, out: done.stdout };
}

function must(dir: string, ...args: string[]): string {
	const done = git(dir, ...args);
	if (done.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
	return done.out;
}

/** Every file of the commit `ref`. */
function files(dir: string, ref: string): Record<string, string> {
	const paths = must(dir, "ls-tree", "-r", "--name-only", ref).split("\n").filter(Boolean);
	return Object.fromEntries(paths.map((path) => [path, must(dir, "show", `${ref}:${path}`)]));
}

function write(dir: string, changes: Record<string, string>): void {
	for (const [path, text] of Object.entries(changes)) {
		spawnSync("mkdir", ["-p", join(dir, path, "..")]);
		writeFileSync(join(dir, path), text);
	}
	must(dir, "add", "-A");
}

const out = CASES.map((c) => {
	const dir = mkdtempSync(join(tmpdir(), "base-merges-"));
	try {
		must(dir, "init", "-q", "-b", "main");
		must(dir, "config", "user.name", "Fixture");
		must(dir, "config", "user.email", "fixture@example.com");
		write(dir, BASE);
		must(dir, "commit", "-q", "-m", "base");
		must(dir, "checkout", "-q", "-b", "feature");
		write(dir, c.pr);
		must(dir, "commit", "-q", "-m", "pull request");
		must(dir, "checkout", "-q", "main");
		write(dir, c.main);
		must(dir, "commit", "-q", "-m", "main");
		must(dir, "checkout", "-q", "feature");
		// merge-ort, as `git merge` and GitHub's update-branch run it.
		const merged = git(dir, "merge", "-q", "--no-edit", "-s", "ort", "main").status === 0;
		if (c.after) {
			const tree = Object.fromEntries(
				Object.keys(files(dir, "main")).map((path) => [path, readFileSync(join(dir, path), "utf8")]),
			);
			write(dir, c.after(tree));
			// A conflict leaves the merge to commit; a clean one is amended.
			must(dir, "commit", "-q", "--no-edit", ...(merged ? ["--amend"] : []));
		} else if (!merged) throw new Error(`${c.name}: git could not merge it`);
		return {
			name: c.name,
			clean: merged && c.after === undefined,
			base: files(dir, "main~1"),
			reviewed: files(dir, "feature~1"),
			main: files(dir, "main"),
			merged: files(dir, "feature"),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

writeFileSync(new URL("../test/base-merges.json", import.meta.url), `${JSON.stringify(out, null, "\t")}\n`);
