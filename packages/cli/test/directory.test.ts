// Holds the directory `quest hook` judges a command in to the one the shell runs it in. Each seeded line moves about a
// few repositories and ends in a command that only one of them makes a rule refuse. What the rules refuse says where
// they take it to run, which must be where a small model of the shell's directory and stack, and the shell itself, have it.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ScriptSyntax, simpleCommands } from "@kixel-ai/quest-core/command";
import * as fc from "fast-check";
import { enterDirs, follow, known } from "../src/quest/directory";
import { broken, RULES } from "../src/quest/rules";
import { initRepository, tempDir } from "./fixture";
import { oracleShell, startOracle } from "./shell-oracle";

/** What a line does before its last command: each step moves the shell, or is a list of steps in a shell of its own. */
type Step =
	| { kind: "cd" | "pushd" | "piped" | "background" | "skipped"; to: string }
	/** A `cd` to what the shell computes, perhaps with a `..` after it. */
	| { kind: "substituted" | "variable"; to: string; up: boolean }
	| { kind: "popd" }
	| { kind: "subshell" | "substitution"; steps: Joined[] }
	/** A branch on a condition only the shell can tell, with the other one's steps if it has any. */
	| { kind: "if"; taken: boolean; steps: Joined[]; otherwise: Joined[] | null }
	/** A loop, which leaves after `steps` the first time when steps it never reaches follow them. */
	| { kind: "loop"; times: number; steps: Joined[]; unreached: Joined[] | null }
	/** A function, and what comes between its definition and its call, if it is called. */
	| { kind: "function"; steps: Joined[]; between: Joined[]; called: boolean };
type Joined = { step: Step; join: "; " | " && " | "\n" };
/**
 * A line: its steps, then the command. That can be in a subshell or a branch, after the steps `before`; in a loop that
 * runs twice, between `before` and `after`; or in a function, after `before`, which is called after `after`.
 */
interface Line {
	steps: Joined[];
	inner: { kind: "subshell" | "if" | "loop" | "function"; before: Joined[]; after: Joined[] } | null;
	/** The command, which reads a file where it runs, or pushes, perhaps from the directory its `-C` names. */
	last: "gh" | { from: string | null };
}

/** The repositories, each with its own default branch and its own comment file. */
const NAMES = ["top", "a", "b", "c"];

function maze(): { paths: Record<string, string>; top: string } {
	const top = realpathSync.native(tempDir());
	const paths: Record<string, string> = { top, a: join(top, "a"), b: join(top, "a", "b"), c: join(top, "c") };
	for (const [name, dir] of Object.entries(paths)) {
		mkdirSync(dir, { recursive: true });
		initRepository(dir);
		execFileSync("git", ["-C", dir, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/base-${name}`]);
		// A file that is missing would be refused too.
		for (const each of NAMES)
			writeFileSync(join(dir, `only-${each}.md`), each === name ? "Maintainer decision: land it\n" : "Done.\n");
	}
	symlinkSync(paths.b!, join(top, "link"), "junction");
	return { paths, top };
}

/** Where the hook takes the last command of each line to run, as a name in the maze, or null when that is unknown. */
const ends = (lines: readonly string[], syntax: ScriptSyntax) => {
	const { paths, top } = maze();
	return lines.map((line) => {
		const last = follow(
			simpleCommands(line.replaceAll("$TOP", top.replaceAll("\\", "/")), syntax),
			syntax,
			known(top),
		).at(-1)!;
		return [
			line,
			last.known ? (NAMES.find((name) => realpathSync.native(last.path) === paths[name]) ?? last.path) : null,
		];
	});
};
const told = (lines: Record<string, string | null>, syntax: ScriptSyntax) =>
	expect(ends(Object.keys(lines), syntax)).toEqual(Object.entries(lines));

test("a cd to a path the shell computes leads nowhere known, whatever follows it", () => {
	told(
		{
			'cd "$(git rev-parse --show-toplevel)/.." && git push': null,
			'cd "$X/.." && git push': null,
			"cd a*/.. && git push": null,
			"cd {a,c}/.. && git push": null,
			"cd ~nobody/.. && git push": null,
			"cd ../gone/.. && git push": null,
			"cd a/b/.. && git push": "a",
			'cd "$X/.." && cd $TOP/c && git push': "c",
		},
		"posix",
	);
});

test("a cd that may not run leaves the directory unknown, unless every outcome leads to the same place", () => {
	told(
		{
			'pushd c; if test -n "$A"; then cd $TOP/a; fi; git push': null,
			"if x; then cd a; fi; git push": null,
			"if x; then cd a && git push; fi": null,
			"if x; then cd a; cd ..; fi; git push": "top",
			"if x; then (cd a); fi; git push": "top",
			"if cd a; then git push": "a",
			"if x; then cd a; else git push": null,
			"x && cd a; git push": null,
			"x && cd a && git push": "a",
			"x && { cd a; git push": "a",
			"x || cd a; git push": null,
			"cd a || exit 1; git push": "a",
			"x && cd a || exit 1; git push": "a",
			"x || { echo no; exit 1; }; git push": "top",
			"! cd $X; git push": null,
			"case x in a) cd a;; esac; git push": null,
			"case x in a) cd a;; b) git push": null,
			"case x in a) x;; esac; git push": "top",
			"for i in 1; do cd a; done; git push": null,
			"for i in 1; do git push; cd a; done": null,
			"for i in 1; do cd a; x && break; cd ..; done; git push": null,
			"for i in 1; do cd a; cd ..; done; git push": "top",
			"for i in 1; do cd $TOP/a; git push": "a",
			"while read x; do (cd a); done; git push": "top",
			"{ cd a; }; git push": "a",
			"{ cd a; } | x; git push": null,
			"cd a &&\nx &\ngit push": null,
			"cd a &&\nx; git push": "a",
			"coproc { cd a; }; git push": null,
			'case x in "a")if x; then cd a; fi;; esac; git push': null,
			[`${"while x; do ".repeat(60)}cd a; ${"done; ".repeat(60)}git push`]: null,
			"time cd a; git push": "a",
			"env cd a; git push": null,
			"env -C a git push": "top",
			"env -C a git status; git push": "top",
			"sudo -D a git push": "top",
			"sudo -C 3 git push": "top",
			"bun -C a run quest check": "top",
			"f() { cd a; }; cd $TOP/c; f; git push": null,
			"f() { git push; }": "top",
			"f() { (cd a); }; f; git push": "top",
			"function f { cd a; }; git push": null,
		},
		"posix",
	);
	const { paths, top } = maze();
	expect(enterDirs(known(top), ["a"], "posix")).toEqual(known(paths.a!));
	expect(enterDirs(known(top), ["a", "b"], "posix")).toEqual(known(paths.b!));
	expect(enterDirs(known(top), ["missing"], "posix")).toEqual({ known: false });
	// What is defined later can be called from a body before it.
	const line = "f() { cd $TOP/a; g; git push; }; g() { cd c; }; f";
	const commands = simpleCommands(line.replaceAll("$TOP", top), "posix");
	const push = commands.findIndex(({ argv }) => argv[1] === "push");
	expect(follow(commands, "posix", known(top))[push]).toEqual({ known: false });
	told(
		{
			"if ($x) { cd a }; git push": null,
			"if ($x) { cd a; cd .. }; git push": "top",
			"try { cd a; x; cd .. } catch { }; git push": null,
			"1..2 | % { cd a }; git push": null,
			"& { cd a }; git push": "a",
			"cd -Path a; git push": "a",
			"cd..; git push": null,
			"cd\\; git push": null,
			// An ambiguous prefix, which fails.
			"cd -P a; git push": null,
			"cd a | Out-Null; git push": "a",
			"$f = { cd a }; & $f; git push": null,
			'echo "$(cd a)"; git push': null,
		},
		"powershell",
	);
	told(
		{
			"cd a && git push": "a",
			"cd /d $TOP/a && git push": "a",
			"if exist x (cd a) & git push": null,
			"if exist x cd a & git push": null,
			"cd %X%\\.. && git push": null,
			"cd & git push": "top",
			"cd.. & git push": null,
		},
		"cmd",
	);
});

const command = (last: Line["last"], name: string) =>
	last === "gh"
		? `gh pr comment 5 -R o/r --body-file only-${name}.md`
		: `git ${last.from === null ? "" : `-C '${last.from}' `}push origin HEAD:refs/heads/base-${name}`;

for (const syntax of ["posix", "powershell"] as const) {
	const posix = syntax === "posix";
	const shell = oracleShell(syntax);

	const write = (steps: Joined[], depth = 0): string =>
		steps.map(({ step, join }) => text(step, depth) + join).join("");
	const branch = (taken: boolean, body: string, otherwise?: string) =>
		posix
			? `if test ${taken ? "-n" : "-z"} x; then ${body}; ${otherwise === undefined ? "" : `else ${otherwise}; `}fi`
			: `if (${taken ? 1 : 0}) { ${body} }${otherwise === undefined ? "" : ` else { ${otherwise} }`}`;
	const loop = (times: number, body: string) => {
		const items = [1, 2].slice(0, times);
		return posix
			? `for i in ${items.join(" ")}; do ${body}; done`
			: `foreach ($i in @(${items.join(", ")})) { ${body} }`;
	};
	const define = (name: string, body: string) => (posix ? `${name}() { ${body}; }` : `function ${name} { ${body} }`);
	const text = (step: Step, depth: number): string => {
		const body = (steps: Joined[]) => `${write(steps, depth + 1)}true`;
		switch (step.kind) {
			case "cd":
			case "pushd":
				return `${step.kind} '${step.to}'`;
			case "substituted":
				return `cd "$(echo '${step.to}')${step.up ? "/.." : ""}"`;
			case "variable": {
				const move = `cd "$X${step.up ? "/.." : ""}"`;
				return posix ? `{ X='${step.to}'; ${move}; }` : `$X = '${step.to}'; ${move}`;
			}
			case "piped":
				return `cd '${step.to}' | ${posix ? "true" : "Out-Null"}`;
			case "background":
				return `cd '${step.to}' & true`;
			case "skipped":
				return `{ true || cd '${step.to}'; }`;
			case "popd":
				return "popd";
			case "subshell":
				return `${posix ? "(" : "& {"} ${body(step.steps)} ${posix ? ")" : "}"}`;
			case "substitution":
				// PowerShell parses no line break between the statements of a substitution in a string.
				return `echo "$(${posix ? body(step.steps) : body(step.steps).replaceAll("\n", "; ")})"`;
			case "if":
				return branch(step.taken, body(step.steps), step.otherwise === null ? undefined : body(step.otherwise));
			case "loop":
				return loop(step.times, body(step.steps) + (step.unreached === null ? "" : `; break; ${body(step.unreached)}`));
			case "function": {
				const name = `f${depth}`;
				const all = `${define(name, body(step.steps))}; ${write(step.between, depth + 1)}${step.called ? name : "true"}`;
				return posix ? `{ ${all}; }` : all;
			}
		}
	};
	const written = ({ steps, inner, last }: Line, name: string) => {
		const run = command(last, name);
		if (inner === null) return write(steps) + run;
		const before = write(inner.before) + run;
		const after = write(inner.after);
		switch (inner.kind) {
			case "subshell":
				return `${write(steps)}${posix ? "(" : "& {"} ${before}${posix ? ")" : " }"}`;
			case "if":
				return write(steps) + branch(true, before);
			case "loop":
				return write(steps) + loop(2, `${before}\n${after}true`);
			case "function": {
				const all = `${define("f", before)}\n${after}f`;
				// What `&&` skips must not leave the call without its function.
				return write(steps) + (steps.at(-1)?.join === " && " ? `{ ${all}; }` : all);
			}
		}
	};

	/** Where the model has a shell, as its `cd` spells it, and the directories it would return to. */
	interface Shell {
		cwd: string;
		stack: string[];
	}
	const isDirectory = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
	/**
	 * `path` from `cwd` with each `..` dropping the name before it, as a shell reads its own `cd`, or null where Bash
	 * finds no directory for a `..` to leave.
	 */
	const spelled = (cwd: string, path: string): string | null => {
		const rooted = /^(?:\/|[A-Za-z]:)/.test(path);
		const names = rooted ? [] : cwd.split(/[\\/]/);
		for (const name of path.split(/[\\/]/))
			if (name === "..") {
				if (posix && !isDirectory(names.join("/") || "/")) return null;
				// The root, or its drive, has no parent to leave for.
				if (names.length > 1) names.pop();
			} else if (name !== ".") names.push(name);
		return names.length === 1 ? `${names[0]}/` : names.join("/");
	};
	/** Run `steps` in `at`, and tell whether the command after them runs. */
	const runs = (steps: Joined[], at: Shell): boolean => {
		let ok = true;
		let joined: string = "; ";
		let before = { ...at };
		for (const { step, join } of steps) {
			if (joined !== " && ") before = { cwd: at.cwd, stack: [...at.stack] };
			// The `&` takes every step `&&` joins to this one with it, and the `true` after it runs here.
			if (step.kind === "background") {
				Object.assign(at, before);
				ok = true;
			} else if (joined !== " && " || ok) ok = take(step, at);
			joined = join;
		}
		return joined !== " && " || ok;
	};
	const take = (step: Step, at: Shell): boolean => {
		if (step.kind === "popd") {
			const back = at.stack.pop();
			at.cwd = back ?? at.cwd;
			return back !== undefined;
		}
		if (step.kind === "if") {
			const steps = step.taken ? step.steps : step.otherwise;
			return steps === null || runs(steps, at);
		}
		if (step.kind === "loop") {
			let ok = true;
			for (let i = 0; i < step.times; i++) {
				ok = runs(step.steps, at);
				if (step.unreached !== null) return true;
			}
			return ok;
		}
		if (step.kind === "function") return runs(step.between, at) && (!step.called || runs(step.steps, at));
		if ("steps" in step) {
			// PowerShell runs both in the shell itself. The `echo` holding a substitution succeeds whatever that does.
			const ok = runs(step.steps, posix ? { cwd: at.cwd, stack: [...at.stack] } : at);
			return ok || step.kind === "substitution";
		}
		if (step.kind === "skipped" || (posix && step.kind === "piped")) return true;
		const to = spelled(at.cwd, "up" in step && step.up ? `${step.to}/..` : step.to);
		if (to === null) return false;
		if (step.kind === "pushd" && (!posix || isDirectory(to))) at.stack.push(at.cwd);
		if (!isDirectory(to)) return false;
		at.cwd = to;
		return true;
	};
	/** Where the model runs the line's command each time, without links, null where git fails. */
	const modelled = ({ steps, inner, last }: Line, start: string): (string | null)[] => {
		const at: Shell = { cwd: start, stack: [] };
		const places: (string | null)[] = [];
		if (!runs(steps, at)) return places;
		if (inner?.kind === "function" && !runs(inner.after, at)) return places;
		for (let i = 0; i < (inner?.kind === "loop" ? 2 : 1); i++) {
			if (runs(inner?.before ?? [], at)) places.push(from(at.cwd, last));
			if (inner?.kind === "loop") runs(inner.after, at);
		}
		return places;
	};
	/** Where the command works, run in `cwd`, as the system follows `git -C`'s path; null where git would fail. */
	const from = (cwd: string, last: Line["last"]): string | null => {
		const path = last === "gh" || last.from === null ? "." : last.from;
		const at = /^(?:\/|[A-Za-z]:)/.test(path) ? path : `${cwd}/${path}`;
		return isDirectory(at) ? realpathSync.native(at) : null;
	};

	/**
	 * Whether the hook must follow every step: a literal `cd` to a directory that is there, or a branch or loop of them
	 * whose every outcome is where it started, with none hanging on the success of anything but a `cd`.
	 */
	const literal = ({ steps, inner, last }: Line, start: string): boolean => {
		const at: Shell = { cwd: start, stack: [] };
		const returns = (steps: Joined[] | null, at: Shell): boolean => {
			const inside = { ...at };
			return steps === null || (plain(steps, inside) && inside.cwd === at.cwd);
		};
		const plain = (steps: Joined[], at: Shell): boolean =>
			steps.every(({ step, join }) => {
				if (step.kind === "cd") {
					// PowerShell takes a `..` after a name that is not there, which the hook leaves unknown.
					const left = step.to.endsWith("/..") ? spelled(at.cwd, step.to.slice(0, -3)) : at.cwd;
					return left !== null && isDirectory(left) && take(step, at);
				}
				if (join === " && ") return false;
				if (step.kind === "subshell") return plain(step.steps, posix ? { ...at } : at);
				if (step.kind === "if") return returns(step.steps, at) && returns(step.otherwise, at);
				return step.kind === "loop" && step.unreached === null && returns(step.steps, at);
			});
		if (!plain(steps, at)) return false;
		if (inner?.kind === "loop" ? !returns(inner.before, at) : !plain(inner?.before ?? [], at)) return false;
		if (inner?.kind === "function" || (inner?.kind === "loop" && inner.after.length > 0)) return false;
		const place = from(at.cwd, last);
		// The comment file is only in a repository, and one that is missing is refused.
		return place !== null && (last !== "gh" || existsSync(join(place, "only-top.md")));
	};

	test.skipIf(shell === null)(`${syntax}: a command is judged in the directory the shell runs it in`, async () => {
		const oracle = await startOracle(syntax, shell!);
		const { paths, top } = maze();
		const config = tempDir();
		mkdirSync(join(config, "quest"));
		writeFileSync(join(config, "quest", "config.json"), JSON.stringify({ authorizedOrgs: ["o"] }));
		const env = { XDG_CONFIG_HOME: config };

		const to = fc.constantFrom(
			"a",
			"b",
			"c",
			"a/b",
			"..",
			"../c",
			"../a",
			"link",
			".",
			"missing",
			"a/..",
			"../gone/..",
			...Object.values(paths),
		);
		const joiner = fc.constantFrom<Joined["join"][]>("; ", "\n", ...(posix ? ([" && ", " && "] as const) : []));
		const move = fc.oneof(
			{ weight: 8, arbitrary: fc.record({ kind: fc.constant("cd" as const), to }) },
			{ weight: 2, arbitrary: fc.record({ kind: fc.constant("pushd" as const), to }) },
			{ weight: 2, arbitrary: fc.constant({ kind: "popd" as const }) },
			{
				weight: 2,
				arbitrary: fc.record({
					kind: fc.constantFrom<("substituted" | "variable")[]>("substituted", "variable"),
					to,
					up: fc.boolean(),
				}),
			},
			{
				weight: 1,
				arbitrary: fc.record({
					kind: fc.constantFrom<("piped" | "background" | "skipped")[]>(
						"piped",
						...(posix ? (["background", "skipped"] as const) : []),
					),
					to,
				}),
			},
		);
		const list = (step: fc.Arbitrary<Step>, minLength: number) =>
			fc.array(fc.record({ step, join: joiner }), { minLength, maxLength: 3 });
		const blocks = (step: fc.Arbitrary<Step>): fc.Arbitrary<Step> =>
			fc.oneof(
				fc.record({
					kind: fc.constantFrom<("subshell" | "substitution")[]>("subshell", "substitution"),
					steps: list(step, 1),
				}),
				fc.record({
					kind: fc.constant("if" as const),
					taken: fc.boolean(),
					steps: list(step, 1),
					otherwise: fc.option(list(step, 1)),
				}),
				fc.record({
					kind: fc.constant("loop" as const),
					times: fc.nat(2),
					steps: list(step, 1),
					unreached: fc.option(list(step, 1), { freq: 1 }),
				}),
				fc.record({
					kind: fc.constant("function" as const),
					steps: list(step, 1),
					between: list(step, 0),
					called: fc.boolean(),
				}),
			);
		const nested = (step: fc.Arbitrary<Step>) =>
			fc.oneof({ weight: 5, arbitrary: move }, { weight: 1, arbitrary: blocks(step) });
		const step = nested(nested(move));
		const line: fc.Arbitrary<Line> = fc.record({
			steps: list(step, 0),
			inner: fc.option(
				fc.record({
					kind: fc.constantFrom<NonNullable<Line["inner"]>["kind"][]>("subshell", "if", "loop", "function"),
					before: list(step, 0),
					after: list(step, 0),
				}),
				{ freq: 2 },
			),
			last: fc.oneof(
				fc.constant("gh" as const),
				fc.record({ from: fc.option(fc.oneof(to, fc.constant("link/..")), { freq: 1 }) }),
			),
		});

		// PowerShell compiles each line for longer than it runs.
		const numRuns = Number(process.env.QUEST_FUZZ_RUNS ?? (posix ? 250 : 50));
		const counts = { judged: 0, unknown: 0, literal: 0 };
		await fc.assert(
			fc.asyncProperty(line, async (line) => {
				const refused = NAMES.filter((name) => {
					const denials = broken(
						{ tool: posix ? "Bash" : "PowerShell", input: { command: written(line, name) } },
						top,
						null,
						env,
					);
					return denials.some((denial) => denial.startsWith(line.last === "gh" ? RULES.landPick : RULES.base));
				});
				const told = JSON.stringify(written(line, "x"));
				const where = modelled(line, top);
				const ran = await oracle.run(written(line, "x"), top);
				expect(
					ran.map(({ cwd }) => from(cwd, line.last)),
					told,
				).toEqual(where);
				// A command refused wherever it may run was judged nowhere.
				if (refused.length === NAMES.length) {
					counts.unknown++;
					expect(literal(line, top), told).toBe(false);
					return;
				}
				for (const place of where)
					if (place !== null) expect(refused, told).toEqual(NAMES.filter((name) => paths[name] === place));
				if (literal(line, top)) counts.literal++;
				else if (where.length > 0) counts.judged++;
			}),
			{ seed: Number(process.env.QUEST_FUZZ_SEED ?? 20270101), numRuns },
		);
		// Refusing everything, or never reaching the command, would pass for nothing.
		expect(counts.literal, JSON.stringify(counts)).toBeGreaterThan(numRuns / 10);
		expect(counts.unknown, JSON.stringify(counts)).toBeGreaterThan(numRuns / 10);
	});
}
