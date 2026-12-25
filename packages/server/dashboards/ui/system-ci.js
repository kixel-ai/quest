// System: CI and merge queues.

import { count, duration, e, fmt, icon, link, note, num, panel, pct, pill, ratio, sum, table } from "./display.js";
import {
	actionsLink,
	age,
	failRate,
	grafanaCard,
	ntr,
	ppDelta,
	priorSlice,
	prLink,
	projectLink,
	rangeSwitch,
	releasesPanel,
	runLink,
	stack,
	windowSlice,
} from "./shared.js";
import { D, range } from "./state.js";

function redStreaksPanel() {
	if (D.redStreaks === null) return panel("Red workflows", note("Workflow red-streak check unavailable."));
	if (!D.redStreaks?.length) return "";
	return panel(
		`Red default-branch & scheduled workflows ${count(D.redStreaks.length)}`,
		table(
			["Repository", "Workflow · latest failure", "Trigger", "Failed runs", "Red for", "Repository's open red quests"],
			D.redStreaks.map((x) => [
				projectLink(x.repository),
				runLink(x),
				e(x.event),
				ntr(x.failures, "red"),
				age(x.redSince),
				x.redQuests.map((q) => (q.url ? link(q.url, e(q.title)) : e(q.title))).join(", ") || "—",
			]),
		),
	);
}

function benchmarkTone(x) {
	const text = `${x.m || ""} ${x.u || ""}`.toLowerCase();
	const higherBetter =
		/\b(fps|frames|mib\/s|mb\/s|gb\/s|kb\/s|ops\/s|tok\/s|mib_per_s|mb_per_s|gb_per_s|ops_per_s|throughput|bandwidth|delivered|hit_rate|rate)\b/.test(
			text,
		);
	if (higherBetter) return { tone: x.b < 0 ? "red" : "green", regressed: x.b < 0 };
	const lowerBetter =
		/(?<!\/)\b(ms|ns|us|µs|s|sec|seconds|bytes|kb|mb|mib|gib|instructions|cycles|allocs|latency|duration|time|mem|rss|peak)\b/.test(
			text,
		);
	if (lowerBetter) return { tone: x.b > 0 ? "red" : "green", regressed: x.b > 0 };
	return { tone: "muted", regressed: false };
}

export function ciTab() {
	const ciRows = D.ciTrend ?? [];
	const cur = windowSlice(ciRows),
		prev = priorSlice(ciRows);
	const rateCur = ratio(
		sum(cur, (x) => x.f),
		sum(cur, (x) => x.n),
	);
	const ratePrev = ratio(
		sum(prev, (x) => x.f),
		sum(prev, (x) => x.n),
	);
	const qTrend = D.queueTrend ?? [];

	return stack(
		`<div class="split flow">${rangeSwitch()}<small>Complete UTC days</small></div>` +
			`<div class="pair">
				${grafanaCard({
					title: `CI failure rate · ${range}d`,
					headline: pct(rateCur),
					delta: ppDelta(rateCur, ratePrev, true),
					series: cur.map((x) => (x.n > 0 ? ratio(x.f, x.n) : null)),
					labels: cur.map((x) => fmt(x.x)),
					color: "red",
					format: pct,
					sub: `${num(sum(cur, (x) => x.f))} failed / ${num(sum(cur, (x) => x.n))} runs`,
				})}
				${grafanaCard({
					title: "Merge queue p95 wait · 14d",
					headline: duration(qTrend.map((x) => (x.w == null ? null : x.w / 1000)).findLast(Number.isFinite)),
					series: qTrend.map((x) => (x.w == null ? null : x.w / 1000)),
					labels: qTrend.map((x) => fmt(x.x)),
					color: "gold",
					format: duration,
					sub: "Peak p95 queue wait across branches",
				})}
			</div>` +
			(D.queueBacklogs?.length
				? panel(
						`Queue stalls, backlogs & dropped PRs ${count(D.queueBacklogs.length)}`,
						table(
							["Repository", "Branch", "Item", "Reason / depth", "When"],
							D.queueBacklogs.map((x) => [
								projectLink(x.r),
								e(x.base || "—"),
								x.n ? prLink(x.r, x.n) : x.stale ? pill("Stale queue", "red") : pill("Deep backlog", "gold"),
								x.n ? e(x.reason || "Dropped") : x.stale ? "No fresh snapshot" : `${num(x.depth)} queued`,
								x.x ? `${age(x.x)} ago` : "—",
							]),
						),
					)
				: "") +
			redStreaksPanel() +
			panel(
				"Failing & perf-regressed CI jobs · 7d",
				D.ci?.length
					? table(
							["Repository", "Workflow / job", "Runs", "Failures", "Fail %", "Regressed", "p95 wall", "CPU h"],
							D.ci.map((x) => [
								projectLink(x.r),
								actionsLink(x),
								num(x.n),
								ntr(x.f, "red"),
								failRate(x),
								ntr(x.b, "gold"),
								duration(x.t == null ? null : x.t / 1000),
								num(x.h),
							]),
						)
					: `<div class="line green pad divider">${icon("check")} No CI failures (≥50%) or perf regressions in the last 7 days.</div>`,
			) +
			(D.benchmark?.length
				? panel(
						"Benchmark changes · 7d",
						table(
							["Repo", "Benchmark", "Metric", "Value", "Change"],
							[...D.benchmark]
								.sort(
									(a, b) =>
										Number(benchmarkTone(b).regressed) - Number(benchmarkTone(a).regressed) ||
										Math.abs(b.b) - Math.abs(a.b),
								)
								.map((x) => {
									const { tone } = benchmarkTone(x);
									return [
										projectLink(x.r),
										`<span class="smooth block" data-tip="${e(x.t)}">${e(x.t)}</span>`,
										e(x.m),
										`${num(x.v)} ${e(x.u)}`,
										pill((x.b > 0 ? "+" : "") + pct(x.b), tone),
									];
								}),
						),
					)
				: "") +
			(D.releases?.length ? releasesPanel(D.releases) : ""),
	);
}
