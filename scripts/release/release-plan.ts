// Plan a Release run from git alone, so each of its decisions is testable offline.
//
//   release-plan.ts next <released> <head> [patch|minor|major]
//       Print `version=X.Y.Z`, the given bump (patch by default) of the greatest vX.Y.Z tag, and `release=true` or
//       `release=false`: whether the commits in <released>..<head> change what a release ships. An empty
//       <released> means nothing is released yet, so every commit up to <head> counts.
import { execFileSync } from "node:child_process";

import { lockChanged } from "./release-lock";

/**
 * What a release ships or is built and checked by: everything the binaries and the flake package build from
 * (`packages/cli/assets/` is bundled into the binary), every file Release publishes, such as
 * `scripts/release/installer.sh`, the workflows that build, check, and publish it, and the shared action and workflows other repositories call at a
 * release, with the token redaction `ci-alert.yml` runs from `packages/land`. bun.lock is judged apart, by
 * `lockChanged`.
 */
const SHIPS =
	/^(packages\/(cli|core|github|local|manifest|protocol)\/(src\/|package\.json$)|packages\/land\/src\/land-checks\.ts$|packages\/cli\/(assets\/|bunfig\.toml$)|nix\/|scripts\/|package\.json$|bunfig\.toml$|tsconfig\.json$|flake\.(nix|lock)$|\.github\/workflows\/(release|gate-macos|install-check|batch|promote|platform|npm-publish|ci-alert|dependabot-land|nix-cache-publish)\.yml$|\.github\/actions\/)/;

export const BUMPS = ["patch", "minor", "major"] as const;
export type Bump = (typeof BUMPS)[number];

/** Whether any of `paths` could change what a release ships, bun.lock included. */
export function ships(paths: string[]): boolean {
	return paths.some((path) => path === "bun.lock" || SHIPS.test(path));
}

export interface Plan {
	version: string;
	release: boolean;
}

function git(cwd: string, ...args: string[]): string[] {
	return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split("\n")
		.filter((line) => line !== "");
}

/** The next version and whether `released..head` (all of `head` when `released` is empty) ships, in `cwd`'s repo. */
export function next(released: string, head: string, bump: Bump, cwd = process.cwd()): Plan {
	// Greater than every tag, even one whose release never published.
	let [major, minor, patch] = [0, 0, 0];
	for (const tag of git(cwd, "tag", "-l", "v*")) {
		const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
		if (!match) continue;
		const [a, b, c] = match.slice(1).map(Number) as [number, number, number];
		if ((a - major || b - minor || c - patch) > 0) [major, minor, patch] = [a, b, c];
	}
	// Commit subjects never pick the bump; a minor or major cut is an explicit choice.
	if (bump === "patch") patch++;
	else if (bump === "minor") [minor, patch] = [minor + 1, 0];
	else [major, minor, patch] = [major + 1, 0, 0];
	const paths = git(cwd, "log", "--format=", "--name-only", "--no-renames", released ? `${released}..${head}` : head);
	const others = paths.filter((path) => path !== "bun.lock");
	// A range touching only bun.lock ships when it changes what the CLI resolves; with nothing released, it ships.
	const release =
		ships(others) || (others.length < paths.length && (released === "" || lockChanged(released, head, cwd)));
	return { version: `${major}.${minor}.${patch}`, release };
}

if (import.meta.main) {
	const [command, released, head, bump = "patch", ...rest] = process.argv.slice(2);
	if (command !== "next" || released === undefined || !head || rest.length || !BUMPS.includes(bump as Bump)) {
		console.error("usage: release-plan.ts next <released-tag-or-empty> <head> [patch|minor|major]");
		process.exit(2);
	}
	const plan = next(released, head, bump as Bump);
	console.log(`version=${plan.version}\nrelease=${plan.release}`);
}
