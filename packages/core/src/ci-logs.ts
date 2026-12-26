import { gzipSync } from "node:zlib";
import {
	CI_LOG_INFLATED_LIMIT,
	CI_LOG_UPLOAD_LIMIT,
	type CiLog,
	ciLogRecords,
	ciLogUrl,
} from "@kixel-ai/quest-protocol/ci-logs";
import { redactCiText } from "@kixel-ai/quest-protocol/redact";

/** Build the scheduler's complete, redacted upload before attaching the writer credential. */
export function ciLogUpload(run: CiLog, id: string) {
	const url = ciLogUrl(id, run.visibility);
	const records = Array.from(ciLogRecords(run), (record) => `${JSON.stringify(record)}\n`).join("");
	const body = gzipSync(records);
	if (Buffer.byteLength(records) > CI_LOG_INFLATED_LIMIT || body.length > CI_LOG_UPLOAD_LIMIT)
		throw new Error("CI log exceeds upload limit");
	return { url, body };
}

const escapeHtml = (text: string) =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("@", "&#64;");
const bytes = (text: string) => Buffer.byteLength(text);

// GitHub limits text to 65,535 bytes. Keep summary and text together within the fleet's 60 KiB budget.
const LIMIT = 60 * 1024;

/** GitHub Check Run fields. Redact independently of upload and before taking any suffix. */
export function formatCheckRunOutput(run: CiLog, logUrl: string) {
	const id = logUrl.split("/").at(-1)!;
	if (ciLogUrl(id, run.visibility) !== logUrl) throw new Error("Invalid CI log URL");
	const failed = run.tasks.filter((t) => t.status === "failure");
	const cancelled = run.tasks.filter((t) => t.status === "cancelled");
	const title = `${run.tasks.length} tasks · ${failed.length} failed · ${cancelled.length} cancelled`;
	const summary = `**${title}** · [Full logs](${logUrl})`;
	const shown = [...failed, ...cancelled];
	let text = "";
	let room = LIMIT - bytes(title + summary);
	for (const [i, task] of shown.entries()) {
		const name = [task.name, task.unit, task.platform].filter(Boolean).join(" · ");
		const heading = `<strong>${escapeHtml(redactCiText(name, false))}</strong> · ${task.status} · exit ${task.exitCode ?? "—"}\n\n<pre>`;
		const end = "</pre>\n\n";
		const overhead = bytes(heading + end);
		if (overhead > room) break;
		const share = Math.max(0, Math.floor(room / (shown.length - i)) - overhead);
		const plain = redactCiText(task.output, false);
		// Count escaped code points backwards so neither UTF-8 nor an HTML entity gets split.
		const suffix: string[] = [];
		let left = share;
		for (const char of Array.from(plain.slice(-share || plain.length)).reverse()) {
			const escaped = escapeHtml(char);
			left -= bytes(escaped);
			if (left < 0) break;
			suffix.push(escaped);
		}
		const section = heading + suffix.reverse().join("") + end;
		text += section;
		room -= bytes(section);
	}
	return { details_url: logUrl, output: { title, summary, text } };
}
