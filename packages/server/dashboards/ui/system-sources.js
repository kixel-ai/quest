// System: telemetry sources.

import { e, note, num, panel, pill, table } from "./display.js";
import { age, stack } from "./shared.js";
import { D } from "./state.js";

const STREAM_TONES = {
	stale: "red",
	"never-seen": "gold",
	quiet: "muted",
	"fresh (empty)": "blue",
	disabled: "muted",
};
function streamStatus(x) {
	return pill(e(x.st === "fresh" ? "Fresh" : x.st[0].toUpperCase() + x.st.slice(1)), STREAM_TONES[x.st] || "green");
}

export function sourcesTab() {
	return stack(
		panel(
			"Telemetry stream freshness · 7d",
			table(
				["Stream", "Status", "Records", "Observed", "Arrived"],
				(D.events ?? [])
					.map((x) => [
						e(x.s),
						`<div class="line flow">${streamStatus(x)}${x.why ? `<small>${e(x.why)}</small>` : ""}</div>`,
						num(x.n),
						x.o ? age(x.o) : "—",
						x.t ? age(x.t) : pill("No rows", "gold"),
					])
					.concat(
						(D.counts ?? []).map((x) => [e(x.k), "", `${num(x.n)} *`, "—", x.x ? age(x.x) : pill("No rows", "gold")]),
					),
			) + note("Gaps appear first. Observed is when the source produced the record; Arrived is ingest time."),
		),
	);
}
