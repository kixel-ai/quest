// Walk every short sequence of cuts, yanks, partial failures, and retries against an in-memory GitHub.

import { expect, test } from "bun:test";

import { type Gh, Releases } from "./github-release";
import { REQUIRED_ASSETS, type ReleaseInfo } from "./release-plan";

/** Which release GitHub calls latest once the one it pointed at is no longer stable. */
type Fallback = "newest" | "oldest" | "none";

const number = (tag: string) => Number(tag.slice(tag.lastIndexOf(".") + 1));
const stable = (release: ReleaseInfo) => !release.draft && !release.prerelease;

class GitHub {
	releases: ReleaseInfo[] = [];
	pointer = "";
	/** Fail the next edit that promotes a release. */
	failPromotion = false;

	constructor(private readonly fallback: Fallback) {
		// Someone else's draft, which no release may delete.
		this.add("v9.0.0", true);
		this.publish("v1.0.0");
		this.publish("v1.0.1");
	}

	add(tag_name: string, draft: boolean): void {
		const assets = REQUIRED_ASSETS.map((name) => ({ name, state: "uploaded" }));
		const id = this.releases.length + 1;
		this.releases.push({ id, tag_name, name: tag_name, body: "notes", draft, prerelease: false, assets });
	}

	publish(tag: string): void {
		if (this.releases.some((release) => release.tag_name === tag)) throw new Error(`${tag} exists`);
		this.add(tag, false);
		this.pointer = tag;
	}

	latest(): string {
		const tags = this.releases.filter(stable).map((release) => release.tag_name);
		if (tags.includes(this.pointer)) return this.pointer;
		tags.sort((a, b) => number(a) - number(b));
		return (this.fallback === "none" ? "" : this.fallback === "newest" ? tags.at(-1) : tags[0]) ?? "";
	}

	gh: Gh = (args, input = "") => {
		if (args[0] === "release" && args[1] === "edit") {
			const release = this.releases.find((candidate) => candidate.tag_name === args[2])!;
			if (args[3] === "--latest") {
				if (this.failPromotion) throw new Error("HTTP 502");
				if (!stable(release)) throw new Error(`${args[2]} cannot be latest`);
				this.pointer = release.tag_name;
			} else {
				expect(args.slice(3)).toEqual(["--prerelease", "--title", `[yanked] ${args[2]}`, "--notes-file", "-"]);
				Object.assign(release, { prerelease: true, name: args[5], body: input });
			}
			return "";
		}
		const path = args.find((arg) => arg.startsWith("repos/example/project/releases"))!;
		if (path.endsWith("/latest")) {
			if (!this.latest()) throw new Error("gh: Not Found (HTTP 404)");
			return `${this.latest()}\n`;
		}
		if (args.includes("DELETE")) {
			this.releases = this.releases.filter((release) => !path.endsWith(`/releases/${release.id}`));
			return "";
		}
		return JSON.stringify([this.releases, []]);
	};
}

const OPS = [
	"scheduled",
	"manual",
	"yank",
	"yank-fails",
	"retry",
	"scheduled-races-yank",
	"manual-races-yank",
] as const;

test.each(["newest", "oldest", "none"] as const)(
	"cuts, yanks, and retries converge when GitHub's latest falls back to %s",
	(fallback) => {
		const seen = { paused: 0, skipped: 0, refused: 0, recovered: 0, resumed: 0 };
		const walk = (sequence: (typeof OPS)[number][]) => {
			const github = new GitHub(fallback);
			const releases = (scheduled: boolean) => new Releases("example/project", scheduled, github.gh);
			// The reference: every published number, and whether it was yanked.
			const reference = new Map([
				[0, false],
				[1, false],
			]);
			let failed = "";
			const good = () => Math.max(...[...reference].filter(([, yanked]) => !yanked).map(([patch]) => patch));
			/** Yank latest, which must refuse without an edit when nothing earlier is good. */
			const yank = () => {
				const tag = github.latest();
				if (!tag) return;
				const target = [...reference].some(([patch, yanked]) => !yanked && patch < number(tag));
				const before = JSON.stringify(github.releases);
				if (!target) {
					expect(() => releases(false).rollback(tag)).toThrow("no eligible");
					expect(JSON.stringify(github.releases)).toBe(before);
					return;
				}
				reference.set(number(tag), true);
				if (github.failPromotion) {
					expect(() => releases(false).rollback(tag)).toThrow("HTTP 502");
					failed = tag;
				} else releases(false).rollback(tag);
			};
			const cut = (scheduled: boolean, race: boolean) => {
				const greatest = Math.max(...reference.keys());
				const released = releases(scheduled).status();
				expect(released === "paused").toBe(scheduled && reference.get(greatest)!);
				if (released === "paused") return void seen.paused++;
				const tag = `v1.0.${greatest + 1}`;
				github.add(tag, true);
				if (race) yank();
				if (github.latest() !== released) {
					if (scheduled) expect(releases(true).stage(released, tag)).toBe("skip");
					else expect(() => releases(false).stage(released, tag)).toThrow("latest moved");
					// Nothing was staged, so this cut's draft waits for the run that replaces it.
					github.releases = github.releases.filter((release) => release.tag_name !== tag);
					return void seen[scheduled ? "skipped" : "refused"]++;
				}
				expect(releases(scheduled).stage(released, tag)).toBe("ready");
				if (reference.get(greatest)) seen.resumed++;
				// Throws if the leftover draft survived.
				github.publish(tag);
				reference.set(greatest + 1, false);
				failed = "";
			};
			for (const op of sequence) {
				github.failPromotion = op === "yank-fails";
				if (op === "scheduled" || op === "manual") cut(op === "scheduled", false);
				else if (op === "scheduled-races-yank" || op === "manual-races-yank") cut(op.startsWith("scheduled"), true);
				else if (op === "retry") {
					// Every yank is safe to run again, whatever shipped since.
					for (const [patch, yanked] of reference) if (yanked) releases(false).rollback(`v1.0.${patch}`);
					if (failed) seen.recovered++;
					failed = "";
				} else yank();
				if (!failed) expect([sequence, number(github.latest())]).toEqual([sequence, good()]);
				expect(github.releases.some((release) => release.tag_name === "v9.0.0")).toBe(true);
			}
		};
		const depth = 4;
		for (let index = 0; index < OPS.length ** depth; index++)
			walk(Array.from({ length: depth }, (_, place) => OPS[Math.floor(index / OPS.length ** place) % OPS.length]!));
		for (const [state, count] of Object.entries(seen)) expect([state, count > 0]).toEqual([state, true]);
	},
);

test("only a 404 means nothing is latest", () => {
	const failing = (message: string) =>
		new Releases("example/project", false, () => {
			throw new Error(message);
		});
	expect(failing("gh: Not Found (HTTP 404)").status()).toBe("");
	expect(() => failing("gh: Bad gateway (HTTP 502)").status()).toThrow("502");
});
