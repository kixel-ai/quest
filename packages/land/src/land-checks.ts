import type { GitHub } from "@kixel-ai/quest-core/github/client";
/** Keep GitHub tokens out of job log excerpts. */
export function redactTokens(text: string): string {
	return text.replace(/\b(?:gh[oprsu]_|github_pat_)[A-Za-z0-9_]{20,}/g, "[redacted token]");
}
/** A job log as GitHub serves it, without its byte-order mark or per-line timestamps, and with no token. */
export function cleanLog(text: string): string {
	return redactTokens(text.replace(/^\uFEFF/, "").replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /gm, ""));
}

/** A GitHub Actions job's log, or a note saying GitHub keeps none, as after its retention. */
export async function jobLog(github: GitHub, repository: string, id: number): Promise<string> {
	const response = await github.request(`/repos/${repository}/actions/jobs/${id}/logs`, { allow: [404, 410] });
	return response.ok ? cleanLog(await response.text()) : `(GitHub has no log for this job: HTTP ${response.status})`;
}
