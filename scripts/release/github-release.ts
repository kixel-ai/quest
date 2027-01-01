// Read and change this repository's GitHub releases through `gh`, as release-plan.ts decides.
//
//   github-release.ts status
//       Print the latest release's tag, empty when there is none, or `paused` when a rollback holds a scheduled cut.
//   github-release.ts yanked
//       Print the greatest yanked release above latest, which the next cut supersedes, or an empty line.
//   github-release.ts stage <released> <tag>
//       Just before publishing <tag>, planned on top of <released>: print `ready` once no draft of <tag> is left, or
//       `skip` when a scheduled cut must not publish. A manual one fails instead, since someone asked for it.
//   github-release.ts rollback <bad-tag> [target-tag]
//       Yank <bad-tag> and, when latest pointed at it or a target is given, make an earlier release latest. Running it
//       again finishes a rollback that failed partway.
//
// GH_REPO names the repository, and EVENT the event that started a release (`schedule` or `workflow_dispatch`).
import { spawnSync } from "node:child_process";

import { type ReleaseInfo, rollback, yankedAbove } from "./release-plan";

/** Run `gh` and return its stdout, throwing its stderr when it fails. */
export type Gh = (args: string[], input?: string) => string;

const gh: Gh = (args, input = "") => {
	const ran = spawnSync("gh", args, { encoding: "utf8", input, maxBuffer: 256 * 1024 * 1024 });
	if (ran.error) throw ran.error;
	if (ran.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${ran.stderr}`);
	return ran.stdout;
};

/** One repository's releases. `scheduled` cuts pause after a rollback; manual ones ship its fix. */
export class Releases {
	constructor(
		private readonly repository: string,
		private readonly scheduled: boolean,
		private readonly gh: Gh,
	) {}

	private latest(): string {
		try {
			return this.gh(["api", `repos/${this.repository}/releases/latest`, "--jq", ".tag_name"]).trim();
		} catch (error) {
			if ((error as Error).message.includes("HTTP 404")) return "";
			throw error;
		}
	}

	private list(): ReleaseInfo[] {
		const listed = this.gh(["api", "--paginate", "--slurp", `repos/${this.repository}/releases?per_page=100`]);
		// --slurp returns one array per page, including empty pages.
		const pages = JSON.parse(listed) as ReleaseInfo[][];
		if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw new Error("invalid release pages");
		return pages.flat();
	}

	status(): string {
		const latest = this.latest();
		return this.scheduled && yankedAbove(latest, this.list()) ? "paused" : latest;
	}

	yanked(): string {
		return yankedAbove(this.latest(), this.list());
	}

	stage(released: string, tag: string): "ready" | "skip" {
		const latest = this.status();
		if (latest !== released) {
			if (this.scheduled) return "skip";
			throw new Error(
				`latest moved from ${released || "none"} to ${latest || "none"} since ${tag} was planned; dispatch Release again`,
			);
		}
		for (const release of this.list()) {
			if (release.draft && release.tag_name === tag)
				this.gh(["api", "-X", "DELETE", `repos/${this.repository}/releases/${release.id}`]);
		}
		return "ready";
	}

	rollback(badTag: string, requested = ""): void {
		const { target, notes } = rollback(this.latest(), badTag, requested, this.list());
		// Yank first: if the next edit fails, scheduled cuts are already paused, and a rerun promotes the target.
		const title = `[yanked] ${badTag}`;
		this.gh(["release", "edit", badTag, "--prerelease", "--title", title, "--notes-file", "-"], notes);
		if (target) this.gh(["release", "edit", target, "--latest"]);
	}
}

if (import.meta.main) {
	const [command, ...args] = process.argv.slice(2);
	const { GH_REPO, EVENT } = process.env;
	if (!GH_REPO) throw new Error("GH_REPO is not set");
	if (command !== "rollback" && EVENT !== "schedule" && EVENT !== "workflow_dispatch")
		throw new Error(`EVENT must be schedule or workflow_dispatch, not ${EVENT}`);
	const releases = new Releases(GH_REPO, EVENT === "schedule", gh);
	if (command === "status" && args.length === 0) console.log(releases.status());
	else if (command === "yanked" && args.length === 0) console.log(releases.yanked());
	else if (command === "stage" && args.length === 2 && args[1]) console.log(releases.stage(args[0]!, args[1]));
	else if (command === "rollback" && args[0] && args.length <= 2) releases.rollback(args[0], args[1]);
	else {
		console.error(
			"usage: github-release.ts status | yanked | stage <released> <tag> | rollback <bad-tag> [target-tag]",
		);
		process.exit(2);
	}
}
