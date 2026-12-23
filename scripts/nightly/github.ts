import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

/** A repository-relative GitHub REST request. */
export type Api = (path: string, body?: object, method?: string) => Promise<unknown>;

/** An artifact's zip, or null once it expired. One GitHub REST request, as the storage it redirects to is not GitHub's API. */
export type Download = (path: string) => Promise<Uint8Array<ArrayBuffer> | null>;

/** A refused request, whose status tells a deleted object from an outage. */
export class HttpError extends Error {
	readonly status: number;
	constructor(status: number, path: string, body = "") {
		super(`HTTP ${status} for ${path}${body && `: ${body}`}`);
		this.status = status;
	}
}

/** Sends only to GitHub's API, with the step's scoped token. */
function send(path: string, options: RequestInit = {}) {
	const { GITHUB_API_URL = "https://api.github.com", GITHUB_REPOSITORY, GH_TOKEN } = process.env;
	return fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
		...options,
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${GH_TOKEN}`,
			"User-Agent": "quest",
			"X-GitHub-Api-Version": "2022-11-28",
		},
	});
}

/** No error response is an empty page. */
export const api: Api = async (path, body, method = "POST") => {
	const response = await send(path, body && { method, body: JSON.stringify(body) });
	const text = await response.text();
	if (!response.ok) throw new HttpError(response.status, path, text);
	return text.trim() ? JSON.parse(text) : null;
};

/** Follow the storage redirect by hand, so storage never sees the token. */
export const download: Download = async (path) => {
	const pointer = await send(path, { redirect: "manual" });
	await pointer.body?.cancel();
	if (pointer.status === 404 || pointer.status === 410) return null;
	const location = pointer.headers.get("location");
	if (pointer.status !== 302 || !location?.startsWith("https://")) throw new HttpError(pointer.status, path);
	const response = await fetch(location, { headers: { "User-Agent": "quest" } });
	if (!response.ok) throw new HttpError(response.status, `${path} from storage`);
	return new Uint8Array(await response.arrayBuffer());
};

/** Read the full listing, stopping early when the caller has enough evidence. */
export async function* pages<T>(request: Api, path: string, key?: string, size = 100): AsyncGenerator<T> {
	for (let page = 1; ; page++) {
		const response = await request(`${path}${path.includes("?") ? "&" : "?"}per_page=${size}&page=${page}`);
		const items = key ? (response as Record<string, unknown>)[key] : response;
		if (!Array.isArray(items)) throw new Error(`Invalid GitHub listing for ${path}`);
		yield* items;
		if (items.length < size) return;
	}
}

/** Git in the caller checkout, which sits beside the workflow's pinned Quest. */
export function git(...args: string[]): string {
	return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

/** A full commit or gitlink id, safe as a revision and in Actions output. */
export function sha(value: unknown): string {
	if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) throw new Error("Expected a full SHA");
	return value;
}

/** Append one single-line step output. */
export function output(key: string, value: string) {
	if (/[\r\n]/.test(value)) throw new Error("Multiline step output");
	appendFileSync(process.env.GITHUB_OUTPUT!, `${key}=${value}\n`);
}

/** Leave the evidence in the job summary and log. */
export function summary(text: string) {
	console.log(text);
	appendFileSync(process.env.GITHUB_STEP_SUMMARY!, `${text}\n`);
}
