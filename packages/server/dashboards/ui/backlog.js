// The repository backlog and trends the overview and project tabs share.

import { e, fmt, github, link, money, note, num, pct, pill, ratio, repo, sum, table } from "./display.js";
import {
	grafanaCard,
	navLink,
	ntr,
	ppDelta,
	priorSlice,
	priorSpendKey,
	projectHash,
	spendKey,
	totalOrUnknown,
	trend,
	windowSlice,
} from "./shared.js";
import { price, range } from "./state.js";

export const actionable = (x) =>
	!x.archived && (x.imports > 0 || x.maintainer_waiting > 0 || x.ready > 0 || x.merging > 0 || x.draft > 0);
export const activeRepo = (x) => !x.archived && (actionable(x) || x.merged > 0 || x.escaped > 0 || x.spent > 0);

export function backlogStrip(repos) {
	const totals = {
		imports: sum(repos, (x) => x.imports),
		decisions: sum(repos, (x) => x.maintainer_waiting),
		ready: sum(repos, (x) => x.ready),
		draft: sum(repos, (x) => x.draft),
		merging: sum(repos, (x) => x.merging),
	};
	const kpi = (label, value, tone, hintText) =>
		`<div class="kpi"><small>${label}</small><b class="${value ? tone : "muted"}">${num(value)}</b>${hintText ? `<code class="hint">${e(hintText)}</code>` : ""}</div>`;
	return `<div class="surface kpis">
		${kpi("Untriaged issues", totals.imports, "gold", "/quest-import")}
		${kpi("Needs decision", totals.decisions, "red", "/quest-yolo")}
		${kpi("Ready PRs", totals.ready, "blue", "/quest-yolo")}
		${kpi("Draft PRs", totals.draft, "violet", "")}
		${kpi("Merging", totals.merging, "green", "")}
	</div>`;
}

export function repoBacklogTable(rows) {
	const hasUnseeded = rows.some((x) => x.seeded == null);
	return (
		table(
			[
				"Repository",
				"Untriaged",
				"Needs decision",
				"Ready PRs",
				"Draft",
				"Merging",
				"Merges · 7d",
				"Escape % · 7d",
				price === "c" ? "Est. spend · 7d" : "API · 7d",
			],
			rows.map((x) => {
				const esc7 = ratio(x.escaped, x.merged);
				const escPrior = ratio(x.prior_escaped, x.prior_merged);
				const regressed =
					x.merged >= 5 && esc7 != null && escPrior != null && esc7 >= escPrior * 1.5 && esc7 - escPrior >= 3;
				return [
					navLink(projectHash(x.r), repo(x.r) + (x.archived ? " <small>Archived</small>" : "")),
					x.imports
						? link(
								`${github(x.r)}/issues?q=is%3Aopen+is%3Aissue+-label%3Aquest`,
								`<span class="gold">${num(x.imports)}</span>`,
							)
						: '<span class="muted">0</span>',
					ntr(x.maintainer_waiting, "red"),
					x.ready
						? link(
								`${github(x.r)}/pulls?q=is%3Apr+is%3Aopen+draft%3Afalse`,
								`<span class="blue">${num(x.ready)}</span>`,
							)
						: '<span class="muted">0</span>',
					x.draft
						? link(`${github(x.r)}/pulls?q=is%3Apr+is%3Aopen+draft%3Atrue`, num(x.draft))
						: '<span class="muted">0</span>',
					ntr(x.merging, "green"),
					num(x.merged),
					esc7 == null
						? '<span class="muted">—</span>'
						: `${regressed ? pill(pct(esc7), "red") : pct(esc7)} ${ppDelta(esc7, escPrior, true)}`,
					`${money(x[spendKey()])} ${trend(x[spendKey()], x[priorSpendKey()], true)}`,
				];
			}),
			"compact",
		) +
		(hasUnseeded ? note("Untriaged counts for unseeded repositories reflect webhook-touched open issues only.") : "")
	);
}

export function overviewTrendGrid(pulse, ciRows, cacheRows) {
	const cur = windowSlice(pulse),
		prev = priorSlice(pulse),
		labels = cur.map((x) => fmt(x.x));
	const sk = spendKey();
	const spendSeries = cur.map((x) => x[sk]);
	const spendCur = totalOrUnknown(cur, (x) => x[sk]);
	const spendPrev = totalOrUnknown(prev, (x) => x[sk]);

	const mergeSeries = cur.map((x) => x.merged);
	const mergeCur = sum(cur, (x) => x.merged);
	const mergePrev = sum(prev, (x) => x.merged);

	const escapeRateSeries = cur.map((x) => (x.merged > 0 ? ratio(x.escaped, x.merged) : null));
	const escCur = ratio(
		sum(cur, (x) => x.escaped),
		mergeCur,
	);
	const escPrev = ratio(
		sum(prev, (x) => x.escaped),
		mergePrev,
	);

	const cpmSeries = cur.map((x) => (x.merged > 0 && x[sk] != null ? x[sk] / x.merged : null));
	const cpmCur = mergeCur > 0 && spendCur != null ? spendCur / mergeCur : null;
	const cpmPrev = mergePrev > 0 && spendPrev != null ? spendPrev / mergePrev : null;

	const ciCur = windowSlice(ciRows),
		ciPrev = priorSlice(ciRows),
		ciLabels = ciCur.map((x) => fmt(x.x));
	const ciSeries = ciCur.map((x) => (x.n > 0 ? ratio(x.f, x.n) : null));
	const ciRateCur = ratio(
		sum(ciCur, (x) => x.f),
		sum(ciCur, (x) => x.n),
	);
	const ciRatePrev = ratio(
		sum(ciPrev, (x) => x.f),
		sum(ciPrev, (x) => x.n),
	);

	const cards = [
		grafanaCard({
			title: price === "c" ? `Est. spend · ${range}d` : `API spend · ${range}d`,
			headline: money(spendCur),
			delta: trend(spendCur, spendPrev, true),
			series: spendSeries,
			labels,
			color: "gold",
			format: money,
			href: "#models/spend",
		}),
		grafanaCard({
			title: `Merges · ${range}d`,
			headline: num(mergeCur),
			delta: trend(mergeCur, mergePrev, false),
			series: mergeSeries,
			labels,
			color: "green",
			format: num,
			href: "#models/quality",
		}),
		grafanaCard({
			title: `Escape rate · ${range}d`,
			headline: pct(escCur),
			delta: ppDelta(escCur, escPrev, true),
			series: escapeRateSeries,
			labels,
			color: "red",
			format: pct,
			sub: `${num(sum(cur, (x) => x.escaped))} escaped / ${num(mergeCur)} merges`,
			href: "#models/quality",
		}),
		grafanaCard({
			title: `Cost / merge · ${range}d`,
			headline: money(cpmCur),
			delta: trend(cpmCur, cpmPrev, true),
			series: cpmSeries,
			labels,
			color: "violet",
			format: money,
			href: "#models/spend",
		}),
		grafanaCard({
			title: `CI failure rate · ${range}d`,
			headline: pct(ciRateCur),
			delta: ppDelta(ciRateCur, ciRatePrev, true),
			series: ciSeries,
			labels: ciLabels,
			color: "red",
			format: pct,
			sub: `${num(sum(ciCur, (x) => x.f))} failed / ${num(sum(ciCur, (x) => x.n))} runs`,
			href: "#system/ci",
		}),
	];

	if (cacheRows) {
		const caCur = windowSlice(cacheRows),
			caPrev = priorSlice(cacheRows),
			caLabels = caCur.map((x) => fmt(x.x));
		const caSeries = caCur.map((x) => {
			const tot = Number(x.h) + Number(x.m);
			return tot > 0 ? ratio(x.h, tot) : null;
		});
		const caHitCur = sum(caCur, (x) => x.h),
			caTotCur = caHitCur + sum(caCur, (x) => x.m);
		const caHitPrev = sum(caPrev, (x) => x.h),
			caTotPrev = caHitPrev + sum(caPrev, (x) => x.m);
		const caRateCur = ratio(caHitCur, caTotCur);
		const caRatePrev = ratio(caHitPrev, caTotPrev);
		cards.push(
			grafanaCard({
				title: `Task cache hit rate · ${range}d`,
				headline: pct(caRateCur),
				delta: ppDelta(caRateCur, caRatePrev, false),
				series: caSeries,
				labels: caLabels,
				color: "blue",
				format: pct,
				sub: `${num(caHitCur)} hits / ${num(caTotCur)} lookups`,
				href: "#system/caches",
			}),
		);
	}
	return `<div class="trends">${cards.join("")}</div>`;
}
