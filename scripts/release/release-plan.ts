// Plan a release from git, or a pause or rollback from GitHub release metadata. github-release.ts applies the latter.
//
//   release-plan.ts next <released> <head> [patch|minor|major] [--yanked <tag>]
//       Print `version=X.Y.Z`, the given bump (patch by default) of the greatest vX.Y.Z tag, and `release=true` or
//       `release=false`: whether <head> differs from where it left <released> in what a release ships. An empty
//       <released> means nothing is released yet, so every file at <head> counts.
//       Differing from the yanked release that `--yanked` names also counts.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

import { lockChanged } from "./release-lock";

/**
 * What a release ships or is built and checked by: everything the binaries and the flake package build from
 * (`packages/cli/assets/` is bundled into the binary), every file Release publishes, such as
 * `scripts/release/installer.sh`, the workflows that build, check, and publish it, and the shared action and workflows other repositories call at a
 * release, with the token redaction `ci-alert.yml` runs from `packages/land`. bun.lock is judged apart, by
 * `lockChanged`.
 */
const SHIPS =
	/^(packages\/(cli|core|github|protocol)\/(src\/|package\.json$)|packages\/land\/src\/land-checks\.ts$|packages\/cli\/(assets\/|bunfig\.toml$)|nix\/|scripts\/|package\.json$|bunfig\.toml$|tsconfig\.json$|flake\.(nix|lock)$|\.github\/workflows\/(release|rollback-release|gate-macos|install-check|batch|promote|back-sync|platform|npm-publish|ci-alert|nix-cache-publish)\.yml$|\.github\/actions\/)/;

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
	id: number;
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

/** The latest release's version, or null when an empty tag says there is none. */
function latestVersion(tag: string): Version | null {
	const latest = version(tag);
	if (tag && !latest) throw new Error(`invalid latest tag: ${tag}`);
	return latest;
}

/**
 * The greatest yanked release above latest, or an empty tag. While there is one, scheduled cuts pause and a manual one
 * supersedes it.
 */
export function yankedAbove(latestTag: string, releases: ReleaseInfo[]): string {
	let above = latestVersion(latestTag);
	let tag = "";
	for (const release of releases) {
		const candidate = version(release.tag_name);
		if (release.draft || !yanked(release) || !candidate || (above && !greater(candidate, above))) continue;
		above = candidate;
		tag = release.tag_name;
	}
	return tag;
}

export const REQUIRED_ASSETS = [
	"quest-aarch64-apple-darwin.tar.gz",
	"quest-aarch64-unknown-linux-gnu.tar.gz",
	"quest-x86_64-unknown-linux-gnu.tar.gz",
	"quest-x86_64-pc-windows-msvc.zip",
	"quest-aarch64-pc-windows-msvc.zip",
	"quest-installer.sh",
	"SHA256SUMS",
];

/**
 * Validate the entire rollback before either edit. An empty target leaves latest alone.
 *
 * Yanking `badTag` takes latest off it before the target is promoted. A yanked tag with latest still below it may thus
 * be a rollback that stopped between its edits, so planning it again picks the target again.
 */
export function rollback(latestTag: string, badTag: string, requested: string, releases: ReleaseInfo[]) {
	const limit = version(badTag);
	if (!limit || (requested && !version(requested))) throw new Error("expected vX.Y.Z release tags");
	const published = releases.filter((r) => r.draft === false);
	const bad = published.find((r) => r.tag_name === badTag);
	if (!bad) throw new Error(`no published release for ${badTag}`);
	const notes = marked(bad.body) ? bad.body! : `${MARKER}\n${bad.body ?? ""}`;
	const latest = latestVersion(latestTag);
	const unfinished = yanked(bad) && (latest === null || greater(limit, latest));
	if (!requested && latestTag !== badTag && !unfinished) return { target: "", notes };

	const eligible = (release: ReleaseInfo): Version | null => {
		const candidate = version(release.tag_name);
		return candidate && release.prerelease === false && !yanked(release) && greater(limit, candidate)
			? candidate
			: null;
	};
	let target = published.find((r) => r.tag_name === requested);
	if (!requested) {
		let best: Version | null = null;
		for (const release of published) {
			const candidate = eligible(release);
			if (candidate && (!best || greater(candidate, best))) {
				best = candidate;
				target = release;
			}
		}
	}
	if (!target || !eligible(target)) throw new Error("no eligible rollback target");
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

/** Whether what `head` changed since `base` (all of it when empty) ships, in `cwd`'s repo. */
function shipsSince(base: string, head: string, cwd: string): boolean {
	// The net change, so merge edits count and reverted ones don't. It starts at the merge base, so a head behind `base`
	// changes nothing.
	const paths = base
		? git(cwd, "diff", "--name-only", "--no-renames", `${base}...${head}`)
		: git(cwd, "ls-tree", "-r", "--name-only", head);
	const others = paths.filter((path) => path !== "bun.lock");
	// A range touching only bun.lock ships when it changes what the CLI resolves; with nothing released, it ships.
	return ships(others) || (others.length < paths.length && (base === "" || lockChanged(base, head, cwd)));
}

/**
 * The next version, and whether `head` ships a change since `released` or since the `yanked` release above it, in
 * `cwd`'s repo.
 */
export function next(
	released: string,
	head: string,
	bump: Bump,
	cwd = process.cwd(),
	{
		allowRedSuites = false,
		enforceRedSuites = true,
		alsoCheckRed,
		yanked = "",
	}: { allowRedSuites?: boolean; enforceRedSuites?: boolean; alsoCheckRed?: string; yanked?: string } = {},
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
	// A fix that only reverts a yanked release matches the one restored, but still has to supersede the yanked one.
	const release = shipsSince(released, head, cwd) || (yanked !== "" && shipsSince(yanked, head, cwd));
	if (release && enforceRedSuites && !allowRedSuites) {
		for (const ref of alsoCheckRed ? [head, alsoCheckRed] : [head]) {
			const red = redSuites(ref, cwd);
			if (red.length)
				throw new Error(
					`release blocked by open red suites on ${ref}: ${red.join(", ")}; pass --allow-red-suites for an emergency release`,
				);
		}
	}
	return { version: `${major}.${minor}.${patch}`, release };
}

if (import.meta.main) {
	const usage = (): never => {
		console.error(
			"usage: release-plan.ts next <released-tag-or-empty> <head> [patch|minor|major] [--yanked <tag>] [--also-check-red <ref>|--allow-red-suites|--skip-red-suite-gate]",
		);
		process.exit(2);
	};
	const parse = () => {
		try {
			return parseArgs({
				allowPositionals: true,
				options: {
					yanked: { type: "string", default: "" },
					"also-check-red": { type: "string" },
					"allow-red-suites": { type: "boolean", default: false },
					"skip-red-suite-gate": { type: "boolean", default: false },
				},
			});
		} catch {
			return usage();
		}
	};
	const { positionals, values } = parse();
	const [command, released, head, bump = "patch"] = positionals;
	const allowRedSuites = values["allow-red-suites"];
	const skipRedSuiteGate = values["skip-red-suite-gate"];
	if (
		command !== "next" ||
		released === undefined ||
		!head ||
		positionals.length > 4 ||
		(allowRedSuites && skipRedSuiteGate) ||
		(values["also-check-red"] !== undefined && (!values["also-check-red"] || allowRedSuites || skipRedSuiteGate)) ||
		!BUMPS.includes(bump as Bump)
	)
		usage();
	const plan = next(released!, head!, bump as Bump, process.cwd(), {
		allowRedSuites,
		enforceRedSuites: !skipRedSuiteGate,
		alsoCheckRed: values["also-check-red"],
		yanked: values.yanked,
	});
	console.log(`version=${plan.version}\nrelease=${plan.release}`);
}
