// `quest pr status`, `quest pr view`, and `quest pr list`: a pull request's state, discussion, and files, as stable plain lines.
import type { Check, Comment, PullFiles, PullView, Status } from "@kixel-ai/quest-core/forge";

/** Every line break a reader may honor, so no text can start a line of its own. */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;

const oneLine = (text: string) => text.replace(LINE_BREAK, "\\n");

/**
 * Stable plain lines: a record type, then space-separated fields, with any free text last. A line break inside a value,
 * which GitHub's check names and texts may hold, prints as `\n`, so every record stays one line.
 */
export function statusLines(status: Status): string[] {
	return statusRecords(status).map(oneLine);
}

/** How many recent sessions across the fleet reached both p98 cost baselines, whichever session asks. */
export function runawayStatusLine(count: number): string {
	return `fleet-runaway-sessions ${count}`;
}

/** Tells the invoking session to rotate, printed only when it is itself flagged. */
export function runawayRotationLine(): string {
	return "this-session-runaway rotate";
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
			(t) => `thread ${t.id} ${t.outdated ? "outdated" : "current"} ${t.lastAuthor} ${t.url} ${t.path}:${dash(t.line)}`,
		),
		...status.signals.map((s) => `signal ${s.kind} ${s.url} ${s.author}: ${s.text}`),
		...(status.afkUnsure ? [`afk-unsure ${status.afkUnsure}`] : []),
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
		...(status.idleReason === null ? [] : [`idle ${status.idleReason} ${status.idleSince} ${status.idleAge}`]),
	];
}

/** The most characters of one non-writer's post {@link viewLines} prints; `--json` has the rest. */
export const NON_WRITER_POST_LIMIT = 10_000;

/**
 * A PR's title, body, and discussion as plain text: `field value` lines, then the body, then each comment and review
 * by time and each review thread with its comments, every post after a `--` line and a header line. Post text is
 * indented, so none of its lines can pass for a record.
 */
export function viewLines(view: PullView): string[] {
	const post = (header: string, access: Comment["access"], body: string) => {
		const shown = access === "write" ? body : body.slice(0, NON_WRITER_POST_LIMIT);
		const cut = body.length - shown.length;
		return [
			"--",
			access === "write" ? header : `${header} untrusted-data`,
			...(shown === "" ? [] : shown.split(LINE_BREAK).map((line) => `  ${line}`)),
			...(cut > 0 ? [`truncated ${cut} characters`] : []),
		];
	};
	const comment = (c: Comment) => post(`comment ${c.author} ${c.access} ${c.createdAt} ${c.url}`, c.access, c.body);
	const dated = [
		...view.comments.map((c) => ({ at: c.createdAt, lines: comment(c) })),
		...view.reviews.map((r) => ({
			at: r.submittedAt,
			lines: post(`review ${r.state} ${r.reviewer} ${r.access} ${r.submittedAt} ${r.url}`, r.access, r.body),
		})),
	].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	return [
		`url ${view.url}`,
		`state ${view.state}`,
		`draft ${view.draft}`,
		`author ${view.author} ${view.access}`,
		`title ${oneLine(view.title)}`,
		...post(`body ${view.author} ${view.access}`, view.access, view.body),
		...dated.flatMap((item) => item.lines),
		...view.threads.flatMap((t) => [
			"--",
			`thread ${t.id} ${t.outdated ? "outdated" : "current"} ${t.resolved ? "resolved" : "unresolved"} ${oneLine(t.path)}:${t.line ?? "-"}`,
			...t.comments.flatMap(comment),
		]),
	];
}

/** One `file <url> <path>` line per changed path of each PR, so a `grep` for a path names the PRs changing it. */
export function pullFileLines(pulls: PullFiles[]): string[] {
	return pulls.flatMap((pull) => pull.files.map((path) => `file ${pull.url} ${oneLine(path)}`));
}
