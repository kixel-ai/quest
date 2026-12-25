// Git repositories for tests, made without the caller's configuration.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { template } from "@kixel-ai/quest-test-support/teardown";
import type { RemoteRead } from "../src/pr/land";
import { git } from "../src/sys/git";

/**
 * Settings for every fixture repository: an identity, no signing, and no
 * automatic maintenance, which would spawn another git after each commit, fetch, or merge.
 */
export const GIT_SETTINGS: Record<string, string> = {
	"user.name": "Test",
	"user.email": "test@example.com",
	"commit.gpgsign": "false",
	"maintenance.auto": "false",
};

/** A remote read with plain local Git, for fixture remotes that need no credentials. */
export const readRemote: RemoteRead = async (root, args) => git(root, args, { trusted: true });

/**
 * Add `settings`, by `section[.subsection].name`, to the config of the
 * repository at `dir`, bare or not, without spawning git. Each adds a value,
 * so set only keys the config lacks.
 */
export function configure(dir: string, settings: Record<string, string>): void {
	// Subsections and quoted values escape `"` and `\`, as in a Windows path.
	const quote = (text: string) => `"${text.replace(/["\\]/g, "\\$&")}"`;
	const sections = Object.entries(settings).map(([key, value]) => {
		const first = key.indexOf(".");
		const last = key.lastIndexOf(".");
		const subsection = first === last ? "" : ` ${quote(key.slice(first + 1, last))}`;
		return `[${key.slice(0, first)}${subsection}]\n\t${key.slice(last + 1)} = ${quote(value)}\n`;
	});
	const git = join(dir, ".git");
	appendFileSync(existsSync(git) ? join(git, "config") : join(dir, "config"), sections.join(""));
}

/** Empty repositories on main, with `GIT_SETTINGS`. */
const repositories = {
	work: template((dir) => {
		execFileSync("git", ["init", "-q", "-b", "main", dir], { stdio: "ignore" });
		configure(dir, GIT_SETTINGS);
	}),
	bare: template((dir) => {
		execFileSync("git", ["init", "-q", "--bare", "-b", "main", dir], { stdio: "ignore" });
		configure(dir, GIT_SETTINGS);
	}),
};

/**
 * Make `dir`, or a fresh temporary directory, a new repository on main with
 * `GIT_SETTINGS`, keeping any files already in it. Returns its path.
 */
export function initRepository(dir?: string, { bare = false } = {}): string {
	return bare ? repositories.bare(dir) : repositories.work(dir);
}
