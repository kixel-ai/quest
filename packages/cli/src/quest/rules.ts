// The rules from `quest context` that a program can check, enforced on an
// agent's tool calls and turn ends by `quest hook` instead of read as prose.
// Each check judges only what the call or stop itself shows.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { type ShellSyntax, type SimpleCommand, simpleCommands } from "@kixel-ai/quest-core/command";
import { isReference, lines } from "@kixel-ai/quest-core/init";
import { maintainerDecision } from "@kixel-ai/quest-core/land-pick";
import {
	assigns,
	gateBoundary,
	programName,
	questCommand,
	shellScript,
	shellScriptSyntax,
	unwrap,
} from "@kixel-ai/quest-core/wrappers";
import { GitError, git as runGit } from "../sys/git";
import { checkoutRoot } from "../sys/path";
import { externalGhWrite, externalOwner, externalQuestWrite } from "./github-writes";

/**
 * The prefix with which an agent attests that the user asked, in their own words, for a force-push, rebase, push to the default branch, single job log,
 * push past its hook, external GitHub write, global install, or clone into a temp directory.
 */
export const USER_ASKED = "QUEST_USER_ASKED=1";

/** The statement that attests the same in PowerShell, which has no assignment prefix, for the command right after it. */
export const POWERSHELL_USER_ASKED = "$env:QUEST_USER_ASKED = '1';";

/** How a command written in `syntax` attests that the user asked for it, as a denial tells the agent. */
const askedPrefix = (syntax: ShellSyntax) => `\`${syntax === "powershell" ? POWERSHELL_USER_ASKED : USER_ASKED}\``;

/** `RULES.ghJobLogs`, for a command written in `syntax`. */
const ghJobLogsRule = (syntax: ShellSyntax) =>
	`Fetching logs per job with \`gh run view --job\` (\`-j\`) and \`--log\` or \`--log-failed\` drains the shared GitHub REST quota. Download once with \`gh api repos/<owner>/<repo>/actions/runs/<id>/logs > run.zip\` and search locally, or use \`gh run view <run-id> --log-failed\`. Prefix with ${askedPrefix(syntax)} only if the user explicitly requested one job's log.`;

const NO_GLOBAL_INSTALL =
	"Never install packages globally with `apt`, `dnf`, `brew`, `npm -g`, `pip --user`, or `nix profile`.";

/** `globalInstall` as `quest hook` gives it, by whether the checkout's root has a `flake.nix`. */
export const GLOBAL_INSTALL = {
	flake: `${NO_GLOBAL_INSTALL} Use the repository's Nix dev shell, adding tools its builds need to the flake, or \`nix shell nixpkgs#<tool>\` for a one-off.`,
	other: `${NO_GLOBAL_INSTALL} Use the repository's local toolchain or environment, or ask the user before installing globally.`,
} as const;

/** Each checked rule, as `quest hook` gives it when denying a call that breaks it, but for `GLOBAL_INSTALL`. */
export const RULES = {
	refspec:
		"Push with an explicit refspec, `git push <remote> refs/heads/<branch>:refs/heads/<branch>`: a bare branch name can push to the base instead, as under `push.default=upstream` when the branch tracks it. Only a `git push` that starts the command line may leave it out, to push the current branch to its own name when it tracks no other.",
	base: "Never push to the repository's default branch, by name or with `--all` or `--mirror`; push a feature branch and open a pull request instead.",
	rewrite:
		"Never rebase or force-push, even a branch only you hold; merge the base instead, when the branch conflicts with it or a landing step refuses the head.",
	noVerify: "Push without `--no-verify`, and fix what the pre-push hook reports instead.",
	pkill:
		"Stop a process you started by its PID or process group, never by name with `pkill` or `killall`: other agents share the host.",
	load: "Never load the host's CPU to reproduce a flake, as with `stress-ng` or `stress`: other agents share it. Slow only the code under test instead, such as by pinning it to one core with `taskset` or injecting delays.",
	ghJobLogs: ghJobLogsRule("posix"),
	externalOrg:
		"Ask before writing GitHub issues or pull requests outside the checkout's `origin` owner and the `authorizedOrgs` in `$XDG_CONFIG_HOME/quest/config.json`.",
	landPick:
		"Use `quest pr land` for automatic landing. Only the user can authorize `--pick`, `--direct`, `--allow-unreviewed`, `gh pr merge`, `review accept --user-asked`, `pr hold --interrupt-queue`, or recording a maintainer decision (including settling AFK choices and posting `Maintainer decision:` comments).",
	ghBodyFile:
		"`gh` reads `--body-file <path>` from that file and ignores stdin, so a here-document or `<` beside it is lost and whatever the file held is posted. Pass `--body-file -` to post stdin, or drop the redirection to post the file.",
	ghPrEdit:
		"Do not rewrite a pull request body with `gh pr edit --body`, `--body-file`, `-b`, or `-F`: use `quest pr edit` so governance sections and concurrent edits are checked, or use `quest pr decide`, `quest pr caused-by`, or `quest pr ready` for their dedicated sections.",
	globalInstall: `${NO_GLOBAL_INSTALL} With a \`flake.nix\`, use its dev shell, adding tools builds need, or \`nix shell nixpkgs#<tool>\` for a one-off; otherwise use the repository's local toolchain, or ask the user first.`,
	tempClone:
		"Never clone into a system temp directory such as `/tmp` or `$TMPDIR`; put a throwaway clone under your checkout's `.tmp/`.",
	recommend:
		'In a question dialog, start or end each option you recommend with `(Recommended)`, and recommend one in every question with two or more options, except a yes/no question of fact such as "Is the screen on?".',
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
function usesQuest(cwd: string): boolean {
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
			const args = questCommand(call.slice(1));
			return args[args[0] === "--" ? 1 : 0] !== "decisions";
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
function questCalls(line: string, syntax: ShellSyntax = "posix"): string[][] {
	const calls: string[][] = [];
	for (const simple of simpleCommands(line, syntax)) {
		const command = unwrap(simple.argv, { quest: (args) => calls.push(args) });
		const script = shellScript(command.argv);
		if (script !== undefined) calls.push(...questCalls(script, shellScriptSyntax(command.argv)));
	}
	return calls;
}

/** The mark on an option an agent recommends, at either end: Antigravity's own tool description puts it first. */
export const RECOMMENDED = /^\s*\(recommended\)|\(recommended\)\s*$/i;

/** An answer that reports what someone saw, not a choice. */
const OBSERVED = /^\s*(?:(yes|no)|not sure|unsure|(?:i )?don['’]?t know|can['’]?t tell)\b/i;
/** How a question of fact opens. */
const FACT = /^(?:did|does|is|are|was|were|has|have|do you (?:see|hear)|can you (?:see|hear))\b/i;
/** Words that make a yes/no question ask for approval or a preference, as in "Is it OK to merge?". */
const APPROVAL =
	/\b(?:ok|okay|fine|good|acceptable|worth|better|best|should|want|prefer|like|approved?|ready to|safe to|allowed)\b/i;

/** Whether a question only asks what is so, with yes and no among its answers, so recommending one would be nonsense. */
function factual(question: unknown, labels: readonly unknown[]): boolean {
	if (typeof question !== "string") return false;
	const answers = labels.map((label) => (typeof label === "string" ? OBSERVED.exec(label) : null));
	if (answers.includes(null)) return false;
	const said = new Set(answers.map((answer) => answer![1]?.toLowerCase()));
	// Context may come first, so only the last sentence is the question.
	const asked = question
		.trim()
		.split(/(?<=[.!?:])\s+/)
		.at(-1)!;
	return said.has("yes") && said.has("no") && FACT.test(asked) && !APPROVAL.test(asked);
}

/** Whether a question tool's input asks for a choice between two or more options without marking one recommended. */
function unrecommended(input: Record<string, unknown>): boolean {
	if (!Array.isArray(input.questions)) return false;
	return input.questions.some((asked: unknown) => {
		const { question, options } = (asked ?? {}) as { question?: unknown; options?: unknown };
		if (!Array.isArray(options) || options.length < 2) return false;
		const labels = options.map((option: unknown) =>
			typeof option === "string" ? option : (option as { label?: unknown } | null)?.label,
		);
		return !labels.some((label) => typeof label === "string" && RECOMMENDED.test(label)) && !factual(question, labels);
	});
}

/** The rules whose denial adds `asked`. */
const ASKABLE: ReadonlySet<Rule> = new Set<Rule>([
	"base",
	"rewrite",
	"noVerify",
	"externalOrg",
	"landPick",
	"globalInstall",
	"tempClone",
	"ghPrEdit",
]);

/** The way through a denial, for a command written in `syntax` that the user asked for. */
const asked = (syntax: ShellSyntax) =>
	` If the user asked for this in their own words, prefix the command with ${askedPrefix(syntax)}.`;

/** A tool call as Claude Code, Codex, and Antigravity hand it to a `PreToolUse` hook. */
export interface ToolCall {
	tool: string;
	input: Record<string, unknown>;
	/** The shell its command line is written for, as `callSyntax` tells; the tool's own when absent. */
	syntax?: ShellSyntax;
}

/**
 * The shell a call of `tool` writes its command line for. Codex names its shell `Bash` on every platform, but runs
 * PowerShell on native Windows.
 */
export function callSyntax(tool: string, codex = false, platform: NodeJS.Platform = process.platform): ShellSyntax {
	return tool === "PowerShell" || (platform === "win32" && (codex || tool === "run_command")) ? "powershell" : "posix";
}

/** A shell tool's command line, the shell it is written for, and the directory it starts in. */
interface ShellCall {
	line: string;
	syntax: ShellSyntax;
	start: string;
}

/** What a shell tool's `call` runs, or null for any other call. */
function shellCall({ tool, input, syntax = callSyntax(tool) }: ToolCall, cwd: string): ShellCall | null {
	// Claude Code's and Codex's shells, and Antigravity's, whose arguments are capitalized.
	const line =
		tool === "Bash" || tool === "PowerShell" ? input.command : tool === "run_command" ? input.CommandLine : undefined;
	if (typeof line !== "string") return null;
	// Antigravity's call can name a directory of its own.
	return { line, syntax, start: resolve(cwd, typeof input.Cwd === "string" ? input.Cwd : "") };
}

/** The programs that change directory in each shell. */
const CHANGES_DIRECTORY: Record<ShellSyntax, readonly string[]> = {
	posix: ["cd"],
	powershell: ["cd", "chdir", "sl", "set-location"],
};

/**
 * The root of the first checkout using Quest that `call`, made from a directory `cwd` outside any, enters or names with
 * `cd`, `git -C`, or `quest --root` in a command line that runs `git`, `gh`, or `quest`, so `broken` judges it too, or
 * null. Found without running git, since every tool call waits on it.
 */
export function reachedRoot(call: ToolCall, cwd: string): string | null {
	const run = shellCall(call, cwd);
	if (run === null || !/git|gh|quest/i.test(run.line)) return null;
	const targets = { dirs: new Set([""]), runs: false };
	collectTargets(run.line, run.syntax, "", targets);
	if (!targets.runs) return null;
	for (const dir of targets.dirs) {
		const root = questRoot(locate(run.start, dir));
		if (root !== null) return root;
	}
	return null;
}

/**
 * Add each directory `line`, run from `cwd`, enters or names to `targets`, and whether it runs `git`, `gh`, or `quest`.
 * A `cd` in a subshell also moves the commands after it, but every directory entered counts, so none is lost.
 */
function collectTargets(line: string, syntax: ShellSyntax, cwd: string, targets: { dirs: Set<string>; runs: boolean }) {
	for (const simple of simpleCommands(line, syntax)) {
		const { argv } = unwrap(simple.argv, {
			quest: (_, all) => {
				targets.runs = true;
				for (const [i, arg] of all.entries()) {
					if (arg === "--") break;
					const root = arg === "--root" ? all[i + 1] : /^--root=(.*)$/s.exec(arg)?.[1];
					if (root !== undefined) targets.dirs.add(within(cwd, root));
				}
			},
		});
		const script = shellScript(argv);
		if (script !== undefined) {
			collectTargets(script, shellScriptSyntax(argv), cwd, targets);
			continue;
		}
		const [name = "", ...args] = argv;
		const program = programName(name);
		if (CHANGES_DIRECTORY[syntax].includes(program)) {
			// `cd -` and other options name no directory; a bare `cd` goes home.
			cwd = within(cwd, args.find((arg) => !arg.startsWith("-")) ?? (args.length > 0 ? "." : "~"));
			targets.dirs.add(cwd);
		} else if (program === "git") {
			targets.runs = true;
			targets.dirs.add(gitDirectory(args, cwd).cwd);
		} else if (program === "gh") targets.runs = true;
	}
}

/**
 * The rules `call`, made from the directory `cwd`, breaks, each said once, in the order of `RULES`. `reached` is the
 * checkout a call from outside any works in (see `reachedRoot`).
 */
export function broken(
	call: ToolCall,
	cwd: string,
	reached?: string | null,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const found = new Set<Rule>();
	const globalInstallDirs: string[] = [];
	const run = shellCall(call, cwd);
	const repo = reached ?? run?.start ?? cwd;
	if (run !== null)
		shell(
			run.line,
			run.syntax,
			found,
			run.start,
			{ repo, external: externalOwner(repo, env), globalInstallDirs },
			env.GH_REPO,
		);
	switch (call.tool) {
		// Claude Code's question dialog, Codex's, and Antigravity's.
		case "AskUserQuestion":
		case "request_user_input":
		case "request_user_input_async":
		case "ask_question":
			if (unrecommended(call.input)) found.add("recommend");
			break;
	}
	return (Object.keys(RULES) as Rule[])
		.filter((key) => found.has(key))
		.map((key) => {
			const syntax = run?.syntax ?? "posix";
			if (key === "ghJobLogs") return ghJobLogsRule(syntax);
			const rule = key === "globalInstall" ? globalInstall(globalInstallDirs) : RULES[key];
			return ASKABLE.has(key) ? rule + asked(syntax) : rule;
		});
}

type Rule = keyof typeof RULES;

/** The global-install denial for `dirs`, pointing at Nix only when every checkout has a `flake.nix`. */
function globalInstall(dirs: readonly string[]): string {
	return dirs.every((dir) => existsSync(join(checkoutRoot(dir), "flake.nix")))
		? GLOBAL_INSTALL.flake
		: GLOBAL_INSTALL.other;
}

/**
 * Check each simple command in a shell command line run from `start`, following `sh -c` into its script, which inherits `inherited`
 * and follows a `cd` to `entered`, if any. A push whose directory is unknown is judged in `repo`. Only a `cd` right before a command tells where it runs: following one any
 * further would take subshells, `cd -`, and `popd` too.
 */
function shell(
	line: string,
	syntax: ShellSyntax,
	found: Set<Rule>,
	start: string,
	context: { repo: string; external: (owner: string) => boolean; globalInstallDirs: string[] },
	ghRepo: string | undefined,
	inherited?: boolean,
	entered = "",
) {
	const { repo, external, globalInstallDirs } = context;
	// Only a call's own command line can hold a push that `pinPush` reads, never a script's inside it.
	let pinned = inherited === undefined ? pinPush(line, start, syntax) : null;
	// PowerShell's statement attesting that the user asked for the command right after it.
	let attested: SimpleCommand | null = null;
	// The directory the last command entered at each depth of substitution, "" when it entered none.
	const directories = [entered];
	for (const simple of simpleCommands(line, syntax)) {
		const env = new Set<string>();
		// A substitution's commands are listed before the command holding it, which the statement is for.
		const substituted = attested !== null && simple.depth > attested.depth;
		if (attested !== null && attested.depth === simple.depth) env.add(USER_ASKED);
		if (!substituted) attested = null;
		if (syntax === "powershell" && runsNothing(simple.argv)) {
			if (!substituted && attests(simple.argv)) attested = simple;
			if (/^\$\{?env:GH_REPO\}?$/i.test(simple.argv[0]!)) ghRepo = simple.argv[2];
			// An assignment moves no later command.
			continue;
		}
		const wrappers = new Set<string>();
		const quests: string[][] = [];
		const { argv } = unwrap(simple.argv, {
			wrappers,
			quest: (args) => quests.push(args),
			// PowerShell runs `NAME=value` as a program, so it attests nothing there.
			...(syntax === "posix" && { env }),
		});
		// A substitution starts where the command holding it runs, and moves nothing outside itself.
		const cwd = directories
			.slice(0, simple.depth + 1)
			.filter((dir) => dir !== undefined)
			.at(-1)!;
		let target = ghRepo;
		for (const word of env) if (word.startsWith("GH_REPO=")) target = word.slice("GH_REPO=".length);
		if (argv[0] === "export") {
			for (const word of argv.slice(1)) if (word.startsWith("GH_REPO=")) ghRepo = word.slice("GH_REPO=".length);
		}
		// A command's own assignment, whatever its value, replaces what it inherits.
		const own = [...env].filter((word) => word.startsWith("QUEST_USER_ASKED=")).at(-1);
		const asked = own === undefined ? inherited === true : own === USER_ASKED;
		if (!asked && quests.some((args) => externalQuestWrite(args, external))) found.add("externalOrg");
		if (!asked && quests.some((args) => questLandPick(args, simple.stdin, line, locate(start, cwd))))
			found.add("landPick");
		const next = CHANGES_DIRECTORY[syntax].includes(programName(argv[0] ?? "")) ? enteredDirectory(argv, syntax) : "";
		directories.length = simple.depth;
		directories[simple.depth] = next;
		const script = shellScript(argv);
		if (script !== undefined) {
			const nestedDir = cwd === "" ? start : locate(start, cwd);
			const known = cwd !== "" && existsSync(nestedDir);
			shell(
				script,
				shellScriptSyntax(argv),
				found,
				known ? nestedDir : start,
				context,
				target,
				asked,
				known ? nestedDir : cwd,
			);
			continue;
		}
		const [name, ...args] = argv;
		if (name === undefined) continue;
		const program = programName(name);
		const help = (...flags: string[]) => args.some((arg) => ["--help", "-h", ...flags].includes(arg));
		if (["pkill", "killall"].includes(program)) {
			if (!help()) found.add("pkill");
		} else if (["stress", "stress-ng"].includes(program)) {
			if (!help("--version", "-V")) found.add("load");
		} else if (program === "gh") {
			if (help()) continue;
			if (!asked && externalGhWrite(args, commandDirectory(start, cwd, repo), target, external))
				found.add("externalOrg");
			if (!asked && ghJobLogs(args)) found.add("ghJobLogs");
			if (!asked && ghLandPick(args, simple.stdin, line, locate(start, cwd))) found.add("landPick");
			// `xargs` reads the redirected stdin itself, for arguments.
			const directPrEdit = ghPrEdit(args, locate(start, cwd), simple.stdin, line);
			if (!wrappers.has("xargs") && ghIgnoresStdin(args, simple.stdin) && (asked || !directPrEdit))
				found.add("ghBodyFile");
			if (!asked && directPrEdit) found.add("ghPrEdit");
			if (!asked && args[0] === "repo" && args[1] === "clone" && clonesToTemp(args.slice(2), cwd))
				found.add("tempClone");
		} else if (program === "git") {
			git(args, asked, found, cwd, { start, repo }, simple.depth === 0 ? pinned : null);
			// Nothing but assignments comes before a push `pinPush` reads, so it is the line's first `git` of its own.
			if (simple.depth === 0) pinned = null;
		} else if (!asked && !help() && installsGlobally(program, args)) {
			found.add("globalInstall");
			globalInstallDirs.push(commandDirectory(start, cwd, repo));
		}
	}
}

/** If the shell alone knows a cd target, judge the command in the checkout this call reached. */
function commandDirectory(start: string, cwd: string, repo: string): string {
	if (!cwd) return repo;
	const dir = locate(start, cwd);
	return existsSync(dir) ? dir : repo;
}

/**
 * Whether PowerShell words run nothing themselves: one word assigned, such as `$env:NAME = 'value'`, or the assignment
 * or cast before a command read apart from it, as in `$out += & git push` and `[void](git push)`. A string joined to
 * the value with `+` reads as more words.
 */
function runsNothing(argv: string[]): boolean {
	if (argv.length === 1) return /^\[[\w.[\]]+\]$/.test(argv[0]!);
	return assigns(argv) && (argv.length <= 3 || argv[3]!.startsWith("+"));
}

/** Whether a PowerShell assignment is `POWERSHELL_USER_ASKED`; Windows ignores a variable's case. */
function attests(argv: string[]): boolean {
	const [variable, operator, value] = argv;
	return (
		argv.length === 3 &&
		operator === "=" &&
		/^(?:\$env:QUEST_USER_ASKED|\$\{env:QUEST_USER_ASKED\})$/i.test(variable!) &&
		value === "1"
	);
}

/** The directory a `cd` names, or "" for none. PowerShell may name its parameter first, as in `-LiteralPath C:\a`. */
function enteredDirectory(argv: string[], syntax: ShellSyntax): string {
	return (syntax === "posix" ? argv[1] : argv.slice(1).find((arg) => !arg.startsWith("-"))) ?? "";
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
 * followed by anything, since a POSIX shell drops an unquoted backslash.
 */
const TEMP =
	/^(\/(private\/|var\/)?tmp(\/|$)|\$(TMPDIR|TEMP|TMP)(\/|$)|\$\{(TMPDIR|TEMP|TMP)(:?-[^}]*)?\}|%(TEMP|TMP)%|(?i:\$\{?env:(TEMP|TMP)))/;

/**
 * `path` as a shell in `cwd` reads it, with `/` separators, where an absolute path, a variable, `~`, or a drive starts
 * afresh.
 */
function within(cwd: string, path: string): string {
	const [from, to] = [cwd, path].map((dir) => dir.replaceAll("\\", "/")) as [string, string];
	const joined = from === "" || /^([/$%~]|[A-Za-z]:)/.test(to) ? to : `${from}/${to}`;
	// Normalizing would make a Windows share's `\\server` a directory on the current drive.
	const share = joined === to ? path.startsWith("\\\\") : from.startsWith("//");
	return (share ? "/" : "") + posix.normalize(joined);
}

/** The directory a shell in `start` reads `path` as, with a leading home directory, or Git Bash's `/c/` drive on Windows, resolved. */
function locate(start: string, path: string): string {
	const expanded = path.replace(
		/^(?:~|\$HOME|\$\{HOME\}|\$env:USERPROFILE)(?=[\\/]|$)/i,
		(tilde) => process.env.HOME ?? process.env.USERPROFILE ?? tilde,
	);
	return resolve(start, process.platform === "win32" ? expanded.replace(/^\/([a-z])(?=\/|$)/i, "$1:/") : expanded);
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

/** Whether a Quest command exercises a maintainer override or posts a maintainer decision. */
function questLandPick(args: string[], stdin: SimpleCommand["stdin"], line: string, dir: string): boolean {
	const [group, ...tail] = args;
	const [command, ...rest] = questCommand(tail);
	if (rest.includes("--help") || rest.includes("-h")) return false;
	if (group === "review") return command === "accept" && rest.includes("--user-asked");
	if (group !== "pr") return false;
	if (command === "land") return rest.some((arg) => ["--pick", "--direct", "--allow-unreviewed"].includes(arg));
	if (command === "hold") return rest.includes("--interrupt-queue");
	if (command === "decide") {
		if (rest.includes("--settle-afk")) return rest.some((arg) => /^--index(?:=|$)/.test(arg));
		return optionValues(rest, /^--by$/, /^--by=(.*)$/).includes("maintainer");
	}
	return command === "comment" && postsDecision(rest, stdin, line, dir);
}

/** A `gh api` field supplied by either its separate or joined form. */
function apiFields(args: string[]): { name: string; value: string }[] {
	const fields: { name: string; value: string }[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") break;
		let value: string | undefined;
		if (["-f", "-F", "--field", "--raw-field"].includes(arg)) value = args[++i];
		else if (/^-(?:f|F)=?/.test(arg)) value = arg.replace(/^-(?:f|F)=?/, "");
		else if (/^--(?:field|raw-field)=/.test(arg)) value = arg.slice(arg.indexOf("=") + 1);
		if (value === undefined) continue;
		const at = value.indexOf("=");
		if (at > 0) fields.push({ name: value.slice(0, at), value: value.slice(at + 1) });
	}
	return fields;
}

/** Read a bounded file named by an API field, or null when it cannot be inspected safely. */
function apiFile(file: string, dir: string): string | null {
	try {
		const path = resolve(dir, file);
		const { size } = statSync(path);
		if (size === 0 || size > BODY_LIMIT) return null;
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

const STDIN_FILES = new Set(["-", "/dev/stdin", "/dev/fd/0"]);

function apiInput(file: string, dir: string, stdin: SimpleCommand["stdin"], line: string): string | null {
	if (!STDIN_FILES.has(file)) return apiFile(file, dir);
	if (stdin === "text" || stdin === undefined) return line;
	return apiFile(stdin.file, dir);
}

function graphqlEndpoint(arg: string): boolean {
	return /^(?:https:\/\/api\.github\.com)?\/?graphql(?:[/?]|$)/i.test(arg);
}

/** The query and input text a raw GraphQL call supplies, including `-F query=@file`. */
function apiGraphqlText(args: string[], dir: string, stdin?: SimpleCommand["stdin"], line = ""): string[] {
	const values = apiFields(args);
	const text: string[] = [];
	for (const { name, value } of values) {
		if (value.startsWith("@")) {
			const file = apiInput(value.slice(1), dir, stdin, line);
			if (file !== null && name !== "body") text.push(file);
		} else if (name === "query") text.push(value);
	}
	for (const file of optionValues(args, /^(?:--input)$/, /^(?:--input=)(.+)$/s)) {
		const value = apiInput(file, dir, stdin, line);
		if (value !== null) text.push(value);
	}
	if (values.some(({ name, value }) => name === "query" && value === "@-") || args.some((arg) => arg.includes("\0")))
		text.push(stdin === "text" || stdin === undefined ? line : (apiFile(stdin.file, dir) ?? line));
	return text;
}

/** Whether a raw API call names the REST endpoint and method in `kind`. */
function apiRestMutation(args: string[], kind: "merge" | "body"): boolean {
	let method = "GET";
	let path: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			path ??= args[i + 1];
			break;
		}
		if (arg === "api") continue;
		if (/^(?:-X|--method)$/.test(arg)) {
			method = args[++i]?.toUpperCase() ?? method;
			continue;
		}
		if (/^-X.+$/i.test(arg)) {
			method = arg.replace(/^-X=?/i, "").toUpperCase();
			continue;
		}
		if (/^--method=/.test(arg)) {
			method = arg.slice(arg.indexOf("=") + 1).toUpperCase();
			continue;
		}
		if (arg === "-R" || arg === "--repo") {
			i++;
			continue;
		}
		if (
			/^(?:-H|--header|-f|-F|--field|--raw-field|--input|--hostname|--jq|--template|-q|-t|-p|--cache|--preview)$/.test(
				arg,
			)
		) {
			i++;
			continue;
		}
		if (
			/^(?:-H|-f|-F)[^=].*/.test(arg) ||
			/^--(?:header|field|raw-field|input|hostname|jq|template|cache|preview)=/.test(arg)
		)
			continue;
		if (arg.startsWith("-")) continue;
		path ??= arg;
	}
	if (path === undefined) return false;
	const endpoint =
		kind === "merge"
			? /^(?:https:\/\/api\.github\.com)?\/?repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/merge\/?(?:\?.*)?$/i
			: /^(?:https:\/\/api\.github\.com)?\/?repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/?(?:\?.*)?$/i;
	return endpoint.test(path) && method === (kind === "merge" ? "PUT" : "PATCH");
}

/** Whether a raw GraphQL call contains one of the protected mutation names. */
function apiGraphqlMutation(
	args: string[],
	dir: string,
	names: readonly string[],
	stdin?: SimpleCommand["stdin"],
	line = "",
): boolean {
	const graphql = args.some(graphqlEndpoint);
	return (
		graphql &&
		apiGraphqlText(args, dir, stdin, line).some((text) => names.some((name) => new RegExp(`\\b${name}\\b`).test(text)))
	);
}

/** Whether `--disable-auto` is a real merge flag, rather than another option's value. */
function mergeDisableAuto(args: string[]): boolean {
	const values = new Set([
		"-R",
		"--repo",
		"--subject",
		"--body",
		"--body-file",
		"--author-email",
		"--match-head-commit",
		"-t",
		"-b",
		"-F",
		"-A",
	]);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") break;
		if (values.has(arg)) {
			i++;
			continue;
		}
		if (arg === "--disable-auto") return true;
	}
	return false;
}

/** Whether gh merges a PR or posts a maintainer decision. */
function ghLandPick(args: string[], stdin: SimpleCommand["stdin"], line: string, dir: string): boolean {
	const repo = /^(?:-R|--repo)$/;
	// gh accepts options before either subcommand. Values of -R/--repo are not command names.
	const [group, command] = args.filter((arg, i) => !arg.startsWith("-") && !repo.test(args[i - 1] ?? ""));
	if (group === "pr" && command === "merge") return !mergeDisableAuto(args);
	if (group === "api") {
		if (apiRestMutation(args, "merge")) return true;
		if (apiGraphqlMutation(args, dir, ["mergePullRequest", "enablePullRequestAutoMerge"], stdin, line)) return true;
	}
	const comments =
		group === "api"
			? args.some((arg) => /(?:^|\/)comments(?:[/?]|$)/.test(arg) || graphqlEndpoint(arg))
			: (group === "pr" || group === "issue") && command === "comment";
	if (!comments) return false;
	return args.some((arg) => arg.startsWith("query=") && writtenDecision(arg)) || postsDecision(args, stdin, line, dir);
}

/** A quoted string or the first line of a here-document may supply the body. */
const writtenDecision = (text: string): boolean => {
	if (text.split(/["']/).some((part) => maintainerDecision(part.split(/\r?\n/, 1)[0] ?? ""))) return true;
	const blockStrings = text.split('"""');
	for (let i = 1; i < blockStrings.length; i += 2)
		if (maintainerDecision(blockStrings[i]!.trimStart().split(/\r?\n/, 1)[0] ?? "")) return true;
	const lines = text.split(/\r?\n/);
	return lines.some((part, index) => {
		const opener = lines[index - 1] ?? "";
		if (index === 0 || !/<<-?\s*["']?[^"'\s]+["']?/.test(opener)) return false;
		return maintainerDecision(/<<-/.test(opener) ? part.replace(/^\t+/, "") : part);
	});
};

/** Whether a complete body, including JSON supplied to `gh api --input`, opens with a maintainer decision. */
const commentDecision = (text: string): boolean => {
	if (!text.trimStart().startsWith("{")) return maintainerDecision(text);
	try {
		const hasDecision = (value: unknown, key?: string): boolean =>
			typeof value === "string"
				? key === "query"
					? writtenDecision(value)
					: maintainerDecision(value)
				: Array.isArray(value)
					? value.some((item) => hasDecision(item))
					: typeof value === "object" && value !== null
						? Object.entries(value).some(([name, item]) => hasDecision(item, name))
						: false;
		return hasDecision(JSON.parse(text));
	} catch {
		return writtenDecision(text);
	}
};

/** The most UTF-8 bytes of a comment's body, which GitHub cuts off at 65,536 characters. */
const BODY_LIMIT = 4 * 65_536;

function postsDecision(args: string[], stdin: SimpleCommand["stdin"], line: string, dir: string): boolean {
	const field = /^(?:-[a-zA-Z]|--[a-z-]+=)?(?:body=)?/;
	if (args.some((arg) => maintainerDecision(arg.replace(field, "")))) return true;
	const files: string[] = [];
	const queryFiles = new Set<string>();
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		let fieldValue: string | undefined;
		if (["-f", "-F", "--field", "--raw-field"].includes(arg)) fieldValue = args[++i];
		else if (/^-(?:f|F)=?/.test(arg)) fieldValue = arg.replace(/^-\w=?/, "");
		else if (/^--(?:field|raw-field)=/.test(arg)) fieldValue = arg.slice(arg.indexOf("=") + 1);
		const [, name, value] = /^([^=]+)=(.*)$/s.exec(fieldValue ?? "") ?? [];
		if (name === undefined || value === undefined) continue;
		if (value.startsWith("@") && (name === "body" || args.some(graphqlEndpoint))) {
			files.push(value.slice(1));
			if (name === "query") queryFiles.add(value.slice(1));
		} else if (name === "query" ? writtenDecision(value) : maintainerDecision(value)) return true;
	}
	const api = args[0] === "api";
	const fieldFiles = optionValues(args, /^-F$/, /^-F=?(.+)$/s);
	const named = [
		...optionValues(args, /^(?:--body-file|--input)$/, /^(?:--body-file=|--input=)(.+)$/s),
		...fieldFiles.filter((file) => !api || !file.includes("=")),
		...files,
		...args.flatMap((arg) => /(?:^|-F|=)body=@(.+)$/s.exec(arg)?.[1] ?? []),
	];
	if ((stdin === "text" || named.some((file) => STDIN_FILES.has(file))) && writtenDecision(line)) return true;
	return [...named, ...(stdin === undefined || stdin === "text" ? [] : [stdin.file])].some((file) => {
		let text: string;
		try {
			const path = resolve(dir, file);
			const { size } = statSync(path);
			// A device or pipe reports no size, and could block the hook; GitHub takes no body of more bytes than this.
			if (size === 0 || size > BODY_LIMIT) return false;
			text = readFileSync(path, "utf8");
		} catch {
			return false;
		}
		// `gh api --input` reads JSON.
		return queryFiles.has(file) ||
			(stdin !== undefined &&
				stdin !== "text" &&
				file === stdin.file &&
				[...queryFiles].some((name) => STDIN_FILES.has(name)))
			? writtenDecision(text)
			: commentDecision(text);
	});
}

/** The values of the option `flag` matches alone, or `joined` captures with its value attached, in `args`. */
function optionValues(args: string[], flag: RegExp, joined: RegExp): string[] {
	return args.flatMap((arg, i) => {
		if (flag.test(arg)) return args[i + 1] === undefined ? [] : [args[i + 1]!];
		const value = joined.exec(arg)?.[1];
		return value === undefined ? [] : [value];
	});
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

/** Whether a PR body edit bypasses Quest's governance checks. */
function ghPrEdit(args: string[], dir: string, stdin?: SimpleCommand["stdin"], line = ""): boolean {
	const repo = /^(?:--repo|-R)$/;
	const positions: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") break;
		if (repo.test(arg)) {
			i++;
			continue;
		}
		if (!arg.startsWith("-")) positions.push(arg);
	}
	if (positions[0] === "api") {
		return apiRestMutation(args, "body") || apiGraphqlMutation(args, dir, ["updatePullRequest"], stdin, line);
	}
	if (positions[0] !== "pr" || positions[1] !== "edit") return false;
	const values = new Set([
		"--title",
		"--base",
		"--head",
		"--milestone",
		"--assignee",
		"--reviewer",
		"--project",
		"--add-label",
		"--remove-label",
		"--add-assignee",
		"--remove-assignee",
		"--add-reviewer",
		"--remove-reviewer",
		"--add-project",
		"--remove-project",
		"-t",
		"-B",
		"-H",
		"-a",
		"-m",
		"-R",
		"--repo",
	]);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") break;
		if (/^--(?:body|body-file)(?:=|$)/.test(arg) || /^-(?:b|F)/.test(arg)) return true;
		if (values.has(arg)) i++;
	}
	return false;
}

/** Options of `git` itself that take the next word. */
const GIT_VALUE_OPTIONS = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--exec-path",
	"--config-env",
]);

/** Where `git argv`, run from `cwd`, works once its `-C` options apply, and its arguments from the subcommand on. */
function gitDirectory(argv: string[], cwd: string): { cwd: string; rest: string[] } {
	let i = 0;
	while (i < argv.length && argv[i]!.startsWith("-")) {
		const option = argv[i]!;
		if (option === "-C" && argv[i + 1] !== undefined) cwd = within(cwd, argv[i + 1]!);
		else if (option.startsWith("-C") && option.length > 2) cwd = within(cwd, option.slice(2));
		i += GIT_VALUE_OPTIONS.has(option) ? 2 : 1;
	}
	return { cwd, rest: argv.slice(i) };
}

function git(
	argv: string[],
	asked: boolean,
	found: Set<Rule>,
	from: string,
	{ start, repo }: { start: string; repo: string },
	pinned: PinnedPush | null,
) {
	const { cwd, rest } = gitDirectory(argv, from);
	const [sub, ...args] = rest;
	// A help flag anywhere passes, even as an option's value: a missed nudge is cheaper than per-subcommand grammars.
	if (argv.some((arg) => arg === "--help" || arg === "-h")) return;
	if (sub === "push") {
		push(args, asked, found, commandDirectory(start, cwd, repo), pinned);
	} else if (sub === "clone") {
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

function push(args: string[], asked: boolean, found: Set<Rule>, dir: string, pinned: PinnedPush | null) {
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
	const implicit = refspecs.length === 0 || refspecs.some((spec) => !spec.includes(":"));
	if (!whole && !deleting && !tagsOnly && implicit && pinned === null) found.add("refspec");
	if (asked) return;
	const targets = refspecs.map((spec) => spec.replace(/^\+/, "").replace(/^[^:]*:/, ""));
	if (pinned !== null) targets.push(pinned.branch);
	// Asking git for the default branch is worth it only when a target could be one. `:` alone pushes every
	// branch both sides have.
	if (whole || targets.includes("")) found.add("base");
	else if (targets.length > 0) {
		const base = defaultBranch(dir);
		if (targets.some((target) => targetsBranch(target, base))) found.add("base");
	}
}

/** Whether a refspec's `target`, in which one `*` can stand for any text, takes in `branch`. */
function targetsBranch(target: string, branch: string): boolean {
	const ref = `refs/heads/${branch}`;
	const full = target.startsWith("refs/") ? target : `refs/heads/${target.replace(/^heads\//, "")}`;
	const [before, after] = full.split("*");
	if (after === undefined) return full === ref;
	return ref.length >= before!.length + after.length && ref.startsWith(before!) && ref.endsWith(after);
}

/** What git prints for `args` in `dir`, or "" when it fails, as outside a repository or on a detached HEAD. */
function gitOutput(dir: string, args: string[]): string {
	try {
		return runGit(dir, args);
	} catch (error) {
		if (error instanceof GitError) return "";
		throw error;
	}
}

/** The default branch of the repository at `dir`, as its clone of `origin` recorded it, or `main`. */
function defaultBranch(dir: string): string {
	return (
		gitOutput(dir, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).replace(/^refs\/remotes\/origin\//, "") ||
		"main"
	);
}

/** A push of the current branch to its own name, and the command line that says so with an explicit refspec. */
interface PinnedPush {
	branch: string;
	command: string;
}

/** A `git push` starting a command line in each shell, with nothing before it but Quest's own variables. */
const LEADING_PUSH: Record<ShellSyntax, RegExp> = {
	posix: /^\s*(?:QUEST_\w+=[\w./-]*[ \t]+)*(?i:git(?:\.exe)?)[ \t]+push(?![^\s;&|)<>])/,
	powershell:
		/^\s*(?:(?i:\$env:QUEST_\w+|\$\{env:QUEST_\w+\})[ \t]*=[ \t]*(['"]?)[\w./-]+\1[ \t]*(?:;|\r?\n)\s*)*(?i:git(?:\.exe)?)[ \t]+push(?![^\s;&|)<>])/,
};

/** `git push` options that take no value and change no target. */
const PLAIN_PUSH_OPTIONS = new Set(
	`-u --set-upstream -q --quiet -v --verbose -n --dry-run --porcelain --progress --no-progress --atomic
	--follow-tags --no-follow-tags --no-verify`.split(/\s+/),
);

/** A remote or branch name any shell reads as written. */
const PLAIN_WORD = /^[\w./:@+-]+$/;

/**
 * The push of the current branch that starts the command line `line`, written in `syntax` and run from `cwd`, when it names no refspec or
 * only `HEAD` or that branch, and git's configuration sends it to the branch's own name; otherwise null. Nothing
 * runs before it, so the branch checked out in `cwd` is the one it pushes. A branch tracking one of another name is
 * null, since its own name could make a stray remote branch.
 */
export function pinPush(line: string, cwd: string, syntax: ShellSyntax = "posix"): PinnedPush | null {
	const prefix = LEADING_PUSH[syntax].exec(line)?.[0];
	if (prefix === undefined) return null;
	// PowerShell's assignments are statements of their own.
	const first = simpleCommands(line, syntax).find((simple) => simple.depth === 0 && simple.end >= prefix.length);
	if (first === undefined) return null;
	const args = line
		.slice(prefix.length, first.end)
		.split(/[ \t]+/)
		.filter(Boolean);
	// Quoting, a continuation, or a redirection among the arguments leaves the text unlike what git gets.
	if (args.join(" ") !== first.argv.slice(first.argv.indexOf("push") + 1).join(" ")) return null;
	const options = args.filter((arg) => arg.startsWith("-"));
	const [named, refspec, ...extra] = args.filter((arg) => !arg.startsWith("-"));
	if (extra.length > 0 || options.some((option) => !PLAIN_PUSH_OPTIONS.has(option))) return null;

	const branch = gitOutput(cwd, ["symbolic-ref", "--quiet", "HEAD"]).replace(/^refs\/heads\//, "");
	if (!PLAIN_WORD.test(branch) || (refspec !== undefined && refspec !== "HEAD" && refspec !== branch)) return null;
	const config = new Map<string, string>();
	for (const entry of gitOutput(cwd, ["config", "-z", "--get-regexp", "^(push|remote|branch)\\."]).split("\0")) {
		const at = entry.indexOf("\n");
		config.set(at === -1 ? entry : entry.slice(0, at), at === -1 ? "true" : entry.slice(at + 1));
	}
	const merge = config.get(`branch.${branch}.merge`);
	if (merge !== undefined && merge !== `refs/heads/${branch}`) return null;
	if (refspec === undefined && ["nothing", "matching"].includes(config.get("push.default") ?? "")) return null;
	const remotes = [...config.keys()].flatMap((key) => /^remote\.(.+)\.url$/s.exec(key)?.[1] ?? []);
	const remote =
		named ??
		config.get(`branch.${branch}.pushremote`) ??
		config.get("remote.pushdefault") ??
		config.get(`branch.${branch}.remote`) ??
		(remotes.length === 1 ? remotes[0]! : "origin");
	// A remote's own refspecs or mirroring decide what a push without an explicit refspec sends.
	if (config.has(`remote.${remote}.push`) || config.has(`remote.${remote}.mirror`)) return null;
	if (remote === "." || !PLAIN_WORD.test(remote)) return null;
	// Git sets up tracking for `push.autoSetupRemote` only when the push names no refspec.
	if (refspec === undefined && merge === undefined && config.get("push.autosetupremote") === "true") options.push("-u");
	const pushed = [...options, remote, `refs/heads/${branch}:refs/heads/${branch}`].join(" ");
	return { branch, command: `${line.slice(0, prefix.length)} ${pushed}${line.slice(first.end)}` };
}
