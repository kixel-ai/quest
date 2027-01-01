// How `quest next` prints an action without `--json`.

import type { NextAction } from "./action";

/** An action as one tab-separated line: the action, its PR or quest, its reasons, and the gates left to judge. */
export function nextLine(item: NextAction): string {
	const reasons = item.reasons.map(({ code, detail }) => (detail === null ? code : `${code} (${detail})`)).join(", ");
	const afk = item.action === "ask_human" && item.afk !== null ? `; afk ${item.afk}` : "";
	const judge = item.judge.length ? `judge ${item.judge.map(({ gate }) => gate).join(", ")}` : "-";
	const elsewhere =
		item.action === "dispatch_start" && item.localHostMismatch !== null ? `; not here: ${item.localHostMismatch}` : "";
	const names = item.fleet?.ranked.map(({ host, readOnly }) => (readOnly ? `${host} (read-only)` : host));
	const fleet = names ? [`hosts ${names.join(", ") || "none"}`] : [];
	if (item.fleet?.retryAfterMs !== undefined) fleet.push(`re-rank in ${item.fleet.retryAfterMs}ms`);
	return [item.action, item.pr ?? item.quest ?? "-", `${reasons}${afk}${elsewhere}`, judge, ...fleet]
		.join("\t")
		.replace(/\r\n|\r|\n/g, "\\n");
}
