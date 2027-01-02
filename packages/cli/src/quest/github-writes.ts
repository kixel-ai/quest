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
	"pr reopen": new Set(["-R", "--repo", "-c", "--comment"]),
	"issue reopen": new Set(["-R", "--repo", "-c", "--comment"]),
	"pr lock": new Set(["-R", "--repo", "-r", "--reason"]),
	"issue lock": new Set(["-R", "--repo", "-r", "--reason"]),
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

const GH_SHORT_FLAGS = new Set(
	"R H h f F X i s q t p b B a r m l M j c d e v w u".split(/\s+/).map((flag) => `-${flag}`),
);
const TRUE_VALUES = new Set(["1", "t", "T", "true", "True", "TRUE"]);

/**
 * Cobra finds the command before pflag knows what its options mean. While looking for a command,
 * stripFlags skips the word after a single shorthand or an unassigned long flag unless the parent
 * knows it is boolean. argsMinusFirstX leaves those skipped words for the selected command to parse.
 * Thus `pr -m 5 edit` takes a milestone, while in `pr -m 5 merge` the same 5 is a PR number.
 */
function ghCommand(args: string[]) {
	const words: string[] = [];
	const prefix: string[] = [];
	let i = 0;
	while (i < args.length && args[i] !== "--") {
		const arg = args[i++]!;
		if (!arg.startsWith("-")) {
			words.push(arg);
			if (words.length === 2 || !["pr", "issue", "run"].includes(arg)) break;
			continue;
		}
		prefix.push(arg);
		if (/^(?:--[^=]+|-[^-])$/s.test(arg) && !["--help", "--version", "-h"].includes(arg) && i < args.length)
			prefix.push(args[i++]!);
	}
	const name = words.join(" ");
	const flags = Object.hasOwn(GH_VALUE_FLAGS, name) ? GH_VALUE_FLAGS[name] : undefined;
	// No known command to type these flags. Keep global operands and conservatively recognize
	// a guarded command behind switches, including ambiguous `gh pr -m merge 5`.
	if (!flags && !GH_WRITES.has(words[1] ?? "")) return { words: [], rest: args, flags: GH_VALUE_FLAGS.global! };
	return { words, rest: prefix.concat(args.slice(i)), flags: flags ?? GH_VALUE_FLAGS.global! };
}

export interface GhArguments {
	/** Command path followed by positional operands. */
	words: string[];
	/** Last setting of a switch, or presence of a value option (even a missing operand). */
	has(...flags: string[]): boolean;
	/** All supplied operands in order, including across aliases. */
	values(...flags: string[]): string[];
	repo?: string;
	method?: string;
	hasBody: boolean;
	fields: { name: string; value: string; typed: boolean }[];
	/** A substitution can supply GraphQL text the hook cannot read. */
	substituted: boolean;
}

/** Decode each option once, including short bundles, for all the rules checking this invocation. */
export function parseGhArguments(args: string[]): GhArguments {
	const { words, rest, flags } = ghCommand(args);
	const enabled = new Set<string>();
	const operands: { flag: string; value: string }[] = [];
	const key = (flag: string) => (flag === "-h" ? "--help" : flag);
	const has = (...wanted: string[]) => wanted.some((flag) => enabled.has(key(flag)));
	const values = (...wanted: string[]) => operands.flatMap(({ flag, value }) => (wanted.includes(flag) ? [value] : []));
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (arg === "--") {
			words.push(...rest.slice(i + 1));
			break;
		}
		if (!arg.startsWith("-") || arg === "-") {
			words.push(arg);
			continue;
		}
		const long = arg.startsWith("--");
		for (let j = 1; j < arg.length; j++) {
			const flag = long ? arg.split("=", 1)[0]! : `-${arg[j]}`;
			if (!long && !GH_SHORT_FLAGS.has(flag) && !flags.has(flag)) break;
			const at = long ? flag.length : j + 1;
			const attached = arg[at] === "=" ? arg.slice(at + 1) : undefined;
			if (flags.has(flag)) {
				const value = attached ?? (at < arg.length ? arg.slice(at) : rest[++i]);
				enabled.add(flag);
				if (value !== undefined) operands.push({ flag, value });
				break;
			}
			if (attached === undefined || TRUE_VALUES.has(attached)) enabled.add(key(flag));
			else enabled.delete(key(flag));
			if (long || attached !== undefined) break;
		}
	}
	const api = words[0] === "api";
	const fields: GhArguments["fields"] = [];
	if (api) {
		for (const { flag, value } of operands) {
			if (!["-f", "-F", "--field", "--raw-field"].includes(flag)) continue;
			const at = value.indexOf("=");
			if (at > 0)
				fields.push({
					name: value.slice(0, at),
					value: value.slice(at + 1),
					typed: flag === "-F" || flag === "--field",
				});
		}
	}
	return {
		words,
		has,
		values,
		repo: values("-R", "--repo").at(-1),
		method: api ? values("-X", "--method").at(-1)?.toUpperCase() : undefined,
		hasBody: api && has("-f", "-F", "--field", "--raw-field", "--input"),
		fields,
		substituted: args.some((arg) => arg.includes("\0")),
	};
}

/** The first component of gh's [HOST/]OWNER/REPO, including a github.com URL. */
function repoOwner(repo: string): string {
	return repo.replace(/\/$/, "").split("/").at(-2) ?? "";
}

export const UNREADABLE_FILE = "\0quest-unreadable-file";

/** The text of a file `gh api` reads, whose stdin may be the command line's own text, or null when it cannot be known. */
export function apiInput(file: string, input: CommandInput): string | null {
	const { stdin, line } = input;
	if (!STDIN_FILES.has(file)) return namedText(file, input, null);
	if (stdin === undefined || stdin === "text" || stdin.file === file) return line;
	return namedText(stdin.file, { ...input, dir: input.stdinDir ?? input.dir }, null);
}

/** Whether the shell expands a here-string or here-document in `line`, whose text is then not what the command reads. */
const expandsStdin = (line: string) =>
	/<<<(?!\s*'[^']*'(?:[\s;&|)]|$)).*[$`]/s.test(line) || /(?<!<)<<-?[ \t]*[^-\s'"\\<].*[$`]/s.test(line);

/** Whether a shell variable supplies `value`, which the hook cannot resolve. */
const isVariable = (value: string) => value.trimStart().startsWith("$");

/** The query and input text a raw GraphQL call supplies, including `-F query=@file`. */
export function apiGraphqlText(parsed: GhArguments, input: CommandInput): string[] {
	const text: string[] = [];
	for (const { name, value, typed } of parsed.fields) {
		const file = typed && value.startsWith("@") ? apiInput(value.slice(1), input) : undefined;
		if (name === "query") {
			text.push(file === null ? UNREADABLE_FILE : (file ?? value));
			if (isVariable(value)) text.push(input.line);
			// Any other field is a variable of the query, which holds no mutation of its own.
		} else if (name !== "body" && file) text.push(file);
	}
	for (const file of parsed.values("--input")) text.push(apiInput(file, input) ?? UNREADABLE_FILE);
	// A substitution's commands are in the line, whatever stdin holds.
	if (parsed.substituted) text.push(input.line);
	return text;
}

export function externalGhWrite(
	parsed: GhArguments,
	dir: Directory,
	ghRepo: string | undefined,
	external: (owner: string) => boolean,
	input: CommandInput = { dir, line: "" },
): boolean {
	const { words, repo } = parsed;
	const [group, command = "", ...positionals] = words;
	const implicit = () => (ghRepo ? repoOwner(ghRepo) : dir.known ? defaultOwner(dir.path) : null);
	if (group === "api") {
		const method = (parsed.method ?? (parsed.hasBody ? "POST" : "GET")).toUpperCase();
		if (method === "GET") return false;
		if (/^(?:https:\/\/api\.github\.com)?\/?graphql(?:[/?]|$)/i.test(command)) {
			// A GraphQL mutation names no owner in its endpoint, so judge the repository the command works in. A query the
			// hook cannot read, such as one a shell variable or a pipe supplies, could hold one.
			const text = apiGraphqlText(parsed, input);
			const unseen = input.stdin === undefined || (input.stdin === "text" && expandsStdin(input.line));
			const piped = [
				...parsed.values("--input"),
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
