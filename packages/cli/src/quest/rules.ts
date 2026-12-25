// The rules from `quest context` that a program can check, enforced on an
// agent's tool calls and turn ends by `quest hook` instead of read as prose.
// Each check judges only what the call or stop itself shows.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import {
	gateBoundary,
	isReference,
	lines,
	programName,
	type SimpleCommand,
	shellScript,
	simpleCommands,
	unwrap,
} from "@kixel-ai/quest-core";

/**
 * The prefix with which an agent attests that the user asked, in their own words, for a force-push, rebase, single job log,
 * push past its hook, global install, or clone into a temp directory, or picked a `quest review --accept` or a review past a locked `next decide` checkpoint.
 */
export const USER_ASKED = "QUEST_USER_ASKED=1";

/** Each checked rule, as `quest hook` gives it when denying a call that breaks it. */
export const RULES = {
	refspec:
		"Push with an explicit refspec, `git push <remote> refs/heads/<branch>:refs/heads/<branch>`: a bare branch name can push to the base instead, as under `push.default=upstream` when the branch tracks it.",
	rewrite:
		"Never rebase or force-push, even a branch only you hold; merge the base instead, when the branch conflicts with it or a landing step refuses the head.",
	noVerify: "Push without `--no-verify`, and fix what the pre-push hook reports instead.",
	pkill:
		"Stop a process you started by its PID or process group, never by name with `pkill` or `killall`: other agents share the host.",
	load: "Never load the host's CPU to reproduce a flake, as with `stress-ng` or `stress`: other agents share it. Slow only the code under test instead, such as by pinning it to one core with `taskset` or injecting delays.",
	ghJobLogs:
		"Fetching logs per job with `gh run view --job` (`-j`) and `--log` or `--log-failed` drains the shared GitHub REST quota. Download once with `gh api repos/<owner>/<repo>/actions/runs/<id>/logs > run.zip` and search locally, or use `gh run view <run-id> --log-failed`. Prefix with `QUEST_USER_ASKED=1` only if the user explicitly requested one job's log.",
	ghBodyFile:
		"`gh` reads `--body-file <path>` from that file and ignores stdin, so a here-document or `<` beside it is lost and whatever the file held is posted. Pass `--body-file -` to post stdin, or drop the redirection to post the file.",
	globalInstall:
		"Never install packages globally with `apt`, `dnf`, `brew`, `npm -g`, `pip --user`, or `nix profile`. Use the repository's Nix dev shell, adding tools its builds need to the flake, or `nix shell nixpkgs#<tool>` for a one-off.",
	tempClone:
		"Never clone into a system temp directory such as `/tmp` or `$TMPDIR`; put a throwaway clone under your checkout's `.tmp/`.",
	recommend:
		"In a question dialog, end each option you recommend with `(Recommended)`, and recommend one in every question with two or more options.",
} as const;

/**
 * The checked rules as a section of `quest context`, for an agent no hook
 * checks them for, such as one whose user never ran `quest setup`. The hook
 * leaves it out of the context it adds.
 */
export const CHECKED_CONTEXT = `## Checked\n\n${Object.values(RULES)
	.map((rule) => `- ${rule}`)
	.join("\n")}\n`;

/**
 * Whether the checkout holding `cwd` points its agents at `quest context`:
 * its root `AGENTS.md` or `CLAUDE.md` has Quest's reference line
 * (`isReference`). Found without running git, since every session waits on it.
 */
export function usesQuest(cwd: string): boolean {
	return questRoot(cwd) !== null;
}

/** Whether the root agent instructions in `dir` hold Quest's reference line. */
export function referencesQuest(dir: string): boolean {
	return ["AGENTS.md", "CLAUDE.md"].some((name) => {
		try {
			return lines(readFileSync(join(dir, name), "utf8")).some(isReference);
		} catch {
			return false;
		}
	});
}

/** The root of the checkout holding `cwd` when it uses Quest, as `usesQuest` decides, or null. */
export function questRoot(cwd: string): string | null {
	for (let dir = cwd; ; dir = dirname(dir)) {
		if (existsSync(join(dir, ".git"))) return referencesQuest(dir) ? dir : null;
		if (dirname(dir) === dir) return null;
	}
}

/**
 * The `CLAUDE_CODE_ENTRYPOINT` values of Claude Code sessions someone attends,
 * which keep their background commands across turns and wake when each ends.
 * Print mode (`sdk-cli`), the Agent SDK, and any other
 * entrypoint end with the turn.
 */
const ATTENDED = new Set(["cli", "claude-desktop", "claude-vscode", "t3-code"]);

/** Whether a Claude Code hook running in `env` belongs to a session someone attends (see `ATTENDED`). */
export function attended(env: NodeJS.ProcessEnv): boolean {
	return ATTENDED.has(env.CLAUDE_CODE_ENTRYPOINT ?? "");
}

/** The fields of a Claude Code `Stop` or `SubagentStop` hook's JSON input that `runningTasks` reads. */
export interface StopInput {
	hook_event_name: string;
	cwd: string;
	/** Stop: the session's transcript. */
	transcript_path?: string;
	/** SubagentStop: the subagent's own transcript; empty where Claude Code keeps none. */
	agent_transcript_path?: string;
	/** The session's background work still in flight, its subagents' included. */
	background_tasks?: { id: string; type: string; command?: string }[];
}

/**
 * The `quest gate <command>` and `quest wait` commands still running in the
 * background that the agent ending its turn started, in a repository that uses
 * Quest, for a turn whose background commands end with it, as a subagent's or a
 * headless session's do, so ending on one loses its result (a session someone
 * attends keeps them across turns and wakes when each ends). Admission can run
 * in the background. Claude Code lists the whole session's background work,
 * subagents' included, so a command counts as this agent's when its transcript
 * holds the ID Claude Code gave the command on backgrounding it (`ID: <id>`).
 * Without a transcript, every gated command counts, since losing one loses a
 * whole build, but no wait does, since another agent's could hold this one for
 * hours. Claude Code lists a command only while it runs, so a refusal lasts no
 * longer than the command. Input without the list, from a Claude Code older
 * than it, has none.
 */
export function runningTasks(input: StopInput): string[] {
	const running = (input.background_tasks ?? []).flatMap((task) => {
		if (task.type !== "shell" || typeof task.command !== "string") return [];
		const calls = questCalls(task.command);
		const gate = calls.some((call) => call[0] === "gate" && gateBoundary(call, 1) !== null);
		const blocking = calls.some((call) => {
			if (call[0] !== "wait") return false;
			const end = call.indexOf("--");
			const flags = end === -1 ? call.slice(1) : call.slice(1, end);
			return !flags.includes("--decisions");
		});
		return gate || blocking ? [{ id: task.id, command: task.command, gate }] : [];
	});
	if (running.length === 0 || !usesQuest(input.cwd)) return [];
	const path = input.hook_event_name === "SubagentStop" ? input.agent_transcript_path : input.transcript_path;
	let transcript: string | undefined;
	try {
		transcript = path ? readFileSync(path, "utf8") : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return running
		.filter((task) => (transcript === undefined ? task.gate : transcript.includes(`ID: ${task.id}`)))
		.map((task) => task.command);
}

/**
 * The arguments, past its global options, of each `quest` a shell command line
 * runs, through wrappers, `bun run`, and `sh -c`, and the command a `quest gate`
 * runs in turn. Words are matched once the shell's quoting is removed, so a
 * quoted argument, such as a `grep` pattern, runs nothing.
 */
function questCalls(line: string): string[][] {
	const calls: string[][] = [];
	for (const simple of simpleCommands(line)) {
		const command = unwrap(simple.argv, { quest: (args) => calls.push(args) });
		const script = shellScript(command.argv);
		if (script !== undefined) calls.push(...questCalls(script));
	}
	return calls;
}

/** Options an agent marks recommended end with this, as `RULES.recommend` asks. */
export const RECOMMENDED = /\(recommended\)\s*$/i;

/** The mark at either end, as Antigravity's own tool description has the model put `(Recommended)` first. */
export const RECOMMENDED_EITHER = /^\s*\(recommended\)|\(recommended\)\s*$/i;

/** Whether a question tool's input asks a question of two or more options without marking one recommended. */
function unrecommended(input: Record<string, unknown>, recommended: RegExp): boolean {
	if (!Array.isArray(input.questions)) return false;
	return input.questions.some((question: unknown) => {
		const options = (question as { options?: unknown } | null)?.options;
		if (!Array.isArray(options) || options.length < 2) return false;
		return !options.some((option: unknown) => {
			const label = typeof option === "string" ? option : (option as { label?: unknown } | null)?.label;
			return typeof label === "string" && recommended.test(label);
		});
	});
}

/** The rules whose denial adds `ASKED`. */
const ASKABLE: ReadonlySet<Rule> = new Set<Rule>(["rewrite", "noVerify", "globalInstall", "tempClone"]);

/** The way through a denial, for a command the user asked for. */
const ASKED = ` If the user asked for this in their own words, prefix the command with \`${USER_ASKED}\`.`;

/** A tool call as Claude Code, Codex, and Antigravity hand it to a `PreToolUse` hook. */
export interface ToolCall {
	tool: string;
	input: Record<string, unknown>;
}

/** The rules `call` breaks, each said once, in the order of `RULES`. */
export function broken(call: ToolCall): string[] {
	const found = new Set<Rule>();
	const text = (key: string) => (typeof call.input[key] === "string" ? (call.input[key] as string) : undefined);
	switch (call.tool) {
		// Claude Code's and Codex's shell, and Antigravity's, whose arguments are capitalized.
		case "Bash":
		case "run_command": {
			const command = text(call.tool === "Bash" ? "command" : "CommandLine");
			if (command !== undefined) shell(command, found);
			break;
		}
		// Claude Code's question dialog, Codex's, and Antigravity's.
		case "AskUserQuestion":
		case "request_user_input":
		case "request_user_input_async":
			if (unrecommended(call.input, RECOMMENDED)) found.add("recommend");
			break;
		case "ask_question":
			if (unrecommended(call.input, RECOMMENDED_EITHER)) found.add("recommend");
			break;
	}
	return (Object.keys(RULES) as Rule[])
		.filter((key) => found.has(key))
		.map((key) => (ASKABLE.has(key) ? RULES[key] + ASKED : RULES[key]));
}

type Rule = keyof typeof RULES;

/** The checkout holding `cwd`, found without running git, or `cwd` outside any. */
export function checkoutRoot(cwd: string): string {
	for (let dir = cwd; ; dir = dirname(dir)) {
		if (existsSync(join(dir, ".git"))) return dir;
		if (dirname(dir) === dir) return cwd;
	}
}

/**
 * Check each simple command in a shell command line, following `sh -c` into its script, which inherits `inherited`
 * and follows a `cd` to `entered`, if any. Only a `cd` right before a command tells where it runs: following one any
 * further would take subshells, `cd -`, and `popd` too.
 */
function shell(line: string, found: Set<Rule>, inherited: ReadonlySet<string> = new Set(), entered = "") {
	for (const simple of simpleCommands(line)) {
		const env = new Set(inherited);
		const wrappers = new Set<string>();
		const { argv } = unwrap(simple.argv, { env, wrappers });
		const cwd = entered;
		entered = programName(argv[0] ?? "") === "cd" ? (argv[1] ?? "") : "";
		const script = shellScript(argv);
		if (script !== undefined) {
			shell(script, found, env, cwd);
			continue;
		}
		const [name, ...args] = argv;
		if (name === undefined) continue;
		const program = programName(name);
		const asked = env.has(USER_ASKED);
		const help = (...flags: string[]) => args.some((arg) => ["--help", "-h", ...flags].includes(arg));
		if (["pkill", "killall"].includes(program)) {
			if (!help()) found.add("pkill");
		} else if (["stress", "stress-ng"].includes(program)) {
			if (!help("--version", "-V")) found.add("load");
		} else if (program === "gh") {
			if (help()) continue;
			if (!asked && ghJobLogs(args)) found.add("ghJobLogs");
			// `xargs` reads the redirected stdin itself, for arguments.
			if (!wrappers.has("xargs") && ghIgnoresStdin(args, simple.stdin)) found.add("ghBodyFile");
			if (!asked && args[0] === "repo" && args[1] === "clone" && clonesToTemp(args.slice(2), cwd))
				found.add("tempClone");
		} else if (program === "git") git(args, asked, found, cwd);
		else if (!asked && !help() && installsGlobally(program, args)) found.add("globalInstall");
	}
}

/** Options of the package managers below that take the next word and can precede a subcommand. */
const INSTALL_VALUE_OPTIONS = new Set(
	`-c -C -j -o -t -w -x --cache --config --config-file --disablerepo --enablerepo --experimental-features
	--extra-experimental-features --location --max-jobs --prefix --profile --registry --repo --setopt
	--target-release --workspace`.split(/\s+/),
);

/** A package manager's `args` from its first word that is neither an option nor an option's value. */
function pastOptions(program: string, args: string[]): string[] {
	let i = 0;
	while (args[i]?.startsWith("-")) {
		// Nix's `--option` takes a name and a value, and apt's one word.
		if (args[i] === "--option") i += program === "nix" ? 3 : 2;
		else i += INSTALL_VALUE_OPTIONS.has(args[i]!) ? 2 : 1;
	}
	return args.slice(i);
}

/** Whether a package manager's command installs or upgrades packages outside any repository. */
function installsGlobally(program: string, args: string[]): boolean {
	if (/^python[\d.]*$/.test(program) && args[0] === "-m" && args[1] === "pip")
		return installsGlobally("pip", args.slice(2));
	const [sub = "", ...rest] = pastOptions(program, args);
	switch (program) {
		case "apt":
		case "apt-get":
			return ["install", "upgrade", "dist-upgrade", "full-upgrade"].includes(sub);
		case "dnf":
			return ["install", "upgrade"].includes(sub);
		case "brew":
			return ["install", "reinstall", "upgrade"].includes(sub);
		case "npm": {
			const global = args.some(
				(arg, i) =>
					["-g", "--global", "--location=global"].includes(arg) || (arg === "--location" && args[i + 1] === "global"),
			);
			return global && ["install", "i", "add"].includes(sub);
		}
		case "pip":
		case "pip3":
			return sub === "install" && rest.includes("--user");
		case "nix":
			return sub === "profile" && ["install", "add", "upgrade"].includes(pastOptions(program, rest)[0] ?? "");
	}
	return false;
}

/**
 * A system temp directory, or a path in one, by its usual paths or the variables naming it. PowerShell's may be
 * followed by anything, since the parser drops an unquoted backslash.
 */
const TEMP =
	/^(\/(private\/|var\/)?tmp(\/|$)|\$(TMPDIR|TEMP|TMP)(\/|$)|\$\{(TMPDIR|TEMP|TMP)(:?-[^}]*)?\}|%(TEMP|TMP)%|(?i:\$env:(TEMP|TMP)))/;

/** `path` as a shell in `cwd` reads it, where an absolute path, a variable, `~`, or a drive starts afresh. */
function within(cwd: string, path: string): string {
	return posix.normalize(cwd === "" || /^([/$%~]|[A-Za-z]:)/.test(path) ? path : `${cwd}/${path}`);
}

/** `git clone` and `gh repo clone` options that take the next word. */
const CLONE_VALUE_OPTIONS = new Set(
	`-b -c -j -o -u --branch --bundle-uri --config --depth --filter --jobs --origin --ref-format --reference
	--reference-if-able --revision --separate-git-dir --server-option --shallow-exclude --shallow-since --template
	--upload-pack --upstream-remote-name`.split(/\s+/),
);

/** Whether the clone `args` describe, run from `cwd`, lands in a system temp directory. */
function clonesToTemp(args: string[], cwd: string): boolean {
	const positionals: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (CLONE_VALUE_OPTIONS.has(args[i]!)) i++;
		else if (!args[i]!.startsWith("-")) positionals.push(args[i]!);
	}
	const [source, destination = "."] = positionals;
	return source !== undefined && TEMP.test(within(cwd, destination));
}

function ghJobLogs(args: string[]): boolean {
	// gh accepts options before either subcommand. Skip their values when identifying run view.
	const commands = [];
	let job = false;
	let log = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") break;
		if (/^--job(=|$)|^-[vw]*j/.test(arg)) job = true;
		else if (/^--log(-failed)?(=(1|t|T|true|True|TRUE))?$/.test(arg)) log = true;
		else if (!arg.startsWith("-")) commands.push(arg);
		if (/^(--(repo|job|attempt|jq|json|template)|-[vw]*[Rjaqt])$/.test(arg)) i++;
	}
	return commands[0] === "run" && commands[1] === "view" && job && log;
}

/** Whether a `gh pr` or `gh issue` command reads its body from a file while a redirection gives it text on stdin. */
function ghIgnoresStdin(args: string[], stdin: SimpleCommand["stdin"]): boolean {
	// Redirecting from `/dev/null` closes stdin on purpose and loses nothing.
	if (stdin === undefined || (stdin !== "text" && stdin.file === "/dev/null")) return false;
	let group: string | undefined;
	let file: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") break;
		// `-F` may follow the switches `-d`, `-e`, `-f`, and `-w` in one word, and its value may be attached.
		const attached = /^(?:--body-file=|-[defw]*F=?)(.+)$/s.exec(arg)?.[1];
		if (attached !== undefined) file = attached;
		else if (/^(--body-file|-[defw]*F)$/.test(arg)) file = args[++i];
		else if (/^(--(body|title|repo)|-[btR])$/.test(arg)) i++;
		else if (!arg.startsWith("-")) group ??= arg;
	}
	// Elsewhere `-F` is another option, such as `gh api`'s field.
	if (group !== "pr" && group !== "issue") return false;
	return file !== undefined && !["-", "/dev/stdin", "/dev/fd/0"].includes(file);
}

/** Options of `git` itself that take the next word. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

function git(argv: string[], asked: boolean, found: Set<Rule>, cwd: string) {
	let i = 0;
	while (i < argv.length && argv[i]!.startsWith("-")) {
		if (argv[i] === "-C" && argv[i + 1] !== undefined) cwd = within(cwd, argv[i + 1]!);
		i += GIT_VALUE_OPTIONS.has(argv[i]!) ? 2 : 1;
	}
	const [sub, ...args] = argv.slice(i);
	// A help flag anywhere passes, even as an option's value: a missed nudge is cheaper than per-subcommand grammars.
	if (argv.some((arg) => arg === "--help" || arg === "-h")) return;
	if (sub === "push") push(args, asked, found);
	else if (sub === "clone") {
		if (!asked && clonesToTemp(args, cwd)) found.add("tempClone");
	} else if (sub === "rebase") {
		if (!asked && !args.some((arg) => ["--abort", "--quit", "--show-current-patch"].includes(arg)))
			found.add("rewrite");
	} else if (sub === "pull") {
		const rebase = args.some((arg) => /^(-r|--rebase(=(true|merges|interactive|i))?)$/.test(arg));
		if (rebase && !asked) found.add("rewrite");
	}
}

/** `git push` options that take the next word. */
const PUSH_VALUE_OPTIONS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

function push(args: string[], asked: boolean, found: Set<Rule>) {
	const positionals: string[] = [];
	const flags: string[] = [];
	let repo = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") positionals.push(...args.slice(i + 1));
		if (arg === "--") break;
		if (arg === "--repo" || arg.startsWith("--repo=")) repo = true;
		if (PUSH_VALUE_OPTIONS.has(arg)) i++;
		else if (arg.startsWith("-")) flags.push(arg);
		else positionals.push(arg);
	}
	// `--repo` names the remote, so every positional is a refspec.
	const refspecs = repo ? positionals : positionals.slice(1);
	const forced =
		refspecs.some((spec) => spec.startsWith("+")) ||
		flags.some((flag) => /^(--force|--force-with-lease(=.*)?|--mirror|-[a-zA-Z]*f[a-zA-Z]*)$/.test(flag));
	if (forced && !asked) found.add("rewrite");
	// `-n` is `--dry-run` here, unlike `git commit`'s.
	if (flags.includes("--no-verify") && !asked) found.add("noVerify");
	const deleting = flags.some((flag) => flag === "--delete" || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(flag));
	const whole = flags.some((flag) => ["--all", "--branches", "--mirror"].includes(flag));
	// `--tags` pushes every tag beside any refspecs given, which still need a `:`.
	const tagsOnly = flags.includes("--tags") && refspecs.length === 0;
	if (whole || deleting || tagsOnly) return;
	if (refspecs.length === 0 || refspecs.some((spec) => !spec.includes(":"))) found.add("refspec");
}
