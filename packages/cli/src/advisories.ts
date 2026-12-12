// `quest advisories`: a repository's unpublished security advisories and their private forks' open PRs, read
// straight from GitHub and printed, never cached, logged, counted, or sent anywhere else.
import { setTimeout as sleep } from "node:timers/promises";
import type { Repository } from "@kixel-ai/quest-core/core";
import {
	GitHubReader,
	type ObjectValue,
	array,
	link,
	object,
	repositoryPath,
	string,
} from "@kixel-ai/quest-core/github/client";

/** An open PR in an advisory's temporary private fork. */
export interface ForkPull {
	number: number;
	url: string;
	draft: boolean;
	updatedAt: string;
}

/** An advisory's temporary private fork and its open PRs, or the HTTP status that hid them. */
export interface PrivateFork {
	repository: string;
	url: string;
	pulls: { status: "listed"; pulls: ForkPull[] } | { status: "unavailable"; http: 403 | 404 };
}

/** A draft or triage advisory, without its summary or description so a paste of the output leaks no details. */
export interface Advisory {
	ghsaId: string;
	state: "draft" | "triage";
	severity: string | null;
	createdAt: string;
	updatedAt: string;
	url: string;
	privateFork: PrivateFork | null;
}

/** GitHub refused the advisory listing: the token lacks `repository_advisories:read` or cannot see the repository. */
export class AdvisoriesUnavailable extends Error {
	constructor(repository: Repository, http: number) {
		super(
			`GitHub HTTP ${http} listing ${repository.owner}/${repository.repo}'s security advisories: the token needs ` +
				"repository_advisories:read (Repository security advisories: read) and access to the repository; " +
				"this is not 0 advisories",
		);
	}
}

/**
 * A reader on `token` with the global `fetch` itself and no response cache, so no advisory route, private-fork
 * slug, or body reaches the request log or the disk cache.
 */
export function advisoryReader(token: string, warn: (message: string) => void): GitHubReader {
	return new GitHubReader({ fetch, now: Date.now, sleep, readToken: token, warn, quota: "fail" });
}

/** Every page of `path`, or the 403/404 status GitHub refused it with. */
async function pages(github: GitHubReader, path: string): Promise<ObjectValue[] | 403 | 404> {
	const rows: ObjectValue[] = [];
	for (let next: string | undefined = path; next;) {
		const response = await github.request(next, { allow: [403, 404] });
		if (response.status === 403 || response.status === 404) return response.status;
		rows.push(...array(await response.json()));
		next = link(response, "next");
	}
	return rows;
}

/** A nullable string field. */
function optional(value: unknown): string | null {
	return value === null || value === undefined ? null : string(value);
}

/**
 * `repository`'s draft and triage advisories visible to the reader's token, each with its private fork's open PRs.
 * GitHub answers a caller who may not see unpublished advisories with an empty list, so an empty result means none
 * visible to this token, not none at all; a 403 or 404 throws {@link AdvisoriesUnavailable}.
 */
export async function advisories(github: GitHubReader, repository: Repository): Promise<Advisory[]> {
	const found: Advisory[] = [];
	for (const state of ["draft", "triage"] as const) {
		const rows = await pages(
			github,
			`${repositoryPath(repository)}/security-advisories?state=${state}&per_page=100`,
		);
		if (typeof rows === "number") throw new AdvisoriesUnavailable(repository, rows);
		for (const row of rows) {
			const fork = row.private_fork == null ? null : object(row.private_fork);
			found.push({
				ghsaId: string(row.ghsa_id),
				state,
				severity: optional(row.severity),
				createdAt: string(row.created_at),
				updatedAt: string(row.updated_at),
				url: string(row.html_url),
				privateFork: fork && {
					repository: string(fork.full_name),
					url: string(fork.html_url),
					pulls: await forkPulls(github, string(fork.full_name)),
				},
			});
		}
	}
	return found;
}

async function forkPulls(github: GitHubReader, fullName: string): Promise<PrivateFork["pulls"]> {
	const rows = await pages(github, `${forkPath(fullName)}/pulls?state=open&per_page=100`);
	if (typeof rows === "number") return { status: "unavailable", http: rows };
	return {
		status: "listed",
		pulls: rows.map((pull) => {
			if (typeof pull.number !== "number") throw new Error("invalid GitHub response: expected a PR number");
			return {
				number: pull.number,
				url: string(pull.html_url),
				draft: pull.draft === true,
				updatedAt: string(pull.updated_at),
			};
		}),
	};
}

/** How long ago `then` was, in whole days, or hours under a day. */
function age(then: string, now: number): string {
	const hours = Math.max(0, Math.floor((now - Date.parse(then)) / 3_600_000));
	return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** Plain output lines for `found` in `repository`. */
export function advisoryLines(repository: Repository, found: Advisory[], now: number): string[] {
	if (found.length === 0)
		return [`0 draft/triage advisories visible to this token in ${repository.owner}/${repository.repo}`];
	const lines: string[] = [];
	for (const advisory of found) {
		lines.push(
			`${advisory.ghsaId} ${advisory.state} ${advisory.severity ?? "unrated"} created ${advisory.createdAt} ` +
				`(${age(advisory.createdAt, now)} ago) updated ${advisory.updatedAt} ${advisory.url}`,
		);
		const fork = advisory.privateFork;
		if (fork === null) {
			lines.push("  no private fork");
			continue;
		}
		if (fork.pulls.status === "unavailable") {
			lines.push(`  fork ${fork.repository} ${fork.url} pulls unavailable (GitHub HTTP ${fork.pulls.http})`);
			continue;
		}
		lines.push(`  fork ${fork.repository} ${fork.url} ${fork.pulls.pulls.length} open PRs`);
		for (const pull of fork.pulls.pulls)
			lines.push(`  pr #${pull.number} ${pull.draft ? "draft" : "ready"} updated ${pull.updatedAt} ${pull.url}`);
	}
	return lines;
}

/** The REST path of a fork named `owner/repo`. */
function forkPath(fullName: string): string {
	const [owner, repo, ...rest] = fullName.split("/");
	if (!owner || !repo || rest.length > 0)
		throw new Error("invalid GitHub response: expected an owner/repo fork name");
	return repositoryPath({ owner, repo });
}
