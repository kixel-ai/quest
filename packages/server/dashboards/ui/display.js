const $ = (id) => document.getElementById(id),
	e = (x) =>
		String(x ?? "").replace(
			/[&<>"']/g,
			(k) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[k],
		),
	num = (n) =>
		n == null || !Number.isFinite(Number(n))
			? "—"
			: Number(n).toLocaleString("en-US", { maximumFractionDigits: 1 }),
	money = (n) =>
		n == null || !Number.isFinite(Number(n))
			? "—"
			: "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 }),
	pct = (n) => (n == null || !Number.isFinite(Number(n)) ? "—" : num(n) + "%"),
	ratio = (a, b) => (b == null || !b || a == null ? null : (100 * a) / b),
	sum = (a, fn = (x) => x) => a.reduce((s, x) => s + Number(fn(x) || 0), 0),
	uniq = (a) => [...new Set(a)],
	raw = (r) => r?.split("/").pop() || "unassigned",
	slug = (r) => e(raw(r)),
	github = (r) => "https://github.com/" + r.split("/").map(encodeURIComponent).join("/"),
	link = (href, title) =>
		`<a href="${e(href)}" target="_blank" rel="noopener noreferrer">${title} ${icon("out", 13)}</a>`,
	join = (a, fn) => a.map(fn).join(""),
	fmt = (x) =>
		new Date(x + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }),
	duration = (s) =>
		!Number.isFinite(s)
			? "—"
			: s >= 86400
				? Math.floor(s / 86400) + "d " + Math.floor((s % 86400) / 3600) + "h"
				: s >= 3600
					? Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m"
					: s >= 60
						? Math.floor(s / 60) + "m"
						: Math.max(0, Math.floor(s)) + "s",
	utc = (x) => (x ? Date.parse(x.includes("T") ? x : x.replace(" ", "T") + "Z") : NaN),
	stamp = (t) => new Date(t).toISOString().slice(0, 10),
	day = 86400000;
const icons = {
	home: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
	watch: "M2 12h5l3-9 4 18 3-9h5",
	book: "M12 6q-5-4-10-2v15q5-2 10 2 5-4 10-2V4q-5-2-10 2v15",
	queue: "M7 7v10m0-10a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5m0 15a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5m10-5V9q0-4-4-4h-1m5 17a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5M15 2l-3 3 3 3",
	models: "m12 2 10 5-10 5L2 7z M2 12l10 5 10-5M2 17l10 5 10-5",
	perf: "M5 4h14v16H5z M9 8h6v8H9z M9 1v3m6-3v3M9 20v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
	data: "M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0v12a8 3 0 1 0 16 0V6M4 12a8 3 0 1 0 16 0",
	search: "M17 17l5 5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0",
	chev: "m9 5 7 7-7 7",
	right: "M4 12h15m-6-6 6 6-6 6",
	down: "M5 9l7 7 7-7",
	out: "M6 18 18 6M7 6h11v11",
	pr: "M6 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5v8m0 5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5M18 3v5m0 0a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5q0 6-11 6",
	cost: "M3 7a9 4 0 1 0 18 0A9 4 0 1 0 3 7v10a9 4 0 1 0 18 0V7M3 12a9 4 0 1 0 18 0",
	bug: "M7 12h10m-10-3q0-5 5-5t5 5v7a5 5 0 0 1-10 0zm5 3v9M7 10 3 7m14 3 4-3M3 14h4m10 0h4M7 17l-4 3m14-3 4 3M9 5 7 2m8 3 2-3",
	clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
	bell: "M10 20q2 4 4 0M4 17h16l-2-4V9a6 6 0 0 0-12 0v4zM12 2v1",
	answer: "M21 15a3 3 0 0 1-3 3H9l-5 4v-4a2 2 0 0 1-2-2V6a3 3 0 0 1 3-3h13a3 3 0 0 1 3 3zM8 9h7m-7 4h4",
	warning: "M12 3 2 21h20zM12 9v4m0 4v.1",
	close: "m5 5 14 14M19 5 5 19",
	inbox: "M3 13 6 4h12l3 9v7H3zm0 0h6l1 3h4l1-3h6",
	host: "M3 3h18v7H3zm0 11h18v7H3zM7 6.5h.2M7 17.5h.2",
	branch: "M5 3v18m0-4q14 0 14-10M17 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M3 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
	dot: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 8v4m0 4v.1",
	check: "M4 12l5 5L20 6",
	flag: "M5 22V3q4-2 8 0t8 0v10q-4 2-8 0t-8 0",
};
function icon(k, n = 16) {
	return `<svg aria-hidden="true" width="${n}" height="${n}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[k]}"/></svg>`;
}
const mark = '<img src="/logo.svg" width="22" height="22" alt="">';
function glyph(r) {
	const name = raw(r),
		glyphs = new Map([
			["moq", ["#55d6d0", "M4 17V8l4-3 4 5 4-5 4 3v9M8 17v-5l4 5 4-5v5"]],
			["dotfiles", ["#89b9f9", "m5 7 5 5-5 5m7 0h7"]],
			["rust2", ["#fa9865", "m12 3 8 5v8l-8 5-8-5V8zM9 16V8h4a2 2 0 0 1 0 4H9m3 0 3 4"]],
			["token-max", ["#79b6fa", "M5 7h14l-7 12zM12 7v12M9 4h6"]],
		]);
	if (name === "quest") return mark;
	const [c, p] = glyphs.get(name) || [
		["#73b5f5", "#92d6bc", "#e9aa84", "#b5a6e0"][Array.from(name).reduce((a, c) => a + c.charCodeAt(0), 0) % 4],
		null,
	];
	return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x=".5" y=".5" width="23" height="23" rx="6" fill="${c}20" stroke="${c}40"/>${p ? `<path d="${p}" fill="none" stroke="${c}" stroke-linejoin="round" stroke-linecap="round" stroke-width="1.8"/>` : `<text x="12" y="17" text-anchor="middle" font-size="14" font-weight="650" fill="${c}">${e(name[0].toUpperCase())}</text>`}</svg>`;
}
const repo = (r) => `<span class="repo">${glyph(r)}<span class="slug">${slug(r)}</span></span>`;
function illustration() {
	let seed = 179,
		random = () => (seed = (seed * 16807) % 2147483647) / 2147483647,
		copies = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join("");
	const stars = copies(
		71,
		() =>
			`<circle cx="${random() * 800}" cy="${random() * 73}" r="${random() * 0.92 + 0.25}" fill="#cbe9ec" opacity="${random() * 0.7 + 0.25}"/>`,
	);
	function ridge(points, fill, stroke, trees) {
		let path = "",
			pines = "";
		for (let i = 0; i < points.length - 2; i += 2) {
			const [a, b, c, d] = points.slice(i, i + 4);
			for (let x = a; x < c; x += 3) {
				let y = ((d - b) * (x - a)) / (c - a) + b + random() * 3;
				path += (path ? " L" : "M") + x + " " + y.toFixed(1);
				if (trees && random() < 0.7) {
					let h = (random() * 0.9 + 0.3) * trees;
					pines += `<path d="M${x} ${y - h}l${-h * 0.22} ${h * 0.82}h${h * 0.13}l${-h * 0.18} ${h * 0.32}h${h * 0.54}l${-h * 0.15} ${-h * 0.32}h${h * 0.1}Z" fill="${fill}"/>`;
				}
			}
		}
		return `<path d="${path}V130H0Z" stroke="${stroke}" stroke-width=".8" fill="${fill}"/>${pines}`;
	}
	return `<div class="art" aria-hidden="true"><svg viewBox="0 0 800 120" preserveAspectRatio="xMidYMid meet"><defs><radialGradient id="sky" cx="56%" cy="80%" r="52%" gradientTransform="translate(0,-.62) scale(1,1.8)"><stop stop-color="#e8b668" stop-opacity=".88"/><stop offset=".27" stop-color="#647f94" stop-opacity=".6"/><stop offset=".73" stop-color="#30495b" stop-opacity=".25"/><stop offset="1" stop-color="#21354b" stop-opacity="0"/></radialGradient><linearGradient id="fade"><stop stop-color="var(--bg)"/><stop offset=".23" stop-color="#0c1016" stop-opacity="0"/><stop offset=".8" stop-color="#0c1016" stop-opacity="0"/><stop offset="1" stop-color="var(--bg)"/></linearGradient></defs><rect width="800" height="120" fill="url(#sky)"/>${stars}<circle cx="452" cy="65" r="25" fill="#ffda85"/><path d="M380 55h75m9 6h46m-159 8h141" stroke="#ffe1aa" opacity=".52"/>
 ${ridge([0, 80, 80, 55, 178, 64, 230, 35, 271, 61, 300, 53, 346, 72, 390, 50, 423, 74, 445, 68, 488, 83, 571, 34, 605, 61, 640, 50, 800, 91], "#3b5263", "#82949c", 0)}
 <path d="m230 36 41 26-29-12-2 3-17-8-13 4zm341 0-50 30 28-10 12-10 10 3 13 2zM390 51l-26 19 19-10 6 4 3-7 9 6z" fill="#a1b0ae" opacity=".75"/>
 ${ridge([0, 55, 90, 79, 160, 48, 220, 78, 269, 68, 337, 84, 394, 74, 430, 87, 486, 76, 506, 61, 523, 66, 580, 51, 622, 74, 679, 45, 800, 80], "#293f50", "#51667a", 0)}
 ${ridge([0, 74, 88, 71, 143, 87, 225, 69, 270, 84, 366, 96, 456, 87, 488, 101, 612, 78, 680, 85, 802, 65], "#1b2f3e", "#344e5c", 7)}
 ${ridge([0, 80, 140, 95, 170, 81, 275, 102, 335, 96, 433, 116, 520, 94, 560, 90, 594, 74, 622, 77, 636, 65, 660, 60, 801, 98], "#101d29", "#223645", 12)}
 <path fill="var(--bg)" d="M0 99l177-9 79 14 54-9 42 19 82 4 54-11 16-15 20-3 4-10 12-2 5-8 11 2 9-7 29 3 11-4 39 30 56-10 100 4v35H0Z"/>
 <path d="M574 70V23" stroke="#ffdb8e" stroke-width="1.6"/><path d="M575 24c10-4 15 8 31 4l-9 6 6 7c-12 3-18-7-28-3z" fill="#ffc53d"/>
 <path d="M574 69q-38 10-17 17t-20 17-8 19" fill="none" stroke="#e6ad54" stroke-width="1.4" stroke-dasharray="2 5" stroke-linecap="round"/>
 <g fill="#ffe2a0"><path d="m323 22 1.5 5.5 5.5 1.5-5.5 1.5L323 36l-1.5-5.5L316 29l5.5-1.5z"/><circle cx="574" cy="23" r="2"/></g><rect x="-1" width="802" height="120" fill="url(#fade)"/><path d="M0 0V120M800 0V120" stroke="var(--bg)" stroke-width="3"/></svg></div>`;
}
const button = (act, label, cl = "", desc = "") =>
	`<button type="button" data-do="${e(act)}" class="${cl}" ${desc ? `aria-label="${e(desc)}" data-tip="${e(desc)}"` : ""}>${label}</button>`;
const panel = (title, body, end = "", cls = "") =>
	`<section class="surface ${cls}">${title ? `<div class="toolbar"><h2 class="title">${title}</h2>${end}</div>` : ""}${body}</section>`;
const count = (n) => `<span class="count">${num(n)}</span>`,
	pill = (s, k) => `<span class="${k}"><span class="pill">${s}</span></span>`,
	empty = (s) => `<div class="empty">${s}</div>`,
	note = (s) => `<div class="panelnote">${s}</div>`;
const tabs = (key, values, sel) =>
	`<div class="tabs">${join(values, ([id, name]) => button(key + ":" + id, name, sel == id ? "on" : ""))}</div>`;
const table = (heads, rows, cls = "") =>
	!rows.length
		? empty("No records in this view.")
		: `<div class="scroller"><table class="${cls}"><thead><tr>${join(heads, (h) => `<th>${h}</th>`)}</tr></thead><tbody>${join(rows, (row) => `<tr>${join(row, (cell) => `<td>${cell ?? "—"}</td>`)}</tr>`)}</tbody></table></div>`;
function action(i, c, title, sub, act) {
	const content = `<span class="tile ${c}">${icon(i, 17)}</span><span style="min-width:0"><b>${title}</b><small>${sub}</small></span><span class="end">${icon("chev", 14)}</span>`;
	return act.startsWith("#") ? `<a href="${e(act)}" class="action">${content}</a>` : button(act, content, "action");
}
const meter = (p, c = "green") =>
	`<span class="track ${c}">${p == null ? "" : `<i style="width:${Math.max(0, Math.min(p, 100))}%"></i>`}</span>`;
let gid = 0;
function chart(data, color = "green", big = false, labels = [], format = num) {
	const vals = data.filter(Number.isFinite);
	if (!vals.length) return big ? empty("No observations in this window.") : "";
	const w = big ? 540 : 116,
		h = big ? 160 : 50,
		lo = Math.min(...vals),
		hi = Math.max(...vals),
		step = (w - 10) / Math.max(1, data.length - 1),
		id = "g" + gid++;
	let line = "",
		area = "",
		points = "",
		x0 = 0,
		end = 0,
		chunk = "";
	function close() {
		if (!chunk) return;
		line += chunk;
		area += chunk + "L" + end + " " + h + "H" + x0 + "Z";
		chunk = "";
	}
	data.forEach((v, i) => {
		if (!Number.isFinite(v)) {
			close();
			return;
		}
		const x = 5 + i * step,
			y = hi === lo ? h / 2 : h - 8 - ((v - lo) / (hi - lo)) * (h - 18);
		if (!chunk) x0 = x;
		end = x;
		chunk += (chunk ? "L" : "M") + x + " " + y;
		if (big || i === data.length - 1 || (!Number.isFinite(data[i - 1]) && !Number.isFinite(data[i + 1])))
			points += `<circle cx="${x}" cy="${y}" r="${big ? 3.4 : 2.8}" fill="currentColor" stroke="var(--panel)" stroke-width="1.2"/>`;
		if (big)
			points += `<rect data-tip="${e((labels[i] || "") + " · " + format(v))}" x="${x - step / 2}" width="${step}" height="${h}" fill="transparent"/>`;
	});
	close();
	return `<svg aria-hidden="true" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" width="100%" height="100%" class="${color}"><defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".23"/><stop offset="1" stop-color="currentColor" stop-opacity=".01"/></linearGradient></defs>${big ? [0.15, 0.5, 0.85].map((k) => `<path d="M0 ${k * h}h${w}" stroke="var(--line)" stroke-dasharray="4 3"/>`).join("") : ""}<path d="${area}" fill="url(#${id})"/><path d="${line}" stroke="currentColor" vector-effect="non-scaling-stroke" fill="none" stroke-width="${big ? 2.5 : 1.8}" stroke-linecap="round" stroke-linejoin="round"/>${points}</svg>`;
}

/**
 * An XY chart of `points` ({ label, x, y, faint }), each a dot with its label as a tip. A point missing either value is
 * left out rather than drawn at zero, so a cell without a measurement never reads as a perfect one.
 */
function scatter(points, formatX = num, formatY = num) {
	const shown = points.filter((p) => [p.x, p.y].every((v) => v != null && Number.isFinite(Number(v))));
	if (!shown.length) return empty("No cell has both values yet.");
	const w = 1000,
		h = 240,
		pad = 12,
		xs = shown.map((p) => Number(p.x)),
		ys = shown.map((p) => Number(p.y)),
		[x0, x1] = [Math.min(...xs), Math.max(...xs)],
		[y0, y1] = [Math.min(0, ...ys), Math.max(...ys)],
		at = (v, lo, hi, size) => pad + (hi === lo ? 0.5 : (v - lo) / (hi - lo)) * (size - 2 * pad);
	const dots = join(
		shown,
		(p) =>
			`<circle cx="${at(Number(p.x), x0, x1, w)}" cy="${h - at(Number(p.y), y0, y1, h)}" r="5" fill="currentColor" fill-opacity="${p.faint ? 0.35 : 0.85}" stroke="var(--panel)" stroke-width="1.2" data-tip="${e(p.label + " · " + formatX(p.x) + " · " + formatY(p.y))}"/>`,
	);
	return `<svg role="img" aria-label="${num(shown.length)} cells" viewBox="0 0 ${w} ${h}" width="100%" class="blue">${[0.25, 0.5, 0.75].map((k) => `<path d="M0 ${k * h}h${w}" stroke="var(--line)" stroke-dasharray="4 3"/>`).join("")}${dots}</svg><div class="axis"><span>${formatX(x0)}</span><span>${formatX(x1)}</span></div><small>${formatY(y0)} – ${formatY(y1)}</small>`;
}

export {
	$,
	e,
	num,
	money,
	pct,
	ratio,
	sum,
	uniq,
	raw,
	slug,
	github,
	link,
	join,
	fmt,
	duration,
	utc,
	stamp,
	day,
	icon,
	mark,
	repo,
	illustration,
	button,
	panel,
	count,
	pill,
	empty,
	note,
	tabs,
	table,
	action,
	meter,
	chart,
	scatter,
};

/** Compact cache counter with a binary scale. */
export function bytes(n) {
	if (n == null || !Number.isFinite(Number(n))) return "—";
	const units = ["B", "KiB", "MiB", "GiB", "TiB"];
	let i = 0;
	while (n >= 1024 && i < units.length - 1) {
		n /= 1024;
		i++;
	}
	return num(n) + " " + units[i];
}

/** A count followed by its unit. */
export const plural = (n, unit) => num(n) + " " + unit + (n === 1 ? "" : "s");

/** Humanize durations embedded in timeline descriptions, leaving sub-second detail intact. */
export const formatMsText = (text) =>
	text?.replace(/(?<!\.)\b(\d+(?:\.\d+)?)\s*ms\b/g, (match, ms) =>
		Number(ms) >= 1000 ? duration(Number(ms) / 1000) : match,
	);

/** Compare milestone components in the same numeric order as MILESTONE_ORDER. */
export function sortMilestones(a, b) {
	const key = (name) => name.replace(/\d+/g, (digits) => digits.padStart(20, "0"));
	const x = key(a),
		y = key(b);
	if (x !== y) return x < y ? -1 : 1;
	return a === b ? 0 : a < b ? -1 : 1;
}

/** Canonical route names and labels, with the default tab first. */
export const sections = {
	projects: { quests: "Quests", queue: "PRs & Queue", ci: "CI & Trends" },
	models: {
		summary: "By model",
		reviewers: "Reviewer ROI",
		decisions: "Decisions",
		experiments: "Experiments",
		coverage: "Coverage",
		trend: "Spend trend",
		spend: "Spend",
		quality: "Quality",
	},
	system: {
		fleet: "Fleet",
		ci: "CI",
		caches: "Caches",
		commands: "CPU & waits",
		plans: "Limits & Plans",
		sources: "Sources",
	},
};

/** Parse a bookmark without allowing arbitrary endpoint names or repository parameters. */
export function parseRoute(hash) {
	const [page, ...parts] = hash.replace(/^#/, "").split("/");
	if (page === "projects") {
		const [owner, name, tab = "quests"] = parts;
		if (
			parts.length >= 2 &&
			parts.length <= 3 &&
			/^[a-zA-Z0-9-]{1,39}$/.test(owner) &&
			/^[a-zA-Z0-9_.-]{1,100}$/.test(name) &&
			Object.hasOwn(sections.projects, tab)
		)
			return { page, repo: owner + "/" + name, tab };
		return { page };
	}
	if (page === "models" || page === "system") {
		const tabs = sections[page];
		return {
			page,
			tab: parts.length === 1 && Object.hasOwn(tabs, parts[0]) ? parts[0] : Object.keys(tabs)[0],
		};
	}
	return { page: "attention" };
}

/** Link to a dashboard view. */
export const routeHash = ({ page, repo, tab }) => "#" + [page, repo, tab].filter(Boolean).join("/");
