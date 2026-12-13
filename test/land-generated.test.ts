// `[land.generated]`: the host's merge for a generate pass, the pass itself as `quest land fix` runs it in the fixer's
// sandbox, and the host's check of what it returns.
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";

import { describe, expect, test } from "bun:test";

import {
	fix,
	FIX_RESULT,
	type FixResult,
	GENERATE_BRANCH,
	GENERATE_INPUT,
	GENERATOR,
	parseFixResult,
	relayGenerator,
} from "../packages/cli/src/land-fix";
import { prepare } from "../packages/cli/src/land-fixer";
import { spawnPiped } from "../packages/cli/src/program";
import {
	GenerateRefusal,
	generatedBy,
	generatedHead,
	generation,
	type Generation,
} from "../packages/cli/src/land-generated";
import { tempDir } from "./fixture";
import { commit, git, repository } from "./git-history";
import { questOnPath } from "./land-shared";
import { stubEnv } from "./stubs";

questOnPath();

const MANIFEST = (command: string) =>
	`[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", ${JSON.stringify(command)}]\n`;
/** Regenerates `nix/hash` from `lock`, as a Nix hash follows its lockfile, and leaves a stray file the pass never commits. */
const REGENERATE = "mkdir -p nix && cat lock > nix/hash && echo stray > stray.txt";

/**
 * A base declaring `nix` generated from `lock`, and a PR branched before the base moved: with `conflict`, both edit the
 * generated `nix/hash`; with `code`, both also edit `code.txt`, which is not generated.
 */
function history({ conflict = true, code = false } = {}) {
	const root = repository();
	commit(root, { "quest.toml": MANIFEST(REGENERATE), lock: "1\n", "nix/hash": "1\n", "code.txt": "one\n" });
	git(root, "switch", "-q", "-c", "pr");
	const head = commit(root, {
		lock: "2\n",
		...(conflict ? { "nix/hash": "2\n" } : {}),
		...(code ? { "code.txt": "pr\n" } : {}),
		// The PR's own command never runs: only the base's manifest counts.
		"quest.toml": MANIFEST("touch pwned"),
	});
	git(root, "switch", "-q", "main");
	const base = commit(root, {
		"nix/hash": "base\n",
		"other.txt": "base\n",
		...(code ? { "code.txt": "base\n" } : {}),
	});
	return { root, head, base };
}

describe("generation", () => {
	test("merges the base, taking its side of a conflict only in declared paths, with the base's command", () => {
		const { root, head, base } = history();
		const pass = generation(root, head, base) as Generation;
		expect(pass.generated).toEqual({ paths: ["nix"], command: ["sh", "-c", REGENERATE] });
		expect(pass.parents).toEqual([head, base]);
		expect(git(root, "rev-parse", `${pass.merge}^1`, `${pass.merge}^2`).split("\n")).toEqual([head, base]);
		expect(git(root, "show", `${pass.merge}:nix/hash`)).toBe("base");
		expect(git(root, "show", `${pass.merge}:lock`)).toBe("2");
		expect(git(root, "show", `${pass.merge}:other.txt`)).toBe("base");
	});

	test("leaves a conflict outside the declared paths, or a gitlink in them, to the fixer", () => {
		const { root, head, base } = history({ code: true });
		expect(generation(root, head, base)).toEqual({
			not: "the merge conflicts at code.txt, which [land.generated] leaves to the fixer",
		});

		const linked = history({ conflict: false });
		const gitlink = (sha: string) => {
			git(linked.root, "update-index", "--add", "--cacheinfo", `160000,${sha},nix/sub`);
			git(linked.root, "commit", "-qm", "gitlink");
			return git(linked.root, "rev-parse", "HEAD");
		};
		git(linked.root, "switch", "-q", "pr");
		const pr = gitlink("a".repeat(40));
		git(linked.root, "switch", "-q", "main");
		const main = gitlink("b".repeat(40));
		expect(generation(linked.root, pr, main)).toEqual({
			not: "the merge conflicts at nix/sub, which [land.generated] leaves to the fixer",
		});
	});

	test("regenerates on the head itself when it already holds the base, and needs the base to declare one", () => {
		const { root, head, base } = history({ conflict: false });
		git(root, "switch", "-q", "pr");
		const merged = commit(root, {});
		git(root, "merge", "-q", "--no-edit", base);
		const holding = git(root, "rev-parse", "HEAD");
		expect(generation(root, holding, base)).toMatchObject({ merge: holding, parents: [holding] });
		expect(merged).not.toBe(holding);
		// The PR's own [land.generated] counts for nothing when the base declares none.
		git(root, "switch", "-q", "main");
		const bare = commit(root, { "quest.toml": null });
		expect(generation(root, head, bare)).toEqual({ not: `${bare} declares no [land.generated]` });
	});

	test("fails loud on a base whose manifest is invalid", () => {
		const { root, head } = history();
		const broken = commit(root, { "quest.toml": "[land.generated]\npaths = []\n" });
		expect(() => generation(root, head, broken)).toThrow(`quest.toml at ${broken} is invalid`);
	});
});

describe("a generate pass", () => {
	/** The fixer's checkout of a pass, as the watcher prepares it, and the pass `quest land fix` runs there. */
	async function pass(options: { conflict?: boolean } = {}) {
		const { root, head, base } = history(options);
		const generated = generation(root, head, base) as Generation;
		const state = tempDir();
		const checkout = tempDir();
		const packs = prepare(
			root,
			checkout,
			[`${head}:refs/heads/pr-1`, `${generated.merge}:refs/heads/${GENERATE_BRANCH}`],
			{ ref: "main", sha: base },
		);
		writeFileSync(join(checkout, ".git", GENERATE_INPUT), JSON.stringify(generated.generated));
		const log = join(tempDir(), "failure.log");
		writeFileSync(log, "FAIL nix hash mismatch\n");
		const run = () => fix(checkout, log, [1], "no-such-agent");
		const result = () => parseFixResult(readFileSync(join(checkout, FIX_RESULT), "utf8"), [1], [])[0]!;
		/** Commit `edit` on the pass's branch from `from`, as a pass that went wrong would, and its result naming it. */
		const tampered = (edit: () => void, from = generated.merge): FixResult => {
			git(checkout, "checkout", "-q", "-f", "-B", GENERATE_BRANCH, from);
			edit();
			git(checkout, "commit", "-q", "--allow-empty", "-m", "tampered");
			const head = git(checkout, "rev-parse", "HEAD");
			return { number: 1, action: "fixed", head, reason: "regenerated the declared files", agent: GENERATOR };
		};
		/** Stage `text` at `path` in the checkout. */
		const write = (path: string, text: string) => {
			writeFileSync(join(checkout, path), text);
			git(checkout, "add", "--", path);
		};
		const collect = (found = result(), conflict = options.conflict ?? true) =>
			generatedHead(root, state, 1, generated, checkout, packs, found, conflict);
		return { root, head, base, generated, state, checkout, packs, run, result, tampered, write, collect };
	}

	test("runs the base's command with no agent, and the host commits only the declared paths on its parents", async () => {
		const { root, head, base, state, checkout, run, result, collect } = await pass();
		await run();
		const found = result();
		expect(found).toMatchObject({ number: 1, action: "fixed", agent: GENERATOR });
		expect(git(checkout, "rev-parse", `refs/heads/${GENERATE_BRANCH}`)).toBe(
			found.action === "fixed" ? found.head : "",
		);
		// The command's stray file stays out of the commit, and the PR's own command never ran.
		expect(git(checkout, "ls-tree", "-r", "--name-only", GENERATE_BRANCH)).not.toContain("stray.txt");
		expect(git(checkout, "status", "--porcelain")).not.toContain("pwned");

		const published = collect();
		expect(published).toEqual({
			kind: "regenerated",
			result: {
				number: 1,
				action: "fixed",
				head: expect.stringMatching(/^[0-9a-f]{40}$/),
				reason: "regenerated nix with the base's [land.generated] command",
				agent: GENERATOR,
			},
		});
		const sha =
			published.kind === "regenerated" && published.result.action === "fixed" ? published.result.head : "";
		expect(git(root, "rev-parse", `${sha}^1`, `${sha}^2`).split("\n")).toEqual([head, base]);
		expect(git(root, "show", `${sha}:nix/hash`)).toBe("2");
		expect(git(root, "log", "-1", "--format=%an", sha)).toBe("moq-bot");
		expect(generatedBy(state, 1, sha)).toEqual({ kind: "generated", parents: [head, base], earlier: [] });
		expect(generatedBy(state, 1, head)).toBeUndefined();
	});

	test("rejects an agent's result, an undeclared edit, a gitlink, and a commit off the host's merge", async () => {
		const { base, checkout, run, result, tampered, write, collect, generated, root, state, packs } = await pass();
		await run();
		/** The host refuses `found` as the sandbox's fault, which spends the pass. */
		const refused = (found: FixResult, why: string) => {
			expect(() => collect(found)).toThrow(GenerateRefusal);
			expect(() => collect(found)).toThrow(why);
		};
		refused({ ...result(), agent: "claude" }, "an older quest land fix ran an agent");
		refused({ ...result(), model: "opus" }, "an older quest land fix ran an agent");
		const undeclared = tampered(() => write("code.txt", "edited\n"));
		refused(undeclared, "the generate pass changed code.txt, which [land.generated] does not declare");
		const linked = tampered(() =>
			git(checkout, "update-index", "--add", "--cacheinfo", `160000,${"c".repeat(40)},nix/sub`),
		);
		refused(linked, "the generate pass changed the gitlink nix/sub");
		// Only the tree counts, so a commit off the merge fails as the files it changes from it.
		const away = tampered(() => write("nix/hash", "away\n"), base);
		refused(away, "the generate pass changed lock, which [land.generated] does not declare");
		// A merge the host cannot read fails loud rather than reading as no change, as the host's error, not the pass's.
		const lost = { ...generated, merge: "f".repeat(40) };
		const declared = tampered(() => write("nix/hash", "declared\n"));
		let error: unknown;
		try {
			generatedHead(root, state, 1, lost, checkout, packs, declared, true);
		} catch (caught) {
			error = caught;
		}
		expect(String(error)).toContain("git diff-tree");
		expect(error).not.toBeInstanceOf(GenerateRefusal);
	});

	test("a failed build's pass that changes nothing is unchanged, but a conflict's still settles it", async () => {
		const stale = await pass({ conflict: false });
		const unchanged = stale.tampered(() => {});
		expect(stale.collect(unchanged)).toEqual({ kind: "unchanged" });
		// The base's side of a conflict that the command reproduces is still the conflict's resolution.
		const settled = await pass();
		const same = settled.tampered(() => {});
		expect(settled.collect(same)).toMatchObject({
			kind: "regenerated",
			result: { action: "fixed", agent: GENERATOR },
		});
	});

	/** Run the pass with `command` in place of the base's. */
	const runWith = async (command: string[]) => {
		const it = await pass();
		writeFileSync(join(it.checkout, ".git", GENERATE_INPUT), JSON.stringify({ paths: ["nix"], command }));
		await it.run();
		return it;
	};

	test.skipIf(process.platform === "win32")(
		"runs a multi-call program under the name the command gives it",
		async () => {
			const bin = tempDir();
			symlinkSync(process.execPath, join(bin, "multi-tool"));
			stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
			const { checkout } = await runWith([
				"multi-tool",
				"-e",
				"require('fs').writeFileSync('nix/hash', process.argv0)",
			]);
			expect(git(checkout, "show", `${GENERATE_BRANCH}:nix/hash`)).toBe("multi-tool");
		},
	);

	test("passes empty arguments through, as the manifest allows them", async () => {
		const { checkout } = await runWith(["sh", "-c", 'printf "[%s]" "$1" > nix/hash', "sh", ""]);
		expect(git(checkout, "show", `${GENERATE_BRANCH}:nix/hash`)).toBe("[]");
	});

	test("fails when the command fails, so the watcher hands the PR to the fixer", async () => {
		const { checkout, run } = await pass();
		writeFileSync(
			join(checkout, ".git", GENERATE_INPUT),
			JSON.stringify({ paths: ["nix"], command: ["sh", "-c", "exit 3"] }),
		);
		await expect(run()).rejects.toThrow("the [land.generated] command exited 3");
		expect(existsSync(join(checkout, FIX_RESULT))).toBe(false);
		writeFileSync(
			join(checkout, ".git", GENERATE_INPUT),
			JSON.stringify({ paths: ["nix"], command: ["sh", "-c", "kill -TERM $$"] }),
		);
		await expect(run()).rejects.toThrow("the [land.generated] command exited on SIGTERM");
		expect(existsSync(join(checkout, FIX_RESULT))).toBe(false);
	});
});

describe("a generator's exit", () => {
	/** Relay a command that has already exited, its output still unread in the pipes, as a fast child leaves it. */
	async function exited(script: string) {
		const child = spawnPiped(["sh", "-c", script], { stdin: "ignore", env: process.env, detached: false });
		await child.exited;
		const capture = () => {
			const stream = new PassThrough();
			let text = "";
			stream.on("data", (chunk: Buffer) => (text += chunk));
			return { stream, text: () => text };
		};
		const [out, err] = [capture(), capture()];
		const relayed = relayGenerator(child, out.stream, err.stream).then(
			() => "ok",
			(error: Error) => error.message,
		);
		return { result: await relayed, out: out.text(), err: err.text() };
	}

	test("still drains both pipes and reports the status of a child that exited before it was awaited", async () => {
		const script = (exit: string) => `printf out; printf err >&2; ${exit}`;
		expect(await exited(script("exit 0"))).toEqual({ result: "ok", out: "out", err: "err" });
		expect(await exited(script("exit 3"))).toEqual({
			result: "the [land.generated] command exited 3",
			out: "out",
			err: "err",
		});
		expect(await exited(script("kill -TERM $$"))).toEqual({
			result: "the [land.generated] command exited on SIGTERM",
			out: "out",
			err: "err",
		});
	});
});
