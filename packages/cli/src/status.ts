// `quest status`, `quest pr view`, and `quest pr list`: a pull request's state, discussion, and files, as stable plain lines.
import type { Check, Comment, PullFiles, PullView, Status } from "@kixel-ai/quest-core";

/**
 * Stable plain lines: a record type, then space-separated fields, with any free text last. A line break inside a value,
 * which GitHub's check names and texts may hold, prints as `\n`, so every record stays one line.
 */
export function statusLines(status: Status): string[] {
	return statusRecords(status).map((line) => line.replace(/\r\n|\r|\n/g, "\\n"));
}

/** Print a coordinator rotation warning when health found recent runaway sessions. */
export function runawayStatusLine(count: number): string {
	return `runaway-sessions ${count}`;
}

/** Print a rotation action only when the current agent session is among the flagged rows. */
export function runawayRotationLine(): string {
	return "runaway-sessions rotate";
}

function statusRecords(status: Status): string[] {
	const dash = (value: string | number | null) => (value === null ? "-" : String(value));
	const check = (kind: string, c: Check) =>
		`check ${kind} ${c.required ? "required" : "optional"} ${c.result} ${dash(c.url)} ${c.name}`;
	const { state, passed, failing, pending, expected } = status.checks;
	return [
		`url ${status.url}`,
		status.author === null ? "author -" : `author ${status.author.login} ${status.author.access}`,
		`state ${status.state}`,
		`draft ${status.draft}`,
		`head ${status.head}`,
		`mergeable ${status.mergeable}`,
		`merge-state ${status.mergeState}`,
		`review-decision ${dash(status.reviewDecision)}`,
		status.reviewRecord === null
			? "review-record -"
			: `review-record ${status.reviewRecord.state} ${status.reviewRecord.head} ${status.reviewRecord.localReview ? "local-review" : "no-local-review"}`,
		...(status.decisions === undefined ? [] : [`decisions ${status.decisions}`]),
		...(status.author?.access === "write"
			? []
			: [`security-pass ${status.securityPassExempt ? "exempt" : (status.securityPass ?? "missing")}`]),
		status.autoMerge === null
			? "auto-merge -"
			: `auto-merge ${status.autoMerge.method} ${status.autoMerge.enabledBy} ${status.autoMerge.enabledAt} ${dash(status.autoMerge.head)}`,
		status.mergeQueue === null
			? "merge-queue -"
			: `merge-queue ${status.mergeQueue.state} ${status.mergeQueue.position} ${status.mergeQueue.enqueuedAt}`,
		status.landingStopped === null
			? "landing-stopped -"
			: `landing-stopped ${status.landingStopped.reason} ${status.landingStopped.actor} ${status.landingStopped.at}`,
		`checks ${dash(state)} passed=${passed} failing=${failing.length} pending=${pending.length}${expected.length ? ` expected=${expected.length}` : ""}`,
		...failing.map((c) => check("failing", c)),
		...pending.map((c) => check("pending", c)),
		...expected.map((c) => `check expected ${c.required ? "required" : "optional"} ${dash(c.url)} ${c.name}`),
		...status.reviews.map(
			(r) => `review ${r.current ? "current" : "stale"} ${r.state} ${r.reviewer} ${r.submittedAt} ${r.url}`,
		),
		...status.checkpoints.map((c) => `checkpoint ${c.reviewer} round ${c.round} ${c.url}`),
		...status.reactions.map((r) => `reacted:${r.content} ${r.actor} ${r.createdAt} ${r.url}`),
		...status.threads.map(
			(t) =>
				`thread ${t.id} ${t.outdated ? "outdated" : "current"} ${t.lastAuthor} ${t.url} ${t.path}:${dash(t.line)}`,
		),
		...status.signals.map((s) => `signal ${s.kind} ${s.url} ${s.author}: ${s.text}`),
		...(status.afkUnsure ? [`afk-unsure ${status.afkUnsure}`] : []),
		...(status.spend === undefined
			? []
			: [
					`spend ${status.spend.usd.toFixed(2)}/${status.spend.cap.toFixed(2)} ${status.spend.exceeded ? "exceeded" : "ok"}${status.spend.size ? ` (${status.spend.size})` : ""}`,
				]),
		...(status.holds.length
			? status.holds.map(
					(hold) =>
						`hold ${hold.label} ${dash(hold.token)} ${dash(hold.takenAt)} ${dash(hold.eventUrl)} ${hold.age ?? "unknown age"}`,
				)
			: ["hold -"]),
		...(status.starterHold
			? [
					`starter-hold ${status.starterHold.lastActive} ${status.starterHold.url} last active ${status.starterHold.age}`,
				]
			: []),
	];
}

/**
 * A PR's title, body, and discussion as plain text: `field value` lines, then the body, then each comment and review
 * by time and each review thread with its comments, every post after a `--` line and a header line.
 */
export function viewLines(view: PullView): string[] {
	const post = (header: string, body: string) => ["--", header, ...(body === "" ? [] : [body])];
	const comment = (c: Comment) => post(`comment ${c.author} ${c.createdAt} ${c.url}`, c.body);
	const dated = [
		...view.comments.map((c) => ({ at: c.createdAt, lines: comment(c) })),
		...view.reviews.map((r) => ({
			at: r.submittedAt,
			lines: post(`review ${r.state} ${r.reviewer} ${r.submittedAt} ${r.url}`, r.body),
		})),
	].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	return [
		`url ${view.url}`,
		`state ${view.state}`,
		`draft ${view.draft}`,
		`author ${view.author}`,
		`title ${view.title}`,
		...post("body", view.body),
		...dated.flatMap((item) => item.lines),
		...view.threads.flatMap((t) => [
			"--",
			`thread ${t.id} ${t.outdated ? "outdated" : "current"} ${t.resolved ? "resolved" : "unresolved"} ${t.path}:${t.line ?? "-"}`,
			...t.comments.flatMap(comment),
		]),
	];
}

/** One `file <url> <path>` line per changed path of each PR, so a `grep` for a path names the PRs changing it. */
export function pullFileLines(pulls: PullFiles[]): string[] {
	return pulls.flatMap((pull) => pull.files.map((path) => `file ${pull.url} ${path}`));
}
