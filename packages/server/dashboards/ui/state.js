// What the current view shows. Importers read these live bindings; only the setters here change them.

import { day, stamp, uniq } from "./display.js";

/** The current view's rows, null until they load, and the dates they are read against. */
export let D, now, today, dates;
/** The controls' settings. */
export let range = 14,
	price = "c",
	scope = "",
	filter = "active",
	showAllHosts = false,
	alertDays = 7;

/** Show `rows` as of now. */
export function setData(rows) {
	D = rows;
	now = Date.now();
	today = stamp(now);
	dates = Array.from({ length: 30 }, (_, i) => stamp(now - (30 - i) * day));
	index();
}
export function clearData() {
	D = null;
}
export function setControl(key, a) {
	if (key === "range") range = +a;
	else if (key === "alertDays") alertDays = +a;
	else if (key === "price") price = a;
	else if (key === "filter") filter = a;
	else if (key === "hosts") showAllHosts = a === "all";
}
export function setScope(value) {
	scope = value;
}
export function resetSearch() {
	scope = "";
	filter = "active";
}

export let hosts = [];
function index() {
	const beats = D.hosts ?? D.beats ?? [];
	hosts = uniq([...(D.expected ?? []), ...beats.map((x) => x.h), ...(D.work ?? []).map((x) => x.h)]).map((h) => ({
		...beats.find((x) => x.h === h),
		h,
	}));
}
