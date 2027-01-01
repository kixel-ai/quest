// Identify the destination of a GitHub write without running gh or contacting GitHub.

import { questCommand } from "@kixel-ai/quest-core/wrappers";
import { originRepository, parsePull, readRemote, remoteRepository } from "../pr/github";
import { git } from "../sys/git";
import { readConfig } from "../sys/user-config";
import { type CommandInput, namedText, STDIN_FILES } from "./command-input";
import type { Directory } from "./directory";

/** A tool call trusts the original checkout, even if a command changes directory or selects a fork parent. */
export function externalOwner(repo: string, env: NodeJS.ProcessEnv) {
	let allowed: Set<string> | undefined;
	return (owner: string) => {
		if (!allowed) {
			allowed = new Set(readConfig(env).authorizedOrgs?.map((name) => name.toLowerCase()));
			const origin = originRepository(repo);
			if (origin) allowed.add(origin.owner.toLowerCase());
		}
		return !allowed.has(owner.toLowerCase());
	};
}

const QUEST_WRITES = new Set([
	"comment",
	"edit",
	"decide",
	"caused-by",
	"ready",
	"hold",
	"release",
	"land",
	"park",
	"handoff",
]);

/** Bare PR numbers remain available to contributors managing their own PR from a fork. */
export function externalQuestWrite([group, ...tail]: string[], external: (owner: string) => boolean): boolean {
	if (group !== "pr") return false;
	const [command, ...args] = questCommand(tail);
	if (!QUEST_WRITES.has(command ?? "") || args.includes("--help") || args.includes("-h")) return false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (/^(?:--(?:body|body-file|title|text|checkpoint|why|replaces)|-[bFt])$/.test(arg)) {
			i++;
			continue;
		}
		const pull = parsePull(arg);
		if (pull && external(pull.owner)) return true;
	}
	return false;
}

/** gh's default base is not necessarily the checkout's origin. */
function defaultOwner(dir: string): string {
	const bases = git(dir, ["config", "-z", "--get-regexp", "^remote\\..*\\.gh-resolved$", "^base$"]);
	const base = /^remote\.(.+)\.gh-resolved\nbase\0/.exec(bases)?.[1];
	const remote = (base && readRemote(dir, base)) || readRemote(dir, "upstream") || readRemote(dir, "origin");
	return remote ? (remoteRepository(remote).repository?.owner ?? "") : "";
}

const GH_WRITES = new Set([
	"comment",
	"create",
	"review",
	"edit",
	"close",
	"reopen",
	"lock",
	"unlock",
	"merge",
	"ready",
	"delete",
	"pin",
	"unpin",
	"transfer",
]);

/** The value-taking options of each gh command we inspect. Booleans deliberately remain separate. */
const GH_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
	global: new Set(["-R", "--repo", "--hostname", "--config", "--git-protocol"]),
	api: new Set([
		"-R",
		"--repo",
		"-H",
		"--header",
		"-f",
		"--raw-field",
		"-F",
		"--field",
		"--input",
		"-X",
		"--method",
		"--hostname",
		"--jq",
		"-q",
		"--template",
		"-t",
		"--cache",
		"--preview",
		"-p",
	]),
	"pr merge": new Set([
		"-R",
		"--repo",
		"-t",
		"--subject",
		"-b",
		"--body",
		"-F",
		"--body-file",
		"-A",
		"--author-email",
		"--match-head-commit",
	]),
	"pr edit": new Set([
		"-R",
		"--repo",
		"-t",
		"--title",
		"-b",
		"-B",
		"--body",
		"-F",
		"--body-file",
		"--attach",
		"-H",
		"--head",
		"--base",
		"-a",
		"--assignee",
		"-m",
		"--milestone",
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
	]),
	"pr comment": new Set(["-R", "--repo", "-b", "--body", "-F", "--body-file", "--attach"]),
	"issue comment": new Set(["-R", "--repo", "-b", "--body", "-F", "--body-file", "--attach"]),
	"run view": new Set(["-R", "--repo", "-j", "--job", "-a", "--attempt", "--json", "--jq", "-q", "--template", "-t"]),
	"pr create": new Set([
		"-R",
		"--repo",
		"-t",
		"--title",
		"-b",
		"--body",
		"-F",
		"--body-file",
		"--attach",
		"--recover",
		"-B",
		"--base",
		"-H",
		"--head",
		"-l",
		"--label",
		"-a",
		"--assignee",
		"-m",
		"--milestone",
		"-p",
		"--project",
		"--blocked-by",
		"--blocking",
		"--parent",
		"--type",
		"-r",
		"--reviewer",
		"-T",
		"--template",
	]),
	"issue create": new Set([
		"-R",
		"--repo",
		"-t",
		"--title",
		"-b",
		"--body",
		"-F",
		"--body-file",
		"-l",
		"--label",
		"-a",
		"--assignee",
		"--blocked-by",
		"--blocking",
		"-m",
		"-T",
		"--template",
		"--milestone",
		"-p",
		"--project",
		"--parent",
		"--type",
	]),
	"pr review": new Set(["-R", "--repo", "-b", "--body", "-F", "--body-file", "--attach"]),
	"pr close": new Set(["-R", "--repo", "-c", "--comment"]),
	"issue close": new Set(["-R", "--repo", "-c", "--comment", "-r", "--reason", "--duplicate-of"]),
	"issue edit": new Set([
		"-R",
		"--repo",
		"-t",
		"--title",
		"-b",
		"--body",
		"-F",
		"--body-file",
		"--attach",
		"-a",
		"--assignee",
		"-l",
		"--label",
		"-m",
		"-T",
		"--template",
		"--add-label",
		"--remove-label",
		"--add-assignee",
		"--remove-assignee",
		"--add-project",
		"--remove-project",
		"--add-blocked-by",
		"--add-blocking",
		"--add-sub-issue",
		"--parent",
		"--remove-blocked-by",
		"--remove-blocking",
		"--remove-sub-issue",
		"--type",
		"--milestone",
		"-p",
		"--project",
	]),
};

function ghValueFlags(words: readonly string[]): ReadonlySet<string> {
	const key = words.slice(0, 2).join(" ");
	if (GH_VALUE_FLAGS[key]) return GH_VALUE_FLAGS[key]!;
	const group = words[0];
	const values = new Set(GH_VALUE_FLAGS.global);
	for (const [name, flags] of Object.entries(GH_VALUE_FLAGS))
		if (name.startsWith(`${group} `)) for (const flag of flags) values.add(flag);
	if (group === "api") for (const flag of GH_VALUE_FLAGS.api!) values.add(flag);
	if (words.length === 1 && group === "pr") for (const flag of ["-m", "-r", "-a"]) values.delete(flag);
	return values;
}

const GH_SHORT_FLAGS = new Set(
	"R H h f F X i s q t p b B a r m l M j c d e v w u".split(/\s+/).map((flag) => `-${flag}`),
);
const TRUE_VALUES = new Set(["1", "t", "T", "true", "True", "TRUE"]);

/** Whether an option takes a separate operand in the command currently parsed. */
function ghValueFlag(flag: string, words: readonly string[]): boolean {
	return ghValueFlags(words).has(flag);
}

export interface GhArguments {
	/** Positional words after global and command options have been removed. */
	words: string[];
	repo?: string;
	method?: string;
	/** A field or input option makes `gh api` use POST when no method is supplied. */
	hasBody: boolean;
	fields: { name: string; value: string; typed: boolean }[];
}

/** Parse the options shared by `gh api`, `gh pr`, and `gh issue` policy checks. */
export function parseGhArguments(args: string[]): GhArguments {
	const words: string[] = [];
	let repo: string | undefined;
	let method: string | undefined;
	let hasBody = false;
	const fields: { name: string; value: string; typed: boolean }[] = [];
	const addField = (value: string | undefined, typed: boolean) => {
		if (value === undefined) return;
		const at = value.indexOf("=");
		if (at > 0) fields.push({ name: value.slice(0, at), value: value.slice(at + 1), typed });
	};
	const api = () => words[0] === "api";
	const consumeValue = (flag: string, value: string | undefined) => {
		if (flag === "-R" || flag === "--repo") {
			repo = value;
			return;
		}
		if (api() && (flag === "-X" || flag === "--method")) {
			method = value?.toUpperCase() ?? method;
			return;
		}
		if (api() && (flag === "-f" || flag === "-F" || flag === "--field" || flag === "--raw-field")) {
			hasBody = true;
			addField(value, flag === "-F" || flag === "--field");
		}
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			words.push(...args.slice(i + 1));
			break;
		}
		const long = /^(--[^=]+)(?:=(.*))?$/s.exec(arg);
		if (long) {
			const [, flag, attached] = long;
			if (ghValueFlag(flag!, words)) {
				const value = attached ?? args[++i];
				consumeValue(flag!, value);
				if (api() && flag === "--input") hasBody = true;
			}
			continue;
		}
		const short = /^-([^-].*)$/s.exec(arg)?.[1];
		if (short !== undefined) {
			for (let j = 0; j < short.length; j++) {
				const flag = `-${short[j]!}`;
				if (!GH_SHORT_FLAGS.has(flag) && !ghValueFlag(flag, words)) break;
				const rest = short.slice(j + 1).replace(/^=/, "");
				if (!ghValueFlag(flag, words)) continue;
				const value = rest || args[++i];
				consumeValue(flag, value);
				if ((api() && flag === "-F") || (api() && flag === "-f")) hasBody = true;
				break;
			}
			continue;
		}
		if (!arg.startsWith("-")) words.push(arg);
	}
	return { words, repo, method, hasBody, fields };
}

/** Whether `args` contains a real option, skipping operands of the declarative flag table. */
export function ghHasOption(args: string[], wanted: readonly string[]): boolean {
	const found = new Set(wanted);
	const words = parseGhArguments(args).words;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") break;
		const longMatch = /^(--[^=]+)(?:=(.*))?$/s.exec(arg);
		const long = longMatch?.[1];
		if (long !== undefined) {
			if (found.has(long)) {
				const value = longMatch?.[2];
				if (value === undefined || ghValueFlag(long, words) || TRUE_VALUES.has(value)) return true;
			}
			if (ghValueFlag(long, words) && !arg.includes("=")) i++;
			continue;
		}
		const short = /^-([^-].*)$/s.exec(arg)?.[1];
		if (short === undefined) continue;
		for (let j = 0; j < short.length; j++) {
			const flag = `-${short[j]!}`;
			if (!GH_SHORT_FLAGS.has(flag) && !ghValueFlag(flag, words)) break;
			const rest = short.slice(j + 1).replace(/^=/, "");
			if (found.has(flag)) return true;
			if (ghValueFlag(flag, words)) {
				if (!rest) i++;
				break;
			}
		}
	}
	return false;
}

/** Values attached to options in the same declarative parse used by policy checks. */
export function ghOptionValues(args: string[], wanted: readonly string[]): string[] {
	const found = new Set(wanted);
	const words = parseGhArguments(args).words;
	const values: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") break;
		const long = /^(--[^=]+)(?:=(.*))?$/s.exec(arg);
		if (long) {
			if (found.has(long[1]!)) {
				const value = long[2] ?? args[++i];
				if (value !== undefined) values.push(value);
			} else if (ghValueFlag(long[1]!, words) && long[2] === undefined) i++;
			continue;
		}
		const short = /^-([^-].*)$/s.exec(arg)?.[1];
		if (short === undefined) continue;
		for (let at = 0; at < short.length; at++) {
			const flag = `-${short[at]!}`;
			const rest = short.slice(at + 1).replace(/^=/, "");
			if (found.has(flag)) {
				const value = rest || args[++i];
				if (value !== undefined) values.push(value);
				break;
			}
			if (ghValueFlag(flag, words)) {
				if (!rest) i++;
				break;
			}
		}
	}
	return values;
}

/** The first component of gh's [HOST/]OWNER/REPO, including a github.com URL. */
function repoOwner(repo: string): string {
	return repo.replace(/\/$/, "").split("/").at(-2) ?? "";
}

/** The fields supplied to gh, retaining whether -F/--field enables @file expansion. */
export function ghFields(args: string[]): { name: string; value: string; typed: boolean }[] {
	return parseGhArguments(args).fields;
}

export const UNREADABLE_FILE = "\0quest-unreadable-file";

/** The text of a file `gh api` reads, whose stdin may be the command line's own text, or null when it cannot be known. */
export function apiInput(file: string, input: CommandInput): string | null {
	const { stdin, line } = input;
	if (!STDIN_FILES.has(file)) return namedText(file, input, null);
	if (stdin === undefined || stdin === "text" || stdin.file === file) return line;
	return namedText(stdin.file, input, null);
}

/** Whether the shell expands a here-string or here-document in `line`, whose text is then not what the command reads. */
const expandsStdin = (line: string) =>
	/<<<(?!\s*'[^']*'(?:[\s;&|)]|$)).*[$`]/s.test(line) || /(?<!<)<<-?[ \t]*[^-\s'"\\<].*[$`]/s.test(line);

/** Whether a shell variable supplies `value`, which the hook cannot resolve. */
const isVariable = (value: string) => value.trimStart().startsWith("$");

/** The query and input text a raw GraphQL call supplies, including `-F query=@file`. */
export function apiGraphqlText(args: string[], input: CommandInput): string[] {
	const text: string[] = [];
	for (const { name, value, typed } of ghFields(args)) {
		const file = typed && value.startsWith("@") ? apiInput(value.slice(1), input) : undefined;
		if (name === "query") {
			text.push(file === null ? UNREADABLE_FILE : (file ?? value));
			if (isVariable(value)) text.push(input.line);
			// Any other field is a variable of the query, which holds no mutation of its own.
		} else if (name !== "body" && file) text.push(file);
	}
	for (const file of ghOptionValues(args, ["--input"])) text.push(apiInput(file, input) ?? UNREADABLE_FILE);
	// A substitution's commands are in the line, whatever stdin holds.
	if (args.some((arg) => arg.includes("\0"))) text.push(input.line);
	return text;
}

export function externalGhWrite(
	args: string[],
	dir: Directory,
	ghRepo: string | undefined,
	external: (owner: string) => boolean,
	input: CommandInput = { dir, line: "" },
): boolean {
	const parsed = parseGhArguments(args);
	const { words, repo } = parsed;
	const [group, command = "", ...positionals] = words;
	const implicit = () => (ghRepo ? repoOwner(ghRepo) : dir.known ? defaultOwner(dir.path) : null);
	if (group === "api") {
		const method = (parsed.method ?? (parsed.hasBody ? "POST" : "GET")).toUpperCase();
		if (method === "GET") return false;
		if (/^(?:https:\/\/api\.github\.com)?\/?graphql(?:[/?]|$)/i.test(command)) {
			// A GraphQL mutation names no owner in its endpoint, so judge the repository the command works in. A query the
			// hook cannot read, such as one a shell variable or a pipe supplies, could hold one.
			const text = apiGraphqlText(args, input);
			const unseen = input.stdin === undefined || (input.stdin === "text" && expandsStdin(input.line));
			const piped = [
				...ghOptionValues(args, ["--input"]),
				...parsed.fields
					.filter(({ name, typed }) => name === "query" && typed)
					.map(({ value }) => value.replace(/^@/, "")),
			].some((file) => unseen && STDIN_FILES.has(file));
			const unknown =
				piped ||
				text.includes(UNREADABLE_FILE) ||
				parsed.fields.some(({ name, value }) => name === "query" && (value.includes("\0") || isVariable(value)));
			if (!unknown && !text.some((part) => /\bmutation\b/.test(part))) return false;
			const target = repo ? repoOwner(repo) : implicit();
			return target === null || external(target);
		}
		const owner = /^(?:https:\/\/api\.github\.com)?\/?repos\/([^/]+)\/[^/]+\/(?:issues|pulls)(?:[/?]|$)/i.exec(
			command,
		)?.[1];
		if (!owner) return false;
		const target = owner === "{owner}" || owner === ":owner" ? implicit() : owner;
		return target === null || external(target);
	}
	if ((group !== "issue" && group !== "pr") || !GH_WRITES.has(command)) return false;
	let explicit = repo !== undefined;
	if (repo !== undefined && external(repoOwner(repo))) return true;
	for (const arg of positionals) {
		const owner = /^https:\/\/github\.com\/([^/]+)\/[^/]+\//i.exec(arg)?.[1];
		if (!owner) continue;
		if (external(owner)) return true;
		explicit = true;
	}
	if (explicit) return false;
	const target = implicit();
	return target === null || external(target);
}
