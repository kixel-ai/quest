// Models: spend.

import {
	chart,
	columns,
	duration,
	e,
	empty,
	fmt,
	money,
	note,
	num,
	panel,
	pct,
	pill,
	ratio,
	sum,
	table,
	uniq,
} from "./display.js";
import {
	grafanaCard,
	inRepo,
	netNew,
	notice,
	ppDelta,
	priceSwitch,
	priorSlice,
	prLink,
	projectLink,
	rangeSwitch,
	spendKey,
	stack,
	time,
	totalOrUnknown,
	trend,
	windowSlice,
} from "./shared.js";
import { D, dates, price, range, today } from "./state.js";

function modelSpend() {
	const names = uniq((D.shifts ?? []).map((x) => x.m)),
		d14 = dates.slice(-14),
		rows = names
			.map((m) => {
				const z = D.shifts.filter((x) => x.m === m);
				return {
					m,
					a: totalOrUnknown(z, (x) => x[price]),
					s: d14.map((x) =>
						totalOrUnknown(
							z.filter((y) => y.x === x),
							(v) => v[price],
						),
					),
				};
			})
			.filter((x) => x.s.some((v) => v > 0))
			.sort((a, b) => b.a - a.a);
	return panel(
		"Spend by model · 14d",
		rows.length
			? table(
					["Model", '<span class="trend-label">14d trend</span>', "7 days", "Prior 7 days", "Change"],
					rows.map((x) => {
						const a = totalOrUnknown(x.s.slice(-7)),
							b = totalOrUnknown(x.s.slice(0, 7));
						return [
							e(x.m || "Unattributed"),
							`<div class="mini">${chart(x.s, "blue")}</div>`,
							money(a),
							money(b),
							trend(a, b, true),
						];
					}),
				)
			: empty("No model spend recorded."),
	);
}

const BUCKETS = [
	["build", "Net-new product build", "green"],
	["overhead", "Review, coordination & ad hoc", "violet"],
	["fix", "Fix rework", "gold"],
	["meta", "Tooling meta-work", "blue"],
];

function efficiencyPanel() {
	const rows = D.efficiency ?? [];
	if (!rows.length) return panel("Product efficiency · 30d", empty("No spend recorded."));
	const last = rows.at(-1),
		[selected, other] = netNew(last),
		[prior] = netNew(rows.at(-8)),
		sub = price === "c" ? "sub_" : "";
	const shown = BUCKETS.filter(([key]) => key !== "meta" || last.has_meta);
	const week = rows.slice(-7),
		total = sum(rows, (x) => x[`${sub}total`]),
		weekTotal = sum(week, (x) => x[`${sub}total`]);
	const labels = rows.map((x) => fmt(x.x));
	const layers = shown.map(([key, name, color]) => ({ name, color, values: rows.map((x) => x[sub + key]) }));
	return panel(
		"Product efficiency · 30d",
		`<div class="pad"><small>Net-new product build % · 7d · ${selected.label}</small>
			<div class="line flow"><span class="focusnum green">${selected.text}</span>${ppDelta(selected.value, prior.value)}<small>${other.label} ${other.text}</small></div>
			<div class="graph">${columns(layers, labels, money)}</div>
			<div class="axis"><span>${labels[0]}</span><span>${labels[Math.floor(labels.length / 2)]}</span><span>${labels.at(-1)}</span></div></div>` +
			table(
				["Bucket", "7 days", "Share", "30 days", "Share"],
				layers.map(({ name, color, values }) => [
					`<span class="${color}" aria-hidden="true">■</span> ${e(name)}`,
					money(sum(values.slice(-7))),
					pct(ratio(sum(values.slice(-7)), weekTotal)),
					money(sum(values)),
					pct(ratio(sum(values), total)),
				]),
			) +
			(last[`${sub}spend_complete`]
				? ""
				: note("* Some spend in the last 7 days has no price, so shares are estimates.")),
	);
}

export function spendTab() {
	const pulse = D.pulse ?? [];
	const cur = windowSlice(pulse),
		prev = priorSlice(pulse),
		labels = cur.map((x) => fmt(x.x)),
		sk = spendKey();
	const spendCur = totalOrUnknown(cur, (x) => x[sk]),
		spendPrev = totalOrUnknown(prev, (x) => x[sk]);
	const mergeCur = sum(cur, (x) => x.merged),
		mergePrev = sum(prev, (x) => x.merged);
	const sessCur = sum(cur, (x) => x.sessions),
		sessPrev = sum(prev, (x) => x.sessions);
	const cpmCur = mergeCur > 0 && spendCur != null ? spendCur / mergeCur : null;
	const cpmPrev = mergePrev > 0 && spendPrev != null ? spendPrev / mergePrev : null;

	const sliceByDate = (arr, n = range) => arr.filter((x) => time(x.x) >= dates.at(-n) && time(x.x) < today);
	const pricedHere = sliceByDate(D.prices ?? [], range);
	const incompleteCount = sum(pricedHere, (x) => x.i);
	const unmappedUsd = sum(pricedHere, (x) => x.un);
	const pricingWarning =
		incompleteCount > 0 || unmappedUsd > 0
			? notice(
					[
						incompleteCount > 0
							? `${num(incompleteCount)} session${incompleteCount === 1 ? "" : "s"} had incomplete pricing (lower bound)`
							: "",
						unmappedUsd > 0 ? `${money(unmappedUsd)} unmapped API value excluded from Est. spend` : "",
					]
						.filter(Boolean)
						.join(" · "),
				)
			: "";
	const repoRows = (D.repositories ?? [])
		.map(({ r }) => {
			const series = inRepo(D.prices ?? [], r);
			const here = sliceByDate(series, range);
			const prior = range <= 14 ? sliceByDate(series, range * 2).filter((x) => !here.includes(x)) : [];
			const merged = sum(sliceByDate(inRepo(D.changes ?? [], r), range), (z) => z.m);
			const spend = totalOrUnknown(here, (z) => z[price]);
			return { r, here, prior, merged, spend };
		})
		.filter((x) => x.here.length)
		.sort((a, b) => (b.spend ?? 0) - (a.spend ?? 0));

	const wasted = D.wastedTrend ?? [];
	const wKey = price === "c" ? "sub_wasted_usd" : "wasted_usd";

	return stack(
		`<div class="split flow"><div class="line flow">${rangeSwitch()}${priceSwitch()}</div><small>${range <= 14 ? `Complete UTC days · vs prior ${range}d` : `Complete UTC days · ${range}d window`}</small></div>` +
			pricingWarning +
			`<div class="trends">
				${grafanaCard({
					title: price === "c" ? `Est. spend · ${range}d` : `API spend · ${range}d`,
					headline: money(spendCur),
					delta: trend(spendCur, spendPrev, true),
					series: cur.map((x) => x[sk]),
					labels,
					color: "gold",
					format: money,
				})}
				${grafanaCard({
					title: `Cost / merge · ${range}d`,
					headline: money(cpmCur),
					delta: trend(cpmCur, cpmPrev, true),
					series: cur.map((x) => (x.merged > 0 && x[sk] != null ? x[sk] / x.merged : null)),
					labels,
					color: "violet",
					format: money,
				})}
				${grafanaCard({
					title: `Sessions · ${range}d`,
					headline: num(sessCur),
					delta: trend(sessCur, sessPrev, false),
					series: cur.map((x) => x.sessions),
					labels,
					color: "blue",
					format: num,
				})}
			</div>` +
			efficiencyPanel() +
			modelSpend() +
			panel(
				`Spend by repository · ${range}d`,
				table(
					["Repository", "Est. spend", "API value", "Merged", "Cost / merge", "Change"],
					repoRows.map((p) => [
						projectLink(p.r),
						p.here.some((x) => x.c != null) ? money(sum(p.here, (x) => x.c)) : "—",
						money(sum(p.here, (x) => x.a)),
						num(p.merged),
						p.merged && p.spend != null ? money(p.spend / p.merged) : "—",
						trend(
							p.spend,
							totalOrUnknown(p.prior, (x) => x[price]),
							true,
						),
					]),
				),
			) +
			(D.runaways?.sessions?.length
				? panel(
						"Runaway sessions · last 1h (≥ shared 7-day p98 and, unless coordinating, role's 28-day)",
						table(
							["Repository", "Host", "Harness / Model", "Role", "Duration", "Threshold", "API spend"],
							D.runaways.sessions.map((x) => [
								projectLink(x.repository),
								e(x.host),
								e(x.model ? `${x.harness} · ${x.model}` : x.harness),
								e(x.role),
								duration(x.durationMs / 1000),
								money(x.thresholdUsd),
								pill(money(x.costUsd), "red"),
							]),
						),
					)
				: "") +
			(D.activePulls?.length
				? panel(
						"Highest-spend open PRs (visibility watchlist)",
						table(
							["Repository", "PR", "Size", "Activity", "API spend"],
							D.activePulls.map((x) => [
								projectLink(x.r),
								prLink(x.r, x.n, `#${x.n} ${e((x.t || "").slice(0, 56))}`),
								e(x.z || "—"),
								x.active ? pill("Active", "gold") : '<span class="muted">Idle</span>',
								money(x.a),
							]),
						) +
							note(
								"Non-coordinator lifetime API spend on open PRs. Spend is monitored via alerts rather than blocked by a cap.",
							),
					)
				: "") +
			(wasted.length
				? panel(
						"Wasted spend on closed-unmerged PRs · weekly",
						table(
							["Week of", "Closed unmerged", "Merged", price === "c" ? "Est. wasted" : "API wasted"],
							wasted.map((x) => [e(x.week), num(x.closed_prs), num(x.merged_prs), money(x[wKey])]),
						),
					)
				: "") +
			(D.costs?.length
				? panel(
						"Most expensive merges · trailing 7d",
						table(
							["Repository", "PR", "Original", "Later fixes", "Total API"],
							D.costs.map((x) => [
								projectLink(x.r),
								prLink(x.r, x.n),
								money(x.a),
								money(x.f),
								money(x.c) + (x.ok ? "" : " *"),
							]),
						),
					)
				: ""),
	);
}
