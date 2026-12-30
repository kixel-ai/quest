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
	const words: string[] = [];
	let repo: string | undefined;
	let method: string | undefined;
	let body = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			words.push(...args.slice(i + 1));
			break;
		}
		const flag = /^(?:--repo(?:=|$)|-[acdeirsvw]*R=?)(.*)$/s.exec(arg);
		if (flag) repo = flag[1] || args[++i];
		else if (words[0] === "api" && /^(?:--method(?:=|$)|-[is]*X)/.test(arg))
			method = arg.replace(/^(?:--method|-[is]*X)=?/, "") || args[++i];
		else if (words[0] === "api" && /^(?:--(?:field|raw-field|input)(?:=|$)|-[is]*[fF])/.test(arg)) {
			body = true;
			if (/^(?:--(?:field|raw-field|input)|-[is]*[fF])$/.test(arg)) i++;
		} else if (VALUE_FLAGS.test(arg) && !(words[1] === "review" && ["-a", "-r", "--comment"].includes(arg))) i++;
		else if (!arg.startsWith("-")) words.push(arg);
	}
	const [group, command = "", ...positionals] = words;
	const implicit = () => (ghRepo ? repoOwner(ghRepo) : defaultOwner(dir));
	if (group === "api") {
		if (method === undefined ? !body : method.toUpperCase() === "GET") return false;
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
