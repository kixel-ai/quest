// Models: quality.

import { fmt, num, panel, pct, ratio, sum, table } from "./display.js";
import {
	grafanaCard,
	ntr,
	ppDelta,
	priorSlice,
	projectLink,
	rangeSwitch,
	stack,
	trend,
	windowSlice,
} from "./shared.js";
import { D, range } from "./state.js";

export function qualityTab() {
	const pulse = D.pulse ?? [];
	const cur = windowSlice(pulse),
		prev = priorSlice(pulse),
		labels = cur.map((x) => fmt(x.x));
	const mCur = sum(cur, (x) => x.merged),
		eCur = sum(cur, (x) => x.escaped);
	const mPrev = sum(prev, (x) => x.merged),
		ePrev = sum(prev, (x) => x.escaped);
	const rCur = ratio(eCur, mCur),
		rPrev = ratio(ePrev, mPrev);

	const byRepo = D.escapesByRepo ?? [];
	const finderCur = windowSlice(D.escapesTrend ?? []);
	const finderTot = {
		people: sum(finderCur, (x) => x.people),
		checks: sum(finderCur, (x) => x.checks),
		reviewers: sum(finderCur, (x) => x.reviewers),
		other: sum(finderCur, (x) => x.other),
	};

	return stack(
		`<div class="split flow">${rangeSwitch()}<small>Discovery date · complete UTC days</small></div>` +
			`<div class="pair">
				${grafanaCard({
					title: `Escape rate · ${range}d`,
					headline: pct(rCur),
					delta: ppDelta(rCur, rPrev, true),
					series: cur.map((x) => (x.merged > 0 ? ratio(x.escaped, x.merged) : null)),
					labels,
					color: "red",
					format: pct,
					sub: `${num(eCur)} escaped / ${num(mCur)} merges`,
				})}
				${grafanaCard({
					title: `Escaped bugs / day · ${range}d`,
					headline: num(eCur),
					delta: trend(eCur, ePrev, true),
					series: cur.map((x) => x.escaped),
					labels,
					color: "gold",
					format: num,
					sub: `People ${num(finderTot.people)} · Checks ${num(finderTot.checks)} · Reviewers ${num(finderTot.reviewers)}`,
				})}
			</div>` +
			panel(
				"Escapes by repository · 7d vs prior 7d",
				table(
					["Repository", "7d escapes", "7d merges", "7d escape %", "vs prior 7d", "People", "Checks", "Reviewers"],
					byRepo.map((x) => {
						const rate7 = ratio(x.e7, x.m7);
						const ratePrior = ratio(x.e_prior, x.m_prior);
						return [
							projectLink(x.r),
							ntr(x.e7, "red"),
							num(x.m7),
							pct(rate7),
							ppDelta(rate7, ratePrior, true),
							num(x.people),
							num(x.checks),
							num(x.reviewers),
						];
					}),
				),
			),
	);
}
