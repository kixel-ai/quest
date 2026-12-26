// What a failed reviewer's own output may show in an error: bounded, with its credentials removed.

import { flat } from "./types";

/** Credentials by their form, whichever tool printed them. */
const TOKEN =
	/\b(?:Bearer|Basic)\s+[\w.~+/=-]{8,}|\b(?:sk|pk|rk|xox[a-z]|gh[oprsu]|github_pat)[-_][\w-]{10,}|\bAIza[\w-]{20,}|\beyJ[\w-]{10,}(?:\.[\w-]+)*/gi;

/** A credential after its name, as in `api_key=...` or `"token": "..."`, and one inside a URL. */
const NAMED =
	/((?:(?:api|access)[_-]?key|[?&]key|token|secret|password|passwd|authorization|cookie)["']?\s*[:=]\s*["']?)(?!\[redacted\])[^\s"',;&}]{6,}/gi;
const USERINFO = /(\/\/)[^\s/@]+@/g;

/** Variables that hold a credential the CLI could echo. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|HEADERS/i;

/** `text` without the credentials `env` gave the CLI, or any that look like one. */
export function redacted(text: string, env: NodeJS.ProcessEnv): string {
	const secrets = Object.entries(env)
		.filter(([name]) => SECRET_NAME.test(name))
		.flatMap(([, value]) => value?.split(/\s+/) ?? [])
		.filter((value) => value.length >= 8)
		// Longest first, so none leaves the end of another behind.
		.sort((a, b) => b.length - a.length);
	const known = secrets.reduce((rest, secret) => rest.replaceAll(secret, "[redacted]"), text);
	return known.replace(TOKEN, "[redacted]").replace(NAMED, "$1[redacted]").replace(USERINFO, "$1[redacted]@");
}

/** How many of stderr's first and last lines an error quotes. */
const EDGE = 5;

/** The first and last lines of `stderr`, since a CLI may name its cause at either end. */
export function edges(stderr: string): string {
	const lines = stderr.split("\n").filter((line) => line.trim() !== "");
	if (lines.length <= 2 * EDGE) return lines.join("\n");
	return [...lines.slice(0, EDGE), `… ${lines.length - 2 * EDGE} lines …`, ...lines.slice(-EDGE)].join("\n");
}

/** The most of an HTTP error's body an error quotes, which may be a proxy's whole page. */
const BODY = 300;

/** An HTTP error's body on one line, without a proxy page's markup. */
export function brief(body: string): string {
	const said = flat(body.replace(/<(style|script)\b[\s\S]*?<\/\1>|<[^>]*>/gi, " "));
	return said.length > BODY ? `${said.slice(0, BODY - 1).trimEnd()}…` : said;
}
