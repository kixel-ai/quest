import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ancestry, select, source } from "./batch";
import { type Api, api, git, output, pages, sha, summary } from "./github";

const branch = "quest-sync/main-to-stable";
type Pull = {
	number: number;
	draft: boolean;
	body: string | null;
	head: { sha: string; repo: { full_name: string } };
	auto_merge: unknown;
};
type Pins = Record<string, string>;
type Snapshot = { main: string; stable: string; tip: string | null; pull: Pull | null; release: string | null };
type Cut = { kind: "cut"; pins: Pins; candidate: string | null; text: string };
type Stock = { kind: "stock"; text: string };
type Skip = { kind: "nothing" } | { kind: "close" };
type Prepared = Stock | Cut | Skip;
type Action = Skip | { kind: "publish"; candidate: string; body: string; draft: boolean };
type Options = { cut: string; preview: string; green: boolean };

function remote(name: string) {
	return (
		git("for-each-ref", "--format=%(refname) %(objectname)", `refs/remotes/origin/${name}`)
			.split("\n")
			.find((line) => line.startsWith(`refs/remotes/origin/${name} `))
			?.split(" ")[1] ?? null
	);
}

async function latest(request: Api) {
	const releases = pages<{ draft: boolean; prerelease: boolean }>(request, "releases");
	for await (const item of releases)
		if (!item.draft && !item.prerelease) {
			const release = (await request("releases/latest")) as { tag_name: string; id: number };
			if (!release.tag_name || !Number.isSafeInteger(release.id)) throw new Error("Invalid latest release");
			return `${release.tag_name} (#${release.id})`;
		}
	return "none";
}

/** Read the precise branch, open PR and release a later write will depend on. */
export async function snapshot(request: Api, repo: string, main: string, versions: boolean): Promise<Snapshot | null> {
	const stable = remote("stable");
	if (!stable) return null;
	const tip = remote(branch);
	const head = encodeURIComponent(`${repo.split("/")[0]}:${branch}`);
	const pulls: Pull[] = [];
	for await (const pr of pages<Pull>(request, `pulls?state=open&base=stable&head=${head}`))
		if (pr.head.repo.full_name === repo) pulls.push(pr);
	const item = pulls[0];
	const pull = item
		? {
				number: item.number,
				draft: item.draft,
				body: item.body,
				head: { sha: item.head.sha, repo: { full_name: repo } },
				auto_merge: !!item.auto_merge,
			}
		: null;
	if (
		pulls.length > 1 ||
		(pull && (pull.head.sha !== tip || !Number.isSafeInteger(pull.number) || typeof pull.draft !== "boolean"))
	)
		throw new Error("Promotion PR and branch disagree");
	return { main, stable, tip, pull, release: versions ? await latest(request) : null };
}

/** Compare tree ids directly: even a gitlink hidden by the caller's diff settings counts. */
export function changes(stable: string, main: string) {
	const tree = git("rev-parse", `${stable}^{tree}`);
	if (tree === git("rev-parse", `${main}^{tree}`)) return false;
	const merge = spawnSync("git", ["merge-tree", "--write-tree", stable, main], { encoding: "utf8" });
	if (merge.status === 1) return true;
	if (merge.status !== 0) throw merge.error ?? new Error(merge.stderr);
	return sha(merge.stdout.trim()) !== tree;
}

function pins(value: unknown): Pins {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected resolved gitlinks");
	return Object.fromEntries(
		Object.entries(value)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([path, id]) => {
				if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split("/").some((p) => p === "." || p === ".."))
					throw new Error("Invalid gitlink path");
				return [path, sha(id)];
			}),
	);
}

function validate(candidate: string, s: Snapshot, inputs: Pins) {
	if (git("show", "-s", "--format=%P", sha(candidate)) !== `${s.stable} ${s.main}`)
		throw new Error("Expected stable and verified main as the cut parents");
	for (const [path, id] of Object.entries(inputs)) {
		if (git("ls-tree", candidate, "--", path) !== `160000 commit ${id}\t${path}`)
			throw new Error(`Candidate has the wrong pin at ${path}`);
	}
}

function command(path: string, args: string[]) {
	const root = realpathSync(".") + sep;
	const absolute = resolve(root, path);
	if (!path.startsWith("./") || !absolute.startsWith(root)) throw new Error("Expected a repository executable");
	const executable = realpathSync(absolute);
	if (!executable.startsWith(root)) throw new Error("Expected a repository executable");
	return JSON.parse(execFileSync(executable, args, { encoding: "utf8" }));
}

function preview(path: string, s: Snapshot) {
	const packages = command(path, [s.main, s.stable, s.release!]);
	if (!Array.isArray(packages) || !packages.length) throw new Error("Empty version preview");
	return packages
		.map(({ name, version, breaking }) => {
			if (
				typeof name !== "string" ||
				!name.trim() ||
				typeof version !== "string" ||
				!version.trim() ||
				typeof breaking !== "boolean"
			)
				throw new Error("Invalid version preview");
			return `- ${name} → ${version}${breaking ? " **breaking**" : ""}`;
		})
		.join("\n");
}

function label(s: Snapshot) {
	return `Verified main \`${s.main}\` against stable \`${s.stable}\`${s.release === null ? "" : ` with latest release \`${s.release}\``}`;
}

// Keep migration notes outside the generated block across backports and releases.
const previewBlock = /<!-- quest-preview -->\r?\n([\s\S]*?)\r?\n<!-- \/quest-preview -->/;
function stockBody(s: Snapshot, text: string) {
	const generated = `<!-- quest-preview -->\n${label(s)}${text ? `\n\n${text}` : ""}\n<!-- /quest-preview -->`;
	const body = s.pull?.body ?? "";
	if (previewBlock.test(body)) return body.replace(previewBlock, () => generated);
	return body ? `${generated}\n\n${body}` : generated;
}

function obsolete(s: Snapshot): Skip {
	return s.pull ? { kind: "close" } : { kind: "nothing" };
}

/** Run repository code only on the read-only builder. The writer rechecks Git objects independently. */
export function prepare(s: Snapshot, o: Options): Prepared {
	const { main, stable, pull, tip } = s;
	if (!o.cut) {
		if (!changes(stable, main)) return obsolete(s);
		if (!o.green) return { kind: "nothing" };
		if (
			pull &&
			tip === main &&
			(!o.preview ||
				previewBlock
					.exec(pull.body ?? "")?.[1]
					.replaceAll("\r\n", "\n")
					.startsWith(`${label(s)}\n\n- `))
		)
			return { kind: "nothing" };
		return { kind: "stock", text: o.preview ? preview(o.preview, s) : "" };
	}
	if (!o.green) return { kind: "nothing" };
	const resolved = pins(command(o.cut, ["lookup", main, stable]));
	if (pull && tip) {
		const [base, verified] = git("show", "-s", "--format=%P", tip).split(" ");
		if (!base || !verified) throw new Error("Cannot identify existing cut parents");
		const samePins = Object.entries(resolved).every(
			([path, id]) => git("ls-tree", tip, "--", path) === `160000 commit ${id}\t${path}`,
		);
		if (!pull.draft && (verified !== main || !samePins)) {
			throw new Error(
				`Reviewed cut drift: main ${verified} -> ${main}, stable ${base} -> ${stable}. Retaining ${tip}.`,
			);
		}
		if (verified === main && base === stable && samePins) {
			validate(tip, s, resolved);
			if (!pull.draft || pull.body?.startsWith(`${label(s)}\n`)) return { kind: "nothing" };
		}
	}
	const result = command(o.cut, ["build", main, stable, JSON.stringify(resolved)]);
	if (
		!isDeepStrictEqual(pins(result.inputs), resolved) ||
		!isDeepStrictEqual(pins(command(o.cut, ["lookup", main, stable])), resolved)
	)
		throw new Error("Cut inputs changed during build");
	if (result.noChange === true && result.candidate === undefined)
		return { kind: "cut", pins: resolved, candidate: null, text: "" };
	if (result.noChange !== undefined || typeof (result.body ?? "") !== "string") throw new Error("Invalid cut result");
	const candidate = sha(result.candidate);
	validate(candidate, s, resolved);
	return { kind: "cut", pins: resolved, candidate, text: result.body ?? "" };
}

/** Reconcile the built tree, including no-change and failed-PR-creation retries. */
export function reconcile(s: Snapshot, green: boolean, result: Prepared): Action {
	if (result.kind === "nothing") return result;
	// A rerun can observe a newer tip in both snapshots. Neither rewind it nor close its PR.
	if (result.kind !== "cut" && s.tip && s.tip !== s.main && git("merge-base", s.main, s.tip) === s.main)
		throw new Error("Stock promotion would rewind a newer tip");
	if (result.kind === "close") return result;
	if (!green) throw new Error("Missing green evidence");
	if (result.kind === "stock") {
		return {
			kind: "publish",
			candidate: s.main,
			draft: false,
			body: stockBody(s, result.text),
		};
	}
	if (result.candidate === null) return obsolete(s);
	validate(result.candidate, s, result.pins);
	if (git("rev-parse", `${result.candidate}^{tree}`) === git("rev-parse", `${s.stable}^{tree}`)) return obsolete(s);
	return {
		kind: "publish",
		candidate: result.candidate,
		draft: true,
		body: `${label(s)}\n\nResolved pins: \`${JSON.stringify(result.pins)}\`\n\n${result.text}`,
	};
}

/** Only the protected publisher can move the bot branch or edit its promotion. */
export async function publish(
	request: Api,
	s: Snapshot,
	action: Action,
	push: (id: string, previous: string | null) => void,
) {
	if (action.kind === "nothing") return;
	const { pull, tip } = s;
	if (action.kind === "close") {
		if (!pull) throw new Error("Missing promotion to close");
		await request(`pulls/${pull.number}`, { state: "closed" }, "PATCH");
		return;
	}
	if (pull?.auto_merge) throw new Error("Promotion requires a manual merge");
	const replace = action.draft && pull && !pull.draft;
	if (replace) await request(`pulls/${pull.number}`, { state: "closed" }, "PATCH");
	if (tip !== action.candidate) push(action.candidate, tip);
	if (!pull || replace)
		await request("pulls", {
			head: branch,
			base: "stable",
			draft: action.draft,
			title: "Promote main to stable",
			body: action.body,
		});
	else if (pull.body !== action.body) await request(`pulls/${pull.number}`, { body: action.body }, "PATCH");
}

export function pushPromotion(id: string, previous: string | null) {
	const ref = `refs/heads/${branch}`;
	git(
		"-c",
		"credential.helper=",
		"-c",
		"credential.helper=!gh auth git-credential",
		"push",
		`--force-with-lease=${ref}:${previous ?? ""}`,
		"origin",
		`${id}:${ref}`,
	);
}

if (import.meta.main) {
	const src = source();
	if (src.run.event !== "schedule") throw new Error("Only schedules may promote");
	const { jobs } = await select(api, src, ancestry(), { current: true });
	if (jobs.some((j) => j.verdict === "pending")) throw new Error("Incomplete nightly evidence");
	const green = jobs.every((j) => j.verdict === "green");
	const { CUT: cut = "", PREVIEW: version = "", GITHUB_REPOSITORY: repo = "", RUNNER_TEMP } = process.env;
	if (cut && version) throw new Error("Use either a cut or a stock version preview");
	if (git("rev-parse", "HEAD") !== src.run.head_sha) throw new Error("Unexpected promotion checkout");
	const s = await snapshot(api, repo, src.run.head_sha, green && !!version);
	const directory = `${RUNNER_TEMP}/promotion`;
	const bundle = `${directory}/cut.bundle`;
	const planPath = `${directory}/plan.json`;
	if (process.argv[2] === "prepare") {
		const result = s ? prepare(s, { cut, preview: version, green }) : ({ kind: "nothing" } as const);
		const action = s ? reconcile(s, green, result) : result;
		output("action", action.kind);
		summary(`__promote__ · ${green ? "green" : "red"} · ${action.kind}`);
		if (action.kind !== "nothing" && s) {
			mkdirSync(directory);
			if (result.kind === "cut" && result.candidate) {
				git("update-ref", "refs/heads/quest-cut", result.candidate);
				git("bundle", "create", bundle, "refs/heads/quest-cut", `^${s.main}`, `^${s.stable}`);
			}
			writeFileSync(planPath, JSON.stringify({ s, result, attempt: src.run.run_attempt }));
			output("artifact", `promotion-${src.run.run_attempt}`);
		}
	} else if (process.argv[2] === "refresh") {
		const plan = JSON.parse(readFileSync(planPath, "utf8"));
		if (!s || !isDeepStrictEqual(s, plan.s)) throw new Error("Promotion inputs moved before publishing");
		if (plan.result.kind === "cut") {
			if (!cut || !green) throw new Error("Unexpected cut");
			if (plan.attempt !== src.run.run_attempt)
				throw new Error("Cut inputs may have moved. Rerun prepare and its dependent jobs.");
			plan.result.pins = pins(plan.result.pins);
			if (plan.result.candidate !== null) git("bundle", "unbundle", bundle);
		} else if (plan.result.kind === "stock") {
			if (cut || (version && !plan.result.text)) throw new Error("Unexpected stock promotion");
		} else if (plan.result.kind !== "close" || cut || changes(s.stable, s.main))
			throw new Error("Unexpected promotion close");
		const action = reconcile(s, green, plan.result);
		if (!process.env.PROMOTION_TOKEN) throw new Error("Missing promotion environment token");
		process.env.GH_TOKEN = process.env.PROMOTION_TOKEN;
		await publish(api, s, action, pushPromotion);
	} else throw new Error("Unknown promotion stage");
}
