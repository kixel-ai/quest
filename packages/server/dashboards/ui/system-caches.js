// System: caches.

import { e, empty, num, panel, pct, pill, ratio, repo, table } from "./display.js";
import { stack } from "./shared.js";
import { D } from "./state.js";

export function cachesTab() {
	return stack(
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
