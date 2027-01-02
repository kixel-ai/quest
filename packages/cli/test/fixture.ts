// A minimal but complete quest tree on disk: root epic -> milestone ->
// epic -> two quests, one blocking the other.

import { expect } from "bun:test";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { blockers, lookup, ready, renderBlocker } from "@kixel-ai/quest-core/ready";
import { check, formatFinding } from "@kixel-ai/quest-core/rules";
import { parse, type Schema } from "@kixel-ai/quest-protocol/schema";
import { jsonSchemaErrors } from "@kixel-ai/quest-test-support/json-schema";
import { onTestEnd, tempDir, template } from "@kixel-ai/quest-test-support/teardown";
import { TODAY } from "@kixel-ai/quest-test-support/today";
import { NIX_CACHE, NIX_CACHE_KEY } from "../src/ci/manifest";
import type { Output } from "../src/commands/cli";
import { main } from "../src/main";
import type { RemoteRead } from "../src/pr/land";
import { checkout, load } from "../src/quest/tree";
import { modelsFile } from "../src/review/models-config";
import { git } from "../src/sys/git";
import { writeObject } from "../src/sys/user-config";

/** Opt this test's isolated host into the built-in draws without configuring uploads. */
export function enableExperiments(): void {
	writeObject(modelsFile(process.env).path, { experiments: true });
}

export const ROOT_README = `# Quests

## Goal

The permanent root epic.
`;

export const M0_README = `# M0

## Goal

A milestone.
`;

export const EPIC_README = `# Epic

## Goal

An epic.
`;

export const ONE = `# [S] One

## Goal

A quest.
`;

export const TWO = `# [S] Two

## Goal

Another quest.

## Required

- [One](/quest/m0/epic/one.md) - must finish first
`;

/** A root flake.nix that substitutes from Kixel Quest's cache, as a repository with quest.toml needs. */
export const CACHED_FLAKE = `{\n  nixConfig = {\n    extra-substituters = [ "${NIX_CACHE}" ];\n    extra-trusted-public-keys = [ "${NIX_CACHE_KEY}" ];\n  };\n  outputs = _: { };\n}\n`;

export { onTestEnd, TODAY, tempDir, template };

/** A bare quest tree has no reference or installed stubs. */
export const REFERENCE_WARNING =
	"quest: warning: AGENTS.md and CLAUDE.md: no line starts with `Quests: ` or names `quest context`, so most Quest hooks and session records skip this repository. Run `quest init` to add the reference.\n";

/**
 * Settings for every fixture repository: an identity, no signing, and no
 * automatic maintenance, which would spawn another git after each commit, fetch, or merge.
 */
export const GIT_SETTINGS: Record<string, string> = {
	"user.name": "Test",
	"user.email": "test@example.com",
	"commit.gpgsign": "false",
	"maintenance.auto": "false",
};

/** A remote read with plain local Git, for fixture remotes that need no credentials. */
export const readRemote: RemoteRead = async (root, args) => git(root, args, { trusted: true });

/**
 * Add `settings`, by `section[.subsection].name`, to the config of the
 * repository at `dir`, bare or not, without spawning git. Each adds a value,
 * so set only keys the config lacks.
 */
export function configure(dir: string, settings: Record<string, string>): void {
	// Subsections and quoted values escape `"` and `\`, as in a Windows path.
	const quote = (text: string) => `"${text.replace(/["\\]/g, "\\$&")}"`;
	const sections = Object.entries(settings).map(([key, value]) => {
		const first = key.indexOf(".");
		const last = key.lastIndexOf(".");
		const subsection = first === last ? "" : ` ${quote(key.slice(first + 1, last))}`;
		return `[${key.slice(0, first)}${subsection}]\n\t${key.slice(last + 1)} = ${quote(value)}\n`;
	});
	const git = join(dir, ".git");
	appendFileSync(existsSync(git) ? join(git, "config") : join(dir, "config"), sections.join(""));
}

/** Empty repositories on main, with `GIT_SETTINGS`. */
const repositories = {
	work: template((dir) => {
		execFileSync("git", ["init", "-q", "-b", "main", dir], { stdio: "ignore" });
		configure(dir, GIT_SETTINGS);
	}),
	bare: template((dir) => {
		execFileSync("git", ["init", "-q", "--bare", "-b", "main", dir], { stdio: "ignore" });
		configure(dir, GIT_SETTINGS);
	}),
};

/**
 * Make `dir`, or a fresh temporary directory, a new repository on main with
 * `GIT_SETTINGS`, keeping any files already in it. Returns its path.
 */
export function initRepository(dir?: string, { bare = false } = {}): string {
	return bare ? repositories.bare(dir) : repositories.work(dir);
}

/** The baseline tree, committed on main. */
const committedBaseline = template((dir) => {
	Tree.baseline().copy(dir);
	initRepository(dir);
	execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "commit", "-q", "-m", "baseline"], { stdio: "ignore" });
});

export class Tree {
	readonly path: string;

	constructor(path = tempDir()) {
		this.path = path;
	}

	/** The baseline tree, which passes. */
	static baseline(): Tree {
		return new Tree()
			.write("quest/README.md", ROOT_README)
			.write("quest/m0/README.md", M0_README)
			.write("quest/m0/epic/README.md", EPIC_README)
			.write("quest/m0/epic/one.md", ONE)
			.write("quest/m0/epic/two.md", TWO);
	}

	/** The baseline tree as a repository with everything committed on main, with `GIT_SETTINGS`, at `path`. */
	static committed(path?: string): Tree {
		return new Tree(committedBaseline(path));
	}

	/** Copy this tree's files into `dir`. */
	copy(dir: string): void {
		cpSync(this.path, dir, { recursive: true });
	}

	write(rel: string, body: string): this {
		const path = join(this.path, rel);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, body);
		return this;
	}

	append(rel: string, body: string): this {
		return this.write(rel, readFileSync(join(this.path, rel), "utf8") + body);
	}

	remove(rel: string): this {
		rmSync(join(this.path, rel), { recursive: true });
		return this;
	}

	read(rel: string): string {
		return readFileSync(join(this.path, rel), "utf8");
	}

	findings(): string[] {
		const tree = checkout(this.path, () => {});
		return check(tree.docs, tree.exists).map(formatFinding);
	}

	/** The rendered blocker chain on `today`: one line per blocker, nesting indented. */
	blockers(path: string, today = TODAY): string[] {
		const docs = load(this.path);
		const doc = lookup(docs, path);
		if (doc === null) throw new Error(`${path} is not a quest`);
		return blockers(docs, doc, today).flatMap((blocker) => renderBlocker(blocker));
	}

	ready(today = TODAY): string[] {
		return ready(load(this.path), today);
	}

	/** Run the CLI against this tree. */
	run(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
		return run("--root", this.path, ...args);
	}

	accepts() {
		expect(this.findings()).toEqual([]);
	}

	rejects(expected: string) {
		const findings = this.findings();
		expect(
			findings.some((f) => f.includes(expected)),
			`expected a finding containing ${JSON.stringify(expected)}, got: ${JSON.stringify(findings, null, 2)}`,
		).toBe(true);
	}

	without(unexpected: string) {
		const findings = this.findings();
		expect(
			findings.some((f) => f.includes(unexpected)),
			`expected NO finding containing ${JSON.stringify(unexpected)}, got: ${JSON.stringify(findings, null, 2)}`,
		).toBe(false);
	}
}

/** Fail unless what a call given `--json` printed is what `quest schema` says its command prints. */
export async function describedOutput(args: readonly string[], stdout: string): Promise<void> {
	if (!args.includes("--json") || stdout === "") return;
	const command = args.slice(args[0] === "--root" ? 2 : 0);
	const names = (await run("schema")).stdout.trimEnd().split("\n");
	// Prefer the longest matching name, so review accept and review range use their own schemas.
	const name = names
		.filter((each) => each.split(" ").every((word, index) => word === command[index]))
		.sort((a, b) => b.length - a.length)[0];
	if (name === undefined) throw new Error(`quest schema does not list ${command.join(" ")}`);
	const schema = JSON.parse((await run("schema", ...name.split(" "))).stdout);
	for (const line of stdout.trimEnd().split("\n")) expect(jsonSchemaErrors(JSON.parse(line), schema)).toEqual([]);
}

/** `value`, once its JSON holds exactly what `schema` describes. */
export function described<T>(schema: Schema<unknown>, value: T): T {
	parse(schema, JSON.parse(JSON.stringify(value)), "output");
	return value;
}

/** Run the CLI in-process with stdout piped, capturing its output. */
export async function run(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const out: Output = {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
	};
	const code = await main(args, out);
	await describedOutput(args, stdout);
	return { code, stdout, stderr };
}

/**
 * Run `command` as the foreground job of a new pseudo-terminal, through util-linux `script`,
 * and type `keys` once the terminal shows "ready". Resolves with everything the terminal showed.
 */
export async function onTerminal(
	command: string[],
	keys: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<{ code: number | null; output: string }> {
	const quoted = command.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
	const child = spawn("script", ["--quiet", "--return", "--flush", "--command", quoted, "/dev/null"], {
		env: { ...env, SHELL: "/bin/sh" },
		stdio: ["pipe", "pipe", "inherit"],
	});
	let output = "";
	let typed = false;
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (data: string) => {
		output += data;
		if (typed || !output.includes("ready")) return;
		typed = true;
		child.stdin.write(keys);
	});
	const [code] = await once(child, "exit");
	return { code, output };
}

/**
 * A script for `process.execPath` that prints `ready`, as {@link onTerminal} waits for, then the interrupts it got in
 * the 200 milliseconds from the first, which catches a repeated delivery however late the first comes.
 */
export const INTERRUPTS = `let interrupts = 0;
process.on("SIGINT", () => {
	if (++interrupts > 1) return;
	setTimeout(() => {
		console.log("interrupts=" + interrupts);
		process.exit(0);
	}, 200);
});
setInterval(() => {}, 1000);
console.log("ready");`;

/** Resolves once `file` exists, woken by its directory's change events rather than a poll. */
export function created(file: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const check = () => {
			if (!existsSync(file)) return;
			watcher.close();
			resolve();
		};
		const watcher = watch(dirname(file), check);
		watcher.on("error", reject);
		check(); // Registration precedes the check, covering a file created during setup.
	});
}

/**
 * Read one message from a POSIX pipe, even if Bun misses directory events while starting a watcher.
 * With `work`, the read stops once `work` settles, and the receipt rejects with its error, or with
 * an error naming the pipe if it finished, so a writer that never comes fails at once.
 */
export function pipeReceipt(path: string, work?: Promise<unknown>): Promise<string> {
	execFileSync("mkfifo", [path]);
	const stop = new AbortController();
	const read = promisify(execFile)("cat", [path], { encoding: "utf8", signal: stop.signal });
	const outcome = work?.then(() => {
		throw new Error(`finished before writing ${path}`);
	});
	outcome?.catch(() => stop.abort(outcome));
	const receipt = read.then(
		({ stdout }) => stdout,
		async (error: unknown) => {
			if (outcome && stop.signal.reason === outcome) await outcome;
			throw error;
		},
	);
	const settled = receipt.catch(() => {});
	onTestEnd(async () => {
		stop.abort();
		await settled;
	});
	return receipt;
}

/**
 * A script for `process.execPath` that handles `signals` as a process with cleanup to do would.
 * Once its handlers are installed, it sends its PID through `ready`. Each signal it gets is appended to
 * `received`. The cleanup after the first takes `cleanup` milliseconds, longer than wrappers that
 * exit at once on the same signal, and catches a repeated delivery; it then creates `done` and
 * exits 0. Without `cleanup`, it never finishes.
 */
export function signalled(dir: string, signals: NodeJS.Signals[], cleanup?: number) {
	const paths = {
		script: join(dir, "leaf.js"),
		ready: join(dir, "ready"),
		received: join(dir, "received"),
		done: join(dir, "done"),
	};
	writeFileSync(
		paths.script,
		`const { appendFileSync, writeFileSync } = require("node:fs");
		let first = true;
		for (const name of ${JSON.stringify(signals)})
			process.on(name, () => {
				appendFileSync(${JSON.stringify(paths.received)}, name + "\\n");
				if (!first || ${cleanup === undefined}) return;
				first = false;
				setTimeout(() => {
					writeFileSync(${JSON.stringify(paths.done)}, "");
					process.exit(0);
				}, ${cleanup ?? 0});
			});
		writeFileSync(${JSON.stringify(paths.ready)}, String(process.pid));
		setInterval(() => {}, 1000);`,
	);
	return {
		...paths,
		ready: pipeReceipt(paths.ready),
		/** The signals received so far, in order. */
		log: () => (existsSync(paths.received) ? readFileSync(paths.received, "utf8").trim().split("\n") : []),
	};
}

/** Resolves once a file `matches` accepts appears in `dir`. */
export function eventFile(dir: string, matches: (name: string) => boolean): Promise<void> & { cancel: () => void } {
	let watcher: ReturnType<typeof watch>;
	const promise = new Promise<void>((done) => {
		watcher = watch(dir, (_event, filename) => {
			if (filename && matches(String(filename)) && existsSync(join(dir, String(filename)))) {
				watcher.close();
				done();
			}
		});
	});
	return Object.assign(promise, { cancel: () => watcher.close() });
}
