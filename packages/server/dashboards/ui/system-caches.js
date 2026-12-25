// System: caches.

import { chart, e, empty, fmt, join, num, panel, pct, pill, ratio, repo, sum, table, uniq } from "./display.js";
import { sampleAge, stack, time } from "./shared.js";
import { D } from "./state.js";

export function cachesTab() {
	return stack(
		`<div class="pair">${join(["tasks", "mbx"], (k) => {
			const xs = (D.cacheTrend ?? []).filter((x) => x.k === k),
				h = k === "mbx" ? "h" : "a",
				m = k === "mbx" ? "m" : "b",
				hits = sum(xs, (x) => x[h]),
				n = hits + sum(xs, (x) => x[m]),
				val = ratio(hits, n),
				ds = uniq(xs.map((x) => time(x.x)));
			if (!n)
				return panel(
					k === "mbx" ? "mbx · server lookups" : "Task cache · host reports",
					empty("No lookups reported."),
					xs.length ? sampleAge(xs.at(-1).x) : "",
				);
			return panel(
				k === "mbx" ? "mbx · server lookups" : "Task cache · host reports",
				`<div class="pad"><div class="focusnum">${pct(val)}</div><p class="sub">${num(hits)} hits / ${num(n)} lookups</p><div class="graph">${chart(
					xs.map((x) => ratio(x[h], Number(x[h]) + Number(x[m]))),
					k === "mbx" ? "gold" : "green",
					true,
					xs.map((x) => x.x.slice(0, 16)),
					pct,
				)}</div><div class="axis"><span>${fmt(ds[0])}</span><span>${fmt(ds.at(-1))}</span></div></div>`,
				`<small>Last bucket · ${sampleAge(xs.at(-1)?.x)}</small>`,
			);
		})}</div>` +
			panel(
				"Remote task cache · 7d",
				D.ratios?.length
					? table(
							["Repo", "Task", "Hits", "Lookups", "Hit %"],
							D.ratios.map((x) => [
								repo(x.r),
								e(x.k),
								num(x.h),
								num(x.n),
								Number(x.h) === 0 && x.n > 0 ? pill("0%", "red") : pct(ratio(x.h, x.n)),
							]),
						)
					: empty("No authenticated remote lookup samples."),
			),
	);
}
