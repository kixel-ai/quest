import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

/** A repository-relative GitHub REST request. */
export type Api = (path: string, body?: object, method?: string) => unknown;

/** Use the step's scoped token. No error response is an empty page. */
export const api: Api = (path, body, method = "POST") => {
	const output = execFileSync(
		"gh",
		["api", `repos/${process.env.GITHUB_REPOSITORY}/${path}`, ...(body ? ["-X", method, "--input", "-"] : [])],
		{ input: JSON.stringify(body), encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
	);
	return output.trim() ? JSON.parse(output) : null;
};

/** Read the full listing, stopping early when the caller has enough evidence. */
export function* pages<T>(request: Api, path: string, key?: string): Generator<T> {
	for (let page = 1; ; page++) {
		const response = request(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
		const items = key ? (response as Record<string, unknown>)[key] : response;
		if (!Array.isArray(items)) throw new Error(`Invalid GitHub listing for ${path}`);
		yield* items;
		if (items.length < 100) return;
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
