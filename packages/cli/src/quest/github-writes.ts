// Identify the destination of a GitHub write without running gh or contacting GitHub.

import { questCommand } from "@kixel-ai/quest-core/wrappers";
import { originRepository, parsePull, readRemote, remoteRepository } from "../pr/github";
import { git } from "../sys/git";
import { readConfig } from "../sys/user-config";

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

/** Skip option values so a title, body or field that looks like a URL never becomes the target. */
const VALUE_FLAGS =
	/^(?:--(?:body|body-file|title|base|head|label|assignee|milestone|project|reviewer|template|header|hostname|jq|cache|preview|comment|reason)|-[acdeisvw]*[btFBHlamprq])$/;

export interface GhArguments {
	/** Positional words after global and command options have been removed. */
	words: string[];
	repo?: string;
	method?: string;
	/** A field or input option makes `gh api` use POST when no method is supplied. */
	hasBody: boolean;
	fields: { name: string; value: string }[];
}

/** Parse the options shared by `gh api`, `gh pr`, and `gh issue` policy checks. */
export function parseGhArguments(args: string[]): GhArguments {
	const words: string[] = [];
	let repo: string | undefined;
	let method: string | undefined;
	let hasBody = false;
	const fields: { name: string; value: string }[] = [];
	const addField = (value: string | undefined) => {
		if (value === undefined) return;
		const at = value.indexOf("=");
		if (at > 0) fields.push({ name: value.slice(0, at), value: value.slice(at + 1) });
	};
	const api = () => words[0] === "api";
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			words.push(...args.slice(i + 1));
			break;
		}
		const longRepo = /^(?:--repo)(?:=(.*))?$/.exec(arg);
		if (longRepo) {
			repo = longRepo[1] || args[++i];
			continue;
		}
		const short = /^-([^-].*)$/s.exec(arg)?.[1];
		if (short !== undefined) {
			let consumed = false;
			for (let j = 0; j < short.length; j++) {
				const flag = short[j]!;
				const rest = short.slice(j + 1).replace(/^=/, "");
				if (flag === "R") {
					repo = rest || args[++i];
					consumed = true;
					break;
				}
				if (flag === "X" && api()) {
					method = (rest || args[++i] || method)?.toUpperCase();
					consumed = true;
					break;
				}
				if ((flag === "f" || flag === "F") && api()) {
					hasBody = true;
					const value = rest || args[++i];
					addField(value);
					consumed = true;
					break;
				}
				if (flag === "F") {
					const value = rest || args[++i];
					addField(value);
					consumed = true;
					break;
				}
				if ("btBHlamprq".includes(flag) && !(words[1] === "review" && (flag === "a" || flag === "r"))) {
					if (!rest) i++;
					consumed = true;
					break;
				}
			}
			if (consumed) continue;
		}
		const methodMatch = /^(?:--method)(?:=(.*))?$/.exec(arg);
		if (methodMatch) {
			method = (methodMatch[1] || args[++i] || method)?.toUpperCase();
			continue;
		}
		const fieldMatch = /^(?:--(?:field|raw-field))(?:=(.*))?$/s.exec(arg);
		if (fieldMatch) {
			const value = fieldMatch[1] || args[++i];
			addField(value);
			if (api()) hasBody = true;
			continue;
		}
		const inputMatch = /^(?:--input)(?:=(.*))?$/s.exec(arg);
		if (inputMatch) {
			if (api()) hasBody = true;
			if (!arg.includes("=")) i++;
			continue;
		}
		if (VALUE_FLAGS.test(arg) && !(words[1] === "review" && ["-a", "-r", "--comment"].includes(arg))) {
			i++;
			continue;
		}
		if (api() && /^--(?:header|hostname|jq|template|cache|preview)=/.test(arg)) {
			continue;
		}
		if (api() && /^-(?:[is]*[fF])(?:=|[^=])/.test(arg)) {
			hasBody = true;
			continue;
		}
		if (!arg.startsWith("-")) words.push(arg);
	}
	return { words, repo, method, hasBody, fields };
}

/** The first component of gh's [HOST/]OWNER/REPO, including a github.com URL. */
function repoOwner(repo: string): string {
	return repo.replace(/\/$/, "").split("/").at(-2) ?? "";
}

export function externalGhWrite(
	args: string[],
	dir: string,
	ghRepo: string | undefined,
	external: (owner: string) => boolean,
): boolean {
	const parsed = parseGhArguments(args);
	const { words, repo } = parsed;
	const [group, command = "", ...positionals] = words;
	const implicit = () => (ghRepo ? repoOwner(ghRepo) : defaultOwner(dir));
	if (group === "api") {
		const method = (parsed.method ?? (parsed.hasBody ? "POST" : "GET")).toUpperCase();
		if (method === "GET") return false;
		const owner = /^(?:https:\/\/api\.github\.com)?\/?repos\/([^/]+)\/[^/]+\/(?:issues|pulls)(?:[/?]|$)/i.exec(
			command,
		)?.[1];
		if (!owner) return false;
		return external(owner === "{owner}" || owner === ":owner" ? implicit() : owner);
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
	return !explicit && external(implicit());
}
