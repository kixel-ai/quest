// Plan a release from git, or a pause or rollback from paginated GitHub release metadata.
//
//   release-plan.ts next <released> <head> [patch|minor|major]
//       Print `version=X.Y.Z`, the given bump (patch by default) of the greatest vX.Y.Z tag, and `release=true` or
//       `release=false`: whether the commits in <released>..<head> change what a release ships. An empty
//       <released> means nothing is released yet, so every commit up to <head> counts.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

import { lockChanged } from "./release-lock";

/**
 * What a release ships or is built and checked by: everything the binaries and the flake package build from
 * (`packages/cli/assets/` is bundled into the binary), every file Release publishes, such as
 * `scripts/release/installer.sh`, the workflows that build, check, and publish it, and the shared action and workflows other repositories call at a
 * release, with the token redaction `ci-alert.yml` runs from `packages/land`. bun.lock is judged apart, by
 * `lockChanged`.
 */
const SHIPS =
	/^(packages\/(cli|core|github|protocol)\/(src\/|package\.json$)|packages\/land\/src\/land-checks\.ts$|packages\/cli\/(assets\/|bunfig\.toml$)|nix\/|scripts\/|package\.json$|bunfig\.toml$|tsconfig\.json$|flake\.(nix|lock)$|\.github\/workflows\/(release|rollback-release|gate-macos|install-check|batch|promote|platform|npm-publish|ci-alert|nix-cache-publish)\.yml$|\.github\/actions\/)/;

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

export interface ReleaseInfo {
	tag_name: string;
	name: string | null;
	body: string | null;
	draft: boolean;
	prerelease: boolean;
	assets: { name: string; state: string }[];
}

type Version = [bigint, bigint, bigint];

function version(tag: string): Version | null {
	const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
	return match ? [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)] : null;
}

function greater([a, b, c]: Version, [x, y, z]: Version): boolean {
	return (a - x || b - y || c - z) > 0n;
}

const MARKER = "Rolled-back: true";
function marked(body: string | null): boolean {
	return body?.split(/\r?\n/).includes(MARKER) ?? false;
}

function yanked(release: ReleaseInfo): boolean {
	return release.name?.startsWith("[yanked] ") || marked(release.body);
}

export function scheduledReleasePaused(latestTag: string, releases: ReleaseInfo[]): boolean {
	const latest = version(latestTag);
	if (latestTag && !latest) throw new Error(`invalid latest tag: ${latestTag}`);
	return releases.some((release) => {
		if (release.draft || !yanked(release)) return false;
		const candidate = version(release.tag_name);
		return candidate !== null && (latest === null || greater(candidate, latest));
	});
}

const REQUIRED_ASSETS = [
	"quest-aarch64-apple-darwin.tar.gz",
	"quest-aarch64-unknown-linux-gnu.tar.gz",
	"quest-x86_64-unknown-linux-gnu.tar.gz",
	"quest-x86_64-pc-windows-msvc.zip",
	"quest-aarch64-pc-windows-msvc.zip",
	"quest-installer.sh",
	"SHA256SUMS",
];

/** Validate the entire rollback before either edit. An empty target leaves latest alone. */
export function rollback(latest: string, badTag: string, requested: string, releases: ReleaseInfo[]) {
	const limit = version(badTag);
	if (!limit || (requested && !version(requested))) throw new Error("expected vX.Y.Z release tags");
	const published = releases.filter((r) => r.draft === false);
	const bad = published.find((r) => r.tag_name === badTag);
	if (!bad) throw new Error(`no published release for ${badTag}`);
	const notes = marked(bad.body) ? bad.body! : `${MARKER}\n${bad.body ?? ""}`;
	if (!requested && latest !== badTag) return { target: "", notes };

	let target = published.find((r) => r.tag_name === requested);
	if (!requested) {
		let best: Version | null = null;
		for (const release of published) {
			const candidate = version(release.tag_name);
			if (!candidate || release.prerelease !== false || yanked(release) || !greater(limit, candidate)) continue;
			if (!best || greater(candidate, best)) {
				best = candidate;
				target = release;
			}
		}
	}
	if (!target || target === bad || yanked(target)) throw new Error("no eligible rollback target");
	const uploaded = new Set(target.assets.filter((asset) => asset.state === "uploaded").map((asset) => asset.name));
	for (const asset of REQUIRED_ASSETS) {
		if (!uploaded.has(asset)) throw new Error(`${target.tag_name} missing ${asset}`);
	}
	return { target: target.tag_name, notes };
}

/** Open red-suite quests present at `head`, excluding the directory marker. */
export function redSuites(head: string, cwd = process.cwd()): string[] {
	return git(cwd, "ls-tree", "-r", "--name-only", head, "--", "quest/").filter(
		(path) => /^quest\/[^/]+\/red\/[^/]+\.md$/.test(path) && !path.endsWith("/README.md"),
	);
}

function git(cwd: string, ...args: string[]): string[] {
	return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split("\n")
		.filter((line) => line !== "");
}

/** The next version and whether `released..head` (all of `head` when `released` is empty) ships, in `cwd`'s repo. */
export function next(
	released: string,
	head: string,
	bump: Bump,
	cwd = process.cwd(),
	{ allowRedSuites = false, enforceRedSuites = true }: { allowRedSuites?: boolean; enforceRedSuites?: boolean } = {},
): Plan {
	// Greater than every tag, even one whose release never published.
	let greatest: Version = [0n, 0n, 0n];
	for (const tag of git(cwd, "tag", "-l", "v*")) {
		const candidate = version(tag);
		if (candidate && greater(candidate, greatest)) greatest = candidate;
	}
	let [major, minor, patch] = greatest;
	// Commit subjects never pick the bump; a minor or major cut is an explicit choice.
	if (bump === "patch") patch++;
	else if (bump === "minor") [minor, patch] = [minor + 1n, 0n];
	else [major, minor, patch] = [major + 1n, 0n, 0n];
	const paths = git(cwd, "log", "--format=", "--name-only", "--no-renames", released ? `${released}..${head}` : head);
	const others = paths.filter((path) => path !== "bun.lock");
	// A range touching only bun.lock ships when it changes what the CLI resolves; with nothing released, it ships.
	const release =
		ships(others) || (others.length < paths.length && (released === "" || lockChanged(released, head, cwd)));
	const red = redSuites(head, cwd);
	if (release && enforceRedSuites && red.length > 0 && !allowRedSuites)
		throw new Error(
			`release blocked by open red suites on ${head}: ${red.join(", ")}; pass --allow-red-suites for an emergency release`,
		);
	return { version: `${major}.${minor}.${patch}`, release };
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const [command, latest, badTag, requested, notesFile] = args;
	if ((command === "pause" && args.length === 2) || (command === "rollback" && args.length === 5)) {
		// gh api --paginate --slurp returns one array per page, including empty pages.
		const pages = JSON.parse(readFileSync(0, "utf8")) as ReleaseInfo[][];
		if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw new Error("invalid release pages");
		const releases = pages.flat();
		if (command === "pause") console.log(scheduledReleasePaused(latest!, releases));
		else {
			const plan = rollback(latest!, badTag!, requested!, releases);
			writeFileSync(notesFile!, plan.notes);
			console.log(plan.target);
		}
		process.exit(0);
	}
	const [, released, head, bump = "patch", ...rest] = args;
	const allowRedSuites = rest.length === 1 && rest[0] === "--allow-red-suites";
	const skipRedSuiteGate = rest.length === 1 && rest[0] === "--skip-red-suite-gate";
	if (
		command !== "next" ||
		released === undefined ||
		!head ||
		(rest.length > 0 && !allowRedSuites && !skipRedSuiteGate) ||
		(allowRedSuites && skipRedSuiteGate) ||
		!BUMPS.includes(bump as Bump)
	) {
		console.error(
			"usage: release-plan.ts next <released-tag-or-empty> <head> [patch|minor|major] [--allow-red-suites|--skip-red-suite-gate]",
		);
		process.exit(2);
	}
	const plan = next(released, head, bump as Bump, process.cwd(), {
		allowRedSuites,
		enforceRedSuites: !skipRedSuiteGate,
	});
	console.log(`version=${plan.version}\nrelease=${plan.release}`);
}
