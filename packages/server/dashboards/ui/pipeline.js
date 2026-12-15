// Match the exact candidate. A previous push, base branch or repository cannot
// tell us where the current head sits. Events are ordered newest first.
const key = (p) => JSON.stringify([p.r, p.base, p.n, p.head_sha ?? p.candidate]);

/** Classify each PR once. A fresh poll, including an empty poll, supersedes earlier events. */
export function classifyPulls(pulls, events, polls, fresh) {
	const latest = new Map();
	for (const x of events) if (!latest.has(key(x))) latest.set(key(x), x);
	return pulls.map((p) => {
		const event = latest.get(key(p));
		const poll = polls.find((x) => x.r === p.r && x.base === p.base && fresh(x.x));
		const newer = event && (!poll || event.x > poll.x) && fresh(event.x);
		const pos = poll?.members.indexOf(p.n) ?? -1;
		const github = p.merge_queue ? "GitHub queue" : p.auto_merge ? "Auto-merge" : null;
		const active = !p.d && !!newer && ["queued", "testing"].includes(event.s);
		let last = null;
		if (!p.d) {
			if (active) last = event;
			else if (!newer && pos >= 0) last = { s: poll.testing[pos] ? "testing" : "queued", x: poll.x };
			else if (github) last = { s: github };
		}
		return {
			...p,
			last,
			inferred: active && !github,
			dropped: !last && (p.dropped_at != null || event?.s === "dropped"),
			drop_reason: p.drop_reason || event?.why,
			s: p.d ? "draft" : last ? "merging" : "pr",
		};
	});
}

/** A repository total requires complete coverage and agreement with the open PRs. */
export function queueCovered(pulls, polls, fresh) {
	return (
		polls.length > 0 &&
		polls.every(
			(x) =>
				fresh(x.x) &&
				x.members.every((n) => pulls.some((y) => y.n === n && y.base === x.base && y.s === "merging")),
		) &&
		pulls.every(
			(y) =>
				!y.inferred &&
				(y.d || (y.merge_queue != null && y.auto_merge != null)) &&
				polls.some((x) => x.base === y.base),
		)
	);
}
