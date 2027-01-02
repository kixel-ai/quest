// What the `quest test` test files share; test.test.ts and test-*.test.ts are one suite split so `bun test --parallel` runs
// its files in separate workers.

import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import {
	parseTaskLookup,
	parseTaskUpload,
	type TaskResult,
	type TaskVisibility,
} from "@kixel-ai/quest-protocol/task-cache";
import { unitNameSegment } from "@kixel-ai/quest-protocol/unit-name";
import type { gate } from "../src/ci/gate";
import { test as questTest } from "../src/ci/test-exec";
import type { TestOptions } from "../src/ci/test-types";
import { follow, requested, signalGroup } from "../src/sys/interrupt";
import { pathExecutable } from "../src/sys/program";
import { initRepository, tempDir } from "./fixture";

// The stubs are shell scripts.
export const posix = process.platform !== "win32";

export const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** A repository on main holding `files`, with `origin/main` at that commit. */
export function repository(files: Record<string, string>): string {
	const dir = initRepository(tempDir());
	write(dir, files);
	execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "commit", "-q", "-m", "base"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "update-ref", "refs/remotes/origin/main", "HEAD"], { stdio: "ignore" });
	return dir;
}

export function write(dir: string, files: Record<string, string>): void {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
}

/**
 * A shebang for stub scripts whose environment a test asserts: the `sh` on `PATH`, such as the dev shell's, rather than
 * `/bin/sh`, which on NixOS-WSL is a wrapper that exports the system's session variables (such as `TERM`) and runs Bash
 * outside POSIX mode, so it also reads `BASH_ENV`.
 */
export const SH = `#!${pathExecutable("sh", process.env, process.platform) ?? "/bin/sh"}`;

/**
 * A PATH directory with a `nix` whose `develop <flake> --command`
 * runs its command in a dev shell exporting `RUSTFLAGS=--cfg=shell` (or what `.git/stub-rustflags` holds), a session
 * `TMPDIR`, `QUEST_DEV_SHELL` and `out` in the checkout, a Cargo home of its own in the repository's `.git/cargo-home`
 * (or the directory `.git/stub-state` names), and `STUB_METADATA` (unless set, the
 * repository's `.git/stub-metadata.json`), whose hook prints a line before the capture of its environment, whose
 * `path-info --derivation` prints the derivation `$STUB_SHELL` of the shell it enters, and whose `derivation show`
 * prints the toolchain `entered` holds for that derivation, and a `cargo` whose `metadata` prints the file
 * `$STUB_METADATA` names, each logging its arguments.
 */
export function stubs(): { bin: string; log: string } {
	const bin = tempDir();
	const log = join(bin, "log");
	const script = (body: string) => `${SH}\necho "$(basename "$0") $*" >> ${quote(log)}\n${body}\n`;
	writeFileSync(
		join(bin, "nix"),
		script(
			[
				'if [ "$1" = path-info ]; then',
				'  if [ -n "$STUB_READ" ] && [ ! -f "$STUB_READ" ]; then echo "missing $STUB_READ" >&2; exit 1; fi',
				'  if [ -n "$STUB_PROBE" ] && [ -e "$STUB_PROBE" ]; then echo /nix/store/other.drv; exit 0; fi',
				'  case "$3" in',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
				'    *.default) echo "${STUB_SHELL:-/nix/store/stub-shell.drv}" ;;',
				'    *.missing) echo "does not provide attribute" >&2; exit 1 ;;',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
				'    *) name=${3##*.}; cat "$PWD/.git/$name.drv" 2>/dev/null || echo "${STUB_SHELLS:-/nix/store}/$name.drv" ;;',
				"  esac; exit 0",
				"fi",
				'if [ "$1" = build ]; then echo built; exit 0; fi',
				'if [ "$1 $2" = "flake check" ]; then exit 0; fi',
				'if [ "$1 $2" = "config show" ]; then echo x86_64-linux; exit 0; fi',
				// A shell's toolchain is its derivation's path, as `entered` holds it.
				`if [ "$1 $2" = "derivation show" ]; then printf '{"version":4,"derivations":{"shell":{"env":{"name":"nix-shell","outputs":"out","out":"/nix/store/stub-out","stdenv":"/nix/store/stub-stdenv","buildInputs":"","nativeBuildInputs":"%s","shellHook":"hook"}}}}\\n' "$3"; exit 0; fi`,
				'[ "$1" = develop ] && [ "$3" = --command ] || exit 98',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
				'case "$2" in *#devShells.*.*) export STUB_NAME="${2##*.}"; root=${2%%#*}; shift 2; set -- develop "$root" "$@" ;; esac',
				// Its state lives in the repository unless `.git/stub-state` names a directory every checkout shares.
				'state=$(cat "$2/.git/stub-state" 2>/dev/null || echo "$2/.git")',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
				'export STUB_METADATA="${STUB_METADATA:-$state/stub-metadata.json}"',
				'export NIX_GCROOT="$state/stub-nix-root"; : > "$NIX_GCROOT"',
				// A dev shell that sets a flag of its own, and points its root and output at the checkout, as Quest's stock
				// hook and `nix develop` do.
				'export CARGO_HOME="$state/cargo-home" QUEST_DEV_SHELL="$PWD" out="$PWD/outputs/out"',
				// Its flags come from a file the repository does not track, as a hook may read them.
				'flags=$(cat "$2/.git/stub-rustflags" 2>/dev/null || echo --cfg=shell)',
				'if [ -f "$2/.git/stub-hook" ]; then export shellHook="$(cat "$2/.git/stub-hook")"; . "$2/.git/stub-hook"; fi',
				"shift 3",
				'case "$*" in *quest-env*) echo "shell hook says hi" ;; esac',
				'IN_NIX_SHELL=impure RUSTFLAGS="$flags" TMPDIR=/nix-shell.session exec "$@"',
			].join("\n"),
		),
		{ mode: 0o755 },
	);
	writeFileSync(
		join(bin, "cargo"),
		script('[ "$1" = metadata ] || exit 97\necho "shell hook says hi"\ncat "$STUB_METADATA"'),
		{
			mode: 0o755,
		},
	);
	return { bin, log };
}

/**
 * A gate that runs its command at once and signals its group, for the hundreds of tasks these files run that test no more of
 * the gate: ending one through the real gate reads every process on a host without systemd scopes.
 */
export const openGate: typeof gate = async (command, { run } = {}) => {
	const { cwd, env, cancel, output, admitted } = run!;
	const child = spawn(command[0]!, command.slice(1), {
		cwd,
		env: { ...env, ...admitted() },
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	output(child.stdout, child.stderr);
	const unfollow = follow(
		cancel,
		() => signalGroup(child.pid!, requested(cancel.signal)),
		() => signalGroup(child.pid!, "SIGKILL"),
	);
	try {
		const [code, signal] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
		return code ?? 128 + constants.signals[signal!];
	} finally {
		unfollow();
	}
};

/** The variables of the dev shell entered for the repository at `dir`, with the toolchain of the derivation `drv`. */
export const entered = (dir: string, drv = "/nix/store/stub-shell.drv"): NodeJS.ProcessEnv => ({
	IN_NIX_SHELL: "impure",
	QUEST_DEV_SHELL: dir,
	stdenv: "/nix/store/stub-stdenv",
	buildInputs: "",
	nativeBuildInputs: drv,
	shellHook: "hook",
});

export const task = (name: string, script: string, extra = "") =>
	`[tests.${name}]\ntier = "pr"\nrun = ${JSON.stringify(script)}\nnix = false\n${extra}\n`;

export async function runIn(
	dir: string,
	options: Partial<TestOptions> = {},
	env: NodeJS.ProcessEnv = {},
	remoteFetch?: typeof globalThis.fetch,
	cpuFeatures?: () => string[],
	now = () => 0,
	taskGate: typeof gate = openGate,
): Promise<{ code: number; stdout: string; stderr: string; log: string[] }> {
	const { bin, log } = stubs();
	let stdout = "";
	let stderr = "";
	const code = await questTest(
		{
			root: dir,
			tier: "pr",
			all: false,
			only: null,
			tags: null,
			base: undefined,
			failFast: false,
			phases: true,
			json: false,
			report: undefined,
			// The cache's own tests turn it on, with a cache directory of their own.
			cache: false,
			...options,
		},
		{
			stdout: (text) => {
				stdout += text;
			},
			stderr: (text) => {
				stderr += text;
			},
			// The test's own config home, since Bun's homedir() ignores the HOME packages/test-support sets: the host's
			// config, such as its host metrics consent, would change the commands a run starts.
			env: { PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, ...env },
			gate: taskGate,
			now,
			fetch: remoteFetch,
			cpuFeatures,
		},
	);
	const logged = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
	return { code, stdout, stderr, log: logged };
}

/** `cargo metadata` output for a workspace at `top` of crates in their own directories, each with its dependencies. */
export function metadata(
	top: string,
	crates: Record<string, { deps?: string[]; dev?: string[]; registry?: Record<string, string> }>,
): string {
	const id = (name: string) => `path+file://${top}/${name}#${name}@0.1.0`;
	const registry = "registry+https://github.com/rust-lang/crates.io-index";
	const packages: unknown[] = [];
	const nodes: unknown[] = [];
	for (const [name, spec] of Object.entries(crates)) {
		packages.push({
			id: id(name),
			name,
			version: "0.1.0",
			source: null,
			manifest_path: `${top}/${name}/Cargo.toml`,
		});
		const deps = [
			...(spec.deps ?? []).map((dep) => ({ pkg: id(dep), dep_kinds: [{ kind: null }] })),
			...(spec.dev ?? []).map((dep) => ({ pkg: id(dep), dep_kinds: [{ kind: "dev" }] })),
		];
		for (const [dep, version] of Object.entries(spec.registry ?? {})) {
			const pkg = `${registry}#${dep}@${version}`;
			packages.push({
				id: pkg,
				name: dep,
				version,
				source: registry,
				manifest_path: `/registry/${dep}/Cargo.toml`,
			});
			nodes.push({ id: pkg, features: ["default"], deps: [] });
			deps.push({ pkg, dep_kinds: [{ kind: null }] });
		}
		nodes.push({ id: id(name), features: [], deps });
	}
	return JSON.stringify({
		packages,
		workspace_members: Object.keys(crates).map(id),
		workspace_root: top,
		resolve: { nodes, root: null },
	});
}

export const ran = (out: { stdout: string }) => out.stdout.split("\n").filter(Boolean).sort();

// Keep the same Nix executable across invocations. runIn normally creates fresh stubs with every call.
export function shellLookup() {
	const { bin, log } = stubs();
	const drv = join(bin, "shell.drv");
	writeFileSync(drv, "");
	const env = { XDG_CACHE_HOME: tempDir(), STUB_SHELL: drv, PATH: `${bin}:${process.env.PATH}` };
	const calls = async (dir: string, extra: NodeJS.ProcessEnv = {}, options: Partial<TestOptions> = {}) => {
		writeFileSync(log, "");
		const out = await runIn(dir, { all: true, cache: true, ...options }, { ...env, ...extra });
		expect(out.code, out.stderr).toBe(0);
		return readFileSync(log, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("nix path-info")).length;
	};
	return { env, calls };
}

export const shellFiles = {
	"flake.nix": "{}",
	"flake.lock": "{}",
	"nix/tool.nix": "{}",
	"package.json": "{}",
	"src/a": "1",
	"quest.toml": '[repo]\nshell = ["nix/"]\n[tests.check]\ntier = "pr"\nrun = "true"\npaths = ["src/"]\n',
};

export function cachedKeys(env: NodeJS.ProcessEnv): string[] {
	const database = new Database(join(env.XDG_CACHE_HOME!, "quest", "tasks.sqlite"));
	try {
		return database
			.query<{ key: string }, []>("SELECT key FROM entries ORDER BY key")
			.all()
			.map(({ key }) => key);
	} finally {
		database.close();
	}
}

export function cachedPasses(env: NodeJS.ProcessEnv): Record<string, unknown>[] {
	const database = new Database(join(env.XDG_CACHE_HOME!, "quest", "tasks.sqlite"));
	try {
		return database
			.query<{ value: string }, []>("SELECT value FROM entries ORDER BY key")
			.all()
			.map(({ value }) => JSON.parse(value));
	} finally {
		database.close();
	}
}

export const TASK_STORAGE = "https://s3.us-east-005.backblazeb2.com";

export const OIDC_REQUEST = "https://oidc.example/token";

export function oidcJwt(claims: Record<string, unknown>): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "RS256", kid: "k1" })}.${encode(claims)}.sig`;
}

export function remoteFixture(
	visibility: TaskVisibility | null,
	extraFiles: Record<string, string> = {},
	repo = "Kixel-AI/Fixture",
) {
	const repoHeader = visibility === null ? "" : `[repo]\ntask_cache = ${JSON.stringify(visibility)}\n\n`;
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": `${repoHeader}[tests.check]
tier = "pr"
run = '''
test -z "$QUEST_TASK_CACHE_TOKEN"
test -z "$ACTIONS_ID_TOKEN_REQUEST_URL"
test -z "$ACTIONS_ID_TOKEN_REQUEST_TOKEN"
mkdir -p out
printf '<testsuites><testsuite name="s"><testcase name="t"/></testsuite></testsuites>' > out/junit.xml
echo ran
'''
junit = "out/junit.xml"
`,
		".gitignore": "out/\n",
		...extraFiles,
	});
	execFileSync("git", ["-C", dir, "remote", "add", "origin", `git@github.com:${repo}.git`]);
	const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const passes = new Map<string, TaskResult>();
	const calls: { op: string; auth: string | null; visibility?: string; caller?: string }[] = [];
	const claims: Record<string, unknown> = {
		repository: repo,
		repository_visibility: visibility ?? "public",
		sha: head,
		ref: "refs/heads/stable",
		ref_protected: "true",
		event_name: "push",
		exp: Math.floor(Date.now() / 1000) + 600,
	};
	let lookupStatus: number | null = null;
	let uploadStatus: number | null = null;

	const remoteFetch = (async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const auth = new Headers(init?.headers).get("authorization");
		if (url.origin === new URL(OIDC_REQUEST).origin) {
			expect(url.searchParams.get("audience")).toBe("kixel.quest");
			expect(auth).toBe("Bearer request-token");
			return Response.json({ value: oidcJwt(claims) });
		}
		if (url.origin === "https://kixel.quest" && url.pathname === "/tasks/lookup") {
			const asked = parseTaskLookup(JSON.parse(String(init?.body)));
			const caller = new Headers(init?.headers).get("x-quest-cache-caller");
			calls.push({ op: "lookup", auth, visibility: asked.visibility, ...(caller === null ? {} : { caller }) });
			if (lookupStatus !== null) return Response.json({ error: "lookup failed" }, { status: lookupStatus });
			const bucket = asked.visibility ?? "public";
			if (bucket === "private" && auth === null) return Response.json({ error: "not allowed" }, { status: 404 });
			const results = asked.units.map((unit) => {
				const segment = encodeURIComponent(unitNameSegment(unit.crate ?? "-"));
				const path = `/tasks-${bucket}/${asked.repository}/${asked.os}/${asked.arch}/${unit.task}/${segment}/${unit.digest}.json`;
				const stored = passes.get(path);
				return stored === undefined ? null : { seconds: stored.seconds, url: `${TASK_STORAGE}${path}?versionId=v1` };
			});
			return Response.json({ results });
		}
		if (url.origin === "https://kixel.quest" && url.pathname === "/tasks/upload") {
			const sent = parseTaskUpload(JSON.parse(String(init?.body)));
			calls.push({ op: "upload", auth, visibility: sent.visibility });
			if (auth === "Bearer org-read-token") return Response.json({ error: "read only" }, { status: 403 });
			if (uploadStatus !== null) return Response.json({ error: "upload failed" }, { status: uploadStatus });
			const segment = encodeURIComponent(unitNameSegment(sent.result.crate ?? "-"));
			const path = `/tasks-${sent.visibility}/${sent.repository}/${sent.os}/${sent.arch}/${sent.result.task}/${segment}/${sent.digest}.json`;
			passes.set(path, structuredClone(sent.result));
			return Response.json({ stored: true });
		}
		if (url.origin === TASK_STORAGE) {
			calls.push({ op: "download", auth });
			const stored = passes.get(url.pathname);
			if (stored === undefined) return new Response(null, { status: 404 });
			return Response.json(stored);
		}
		throw new Error(`unexpected fetch: ${url}`);
	}) as typeof globalThis.fetch;

	return {
		dir,
		passes,
		calls,
		claims,
		fetch: remoteFetch,
		producer: { ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_REQUEST, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token" },
		reader: { QUEST_TASK_CACHE_TOKEN: "org-read-token" },
		setLookupStatus: (status: number | null) => {
			lookupStatus = status;
		},
		setUploadStatus: (status: number | null) => {
			uploadStatus = status;
		},
	};
}
