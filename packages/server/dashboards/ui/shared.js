// Formatting, links, and panels several tabs share.

import {
	chart,
	count,
	duration,
	e,
	github,
	icon,
	link,
	num,
	panel,
	pct,
	pill,
	ratio,
	repo,
	routeHash,
	sum,
	table,
	tabs,
	utc,
} from "./display.js";
import { D, now, price, range } from "./state.js";

export const age = (x) => (x ? duration((now - utc(x)) / 1000) : "—");
export const fresh = (x, minutes) => x != null && now - utc(x) <= minutes * 60000 && utc(x) <= now;

export const totalOrUnknown = (items, fn = (x) => x) => (items.some((x) => fn(x) != null) ? sum(items, fn) : null);
export const time = (x) => String(x ?? "").slice(0, 10);
export const inRepo = (a, r) => a.filter((x) => x.r === r);
export const ntr = (n, k = "") =>
	n ? `<span class="${k}">${num(n)}</span>` : `<span class="muted">${n == null ? "—" : "0"}</span>`;
export const spendKey = () => (price === "c" ? "sub_spent" : "spent");
export const priorSpendKey = () => (price === "c" ? "prior_sub_spent" : "prior_spent");
export const stack = (x) => `<div class="stack">${x}</div>`;
export const notice = (x) => `<div class="notice">${icon("warning", 16)}<span>${x}</span></div>`;
export const navLink = (hash, label, cls = "", active = false) =>
	`<a href="${e(hash)}" class="${cls}${active ? " on" : ""}"${active ? ' aria-current="page"' : ""}>${label}</a>`;
export const projectHash = (r) => routeHash({ page: "projects", repo: r });
const linkable = (r) => r?.includes("/") && !r.includes(" ");
export function projectLink(r) {
	if (!linkable(r)) return repo(r);
	const known = D.repoSummary ?? D.repositories ?? [];
	return known.some((x) => x.r === r) ? navLink(projectHash(r), repo(r)) : link(github(r), repo(r));
}
export const prLink = (r, n, label = `#${n}`) => link(`${github(r)}/pull/${n}`, label);
export function actionsLink(x) {
	const label = e([x.w, x.j].filter(Boolean).join(" / ") || "Actions");
	return linkable(x.r) ? link(`${github(x.r)}/actions?query=${encodeURIComponent(`workflow:"${x.w}"`)}`, label) : label;
}
export const runLink = (x) => link(x.url, e(x.workflow));
export const search = (id, ph, v) =>
	`<label class="input">${icon("search", 14)}<input type="search" id="${id}" aria-label="${ph}" placeholder="${ph}" value="${e(v)}"></label>`;
export const priceSwitch = () =>
	tabs(
		"price",
		[
			["c", "Subscription est."],
			["a", "API list"],
		],
		price,
	);
export const rangeSwitch = () =>
	tabs(
		"range",
		[
			[7, "7D"],
			[14, "14D"],
			[28, "28D"],
		],
		range,
	);
export function trend(cur, prev, bad = false) {
	const delta = prev && cur != null ? Math.round(((cur - prev) / prev) * 100) : null;
	return delta == null
		? '<span class="change muted">—</span>'
		: `<span class="change ${delta === 0 ? "muted" : delta > 0 !== bad ? "green" : "red"}">${delta > 0 ? "↗ +" : delta < 0 ? "↘ −" : ""}${Math.abs(delta)}%</span>`;
}
export function ppDelta(cur, prev, bad = false) {
	if (cur == null || prev == null) return '<span class="change muted">—</span>';
	const d = Math.round((cur - prev) * 10) / 10;
	if (Math.abs(d) < 0.1) return '<span class="change muted">0 pp</span>';
	const cls = d > 0 !== bad ? "green" : "red";
	return `<span class="change ${cls}">${d > 0 ? "↗ +" : "↘ −"}${Math.abs(d).toFixed(1)} pp</span>`;
}
export const failRate = (x) => {
	const rate = ratio(x.f, x.n);
	return rate >= 50 ? pill(pct(rate), "red") : pct(rate);
};
export function sampleAge(x) {
	return fresh(x, 120) ? age(x) : pill(`Stale · ${age(x)}`, "gold");
}

export function windowSlice(rows, n = range) {
	return rows.slice(-n);
}
export function priorSlice(rows, n = range) {
	return rows.length >= n * 2 ? rows.slice(-n * 2, -n) : [];
}
export function grafanaCard({ title, headline, delta, series, labels, color, format, sub = "", href = "" }) {
	const known = series.filter(Number.isFinite);
	const axis =
		labels.length >= 2
			? `<div class="axis"><span>${labels[0]}</span><span>${labels[Math.floor(labels.length / 2)]}</span><span>${labels.at(-1)}</span></div>`
			: "";
	const rangeText = known.length ? `${format(Math.min(...known))} – ${format(Math.max(...known))}` : "No data";
	const head = `<div class="split flow"><div><small>${title}</small><div class="line flow"><span class="focusnum ${color}">${headline}</span>${delta || ""}</div></div><small class="mono">${rangeText}</small></div>`;
	const body = `<div class="pad">${head}<div class="graph">${chart(series, color, true, labels, format)}</div>${axis}${sub ? `<small class="muted">${sub}</small>` : ""}</div>`;
	return href
		? `<section class="surface trend-card"><a class="card-link" href="${e(href)}">${body}</a></section>`
		: `<section class="surface trend-card">${body}</section>`;
}
/** The net-new product build share of the week ending on `row`, in both prices, the selected one first. */
export function netNew(row) {
	const priced = (label, sub) => {
		const value = row?.[`${sub}net_new_pct`] ?? null;
		// Unpriced spend may belong to any bucket, so its share is an estimate, not a bound.
		return { label, value, text: pct(value) + (value != null && !row[`${sub}spend_complete`] ? " *" : "") };
	};
	const both = [priced("Subscription est.", "sub_"), priced("API list", "")];
	return price === "c" ? both : both.reverse();
}
export function releasesPanel(list) {
	return panel(
		`Lagging upstream releases ${count(list.length)}`,
		table(
			["Upstream", "Latest stable", "Consumer", "Input", "Lag"],
			list.map((r) => [
				e(r.upstream_repository),
				link(`${github(r.upstream_repository)}/releases/tag/${encodeURIComponent(r.tag)}`, e(r.tag)),
				e(r.repository),
				e(r.input_name),
				pill(duration(Number(r.lag_seconds)), "gold"),
			]),
		),
	);
}
