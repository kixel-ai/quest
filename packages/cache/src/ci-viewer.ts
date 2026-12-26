import type { CiLogHeader, CiLogTask } from "@kixel-ai/quest-protocol/ci-logs";
import { SGR } from "@kixel-ai/quest-protocol/redact";

const escapeHtml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const colors = ["#a8b2c5", "#ff9195", "#81deb6", "#ffcf81", "#92bfff", "#daaeff", "#75e2ef", "#fff"];

/** The last basic foreground an SGR sequence sets, 0 for a reset, or undefined when it leaves the color alone. */
function foreground(params: string) {
	const codes = params.split(";").map(Number);
	let found: number | undefined;
	for (let i = 0; i < codes.length; i++) {
		const code = codes[i]!;
		if (code === 38 || code === 48) {
			// Skip an extended color's operands, which are no codes of their own.
			i += codes[i + 1] === 5 ? 2 : 4;
			if (code === 38) found = 0;
		} else if (code === 0 || code === 39) found = 0;
		else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) found = code;
	}
	return found;
}

const style = `
:root{color-scheme:dark;background:#0c1018;color:#e8edf6;font:15px/1.55 system-ui}
body{max-width:76rem;margin:clamp(1rem,5vw,4rem) auto;padding:0 4vw}
header,summary{display:flex;align-items:center;flex-wrap:wrap;gap:.6rem 1rem}
header{border-bottom:1px solid #344054;padding-bottom:1rem;color:#83dfd0;font-weight:700}
a{color:inherit;margin-left:auto}h1{letter-spacing:-.035em;margin-bottom:0;overflow-wrap:anywhere}
p,small,time{color:#a2aec4}p{margin:0 0 2rem}details{background:#161e2c;border:1px solid #303d52;border-radius:.65rem;margin:.8rem 0}
summary{cursor:pointer;padding:1rem;overflow-wrap:anywhere}summary:before{content:"▸";color:#adc1de}details[open] summary:before{content:"▾"}
b{color:#81deb6}.failure{color:#ff9195}.cancelled,.skipped{color:#ffcf81}small{margin-left:auto}
pre{background:#090d14;border-top:1px solid #303d52;margin:0;padding:1.25rem;border-radius:0 0 .65rem .65rem;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.65 ui-monospace,monospace}
`;

export async function* viewer(header: CiLogHeader, rows: AsyncIterable<CiLogTask | string>, raw: boolean) {
	const repo = escapeHtml(header.repository);
	yield raw
		? `${repo} · ${header.createdAt}\n`
		: `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${repo} · CI logs</title><style>${style}</style><header>QUEST / CI LOGS<a href="?raw=1">Plain text ↗</a></header>
<h1>${repo}</h1><p>${header.visibility} · <time>${header.createdAt}</time></p>`;
	// A foreground can span output records, but never a task boundary.
	let open = false;
	function closeColor() {
		if (!open) return "";
		open = false;
		return "</span>";
	}
	function highlight(text: string) {
		return escapeHtml(text).replace(SGR, (_, params: string) => {
			const code = foreground(params);
			if (code === undefined) return "";
			const color = colors[code >= 90 ? code - 90 : code - 30];
			const close = closeColor();
			open = !!color;
			return close + (color ? `<span style="color:${color}">` : "");
		});
	}
	const close = () => (raw ? "\n" : `${closeColor()}</pre></details>`);
	let started = false;
	for await (const row of rows) {
		if (typeof row === "string") {
			yield raw ? row.replace(SGR, "") : highlight(row);
			continue;
		}
		if (started) yield close();
		started = true;
		const label = [row.name, row.unit, row.platform].filter(Boolean).join(" · ");
		const status = `${row.status} · exit ${row.exitCode ?? "—"}`;
		const interval = `${row.startedAt} → ${row.endedAt}`;
		yield raw
			? `\n=== ${label} · ${status} · ${interval} ===\n`
			: `<details${row.status === "failure" ? " open" : ""}><summary><strong>${escapeHtml(label)}</strong><b class="${row.status}">${status}</b><small>${interval}</small></summary><pre>`;
	}
	yield close() + (raw ? "" : "</html>");
}
