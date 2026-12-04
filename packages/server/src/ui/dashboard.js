// All telemetry stays text, including labels and partial data from GitHub.
function element(tag, text) {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	return node;
}
const label = (key) => key.replaceAll("_", " ");
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const cpuHours = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4 });
const currency = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 3 });

function display(key, value, row = {}) {
	if (value == null || value === "") return "N/A";
	if (key.endsWith("_usd")) {
		const complete = row[key + "_complete"] ?? !(row.incomplete_sessions > 0 || row.incomplete_costs > 0);
		return (complete ? "" : "at least ") + currency.format(Number(value));
	}
	if (key.endsWith("_pct")) return number.format(Number(value)) + "%";
	if (key === "cpu_hours" || key.endsWith("_cpu_hours")) return cpuHours.format(Number(value));
	return typeof value === "number" ? number.format(value) : String(value);
}

function cell(key, value, row) {
	const td = element("td", display(key, value, row));
	if (key === "host" && value && location.pathname === "/ops") {
		const url = new URL(location.href);
		url.searchParams.set("host", value);
		const link = element("a", value);
		link.href = url.href;
		td.replaceChildren(link);
	}
	if (key.endsWith("_url") && typeof value === "string" && /^https:\/\/github\.com\//.test(value)) {
		const link = element("a", key === "quest_url" ? "Quest file" : value.split("/").slice(-3).join("/"));
		link.href = value;
		td.replaceChildren(link);
	}
	if (key === "progress_pct" && value != null) {
		const bar = element("progress");
		bar.max = 100;
		bar.value = Math.min(100, Math.max(0, Number(value)));
		bar.setAttribute("aria-label", "Seven-day milestone progress");
		td.append(" ", bar);
	}
	return td;
}

function table(rows) {
	const wrap = element("div");
	wrap.className = "scroll";
	const table = element("table");
	const keys = Object.keys(rows[0]).filter((key) => !key.endsWith("_usd_complete"));
	const head = table.createTHead().insertRow();
	for (const key of keys) head.append(element("th", label(key)));
	const body = table.createTBody();
	for (const row of rows) {
		const tr = body.insertRow();
		for (const key of keys) tr.append(cell(key, row[key], row));
	}
	wrap.append(table);
	return wrap;
}

// A plot owns its canvas and listeners until the next selection replaces it.
function plot(parent, spec, rows) {
	const canvas = element("div");
	canvas.className = "plot";
	parent.append(canvas);
	let chart;
	const media = matchMedia("(prefers-color-scheme: dark)");
	function draw() {
		chart?.destroy();
		const points = rows
			.map((row) => ({
				t: Date.parse(row[spec.x].replace(" ", "T") + (row[spec.x].length > 10 ? "Z" : "")) / 1000,
				row,
			}))
			.sort((a, b) => a.t - b.t);
		const ink = getComputedStyle(canvas).color;
		const palette = media.matches ? ["#91d9ad", "#8bbcf3"] : ["#217754", "#385fab"];
		// uPlot fills from the upper series towards the lower one. Draw the median over both edges.
		const edges = spec.band ?? [];
		const keys = [...edges, ...spec.y];
		chart = new uPlot(
			{
				width: canvas.clientWidth,
				height: 200,
				tzDate: (timestamp) => uPlot.tzDate(new Date(timestamp * 1000), "Etc/UTC"),
				axes: [{ stroke: ink }, { stroke: ink }],
				bands: spec.band ? [{ series: [1, 2], fill: palette[0] + "38" }] : [],
				series: [
					{},
					...keys.map((key, i) => ({
						label: label(key),
						stroke: i < edges.length ? palette[0] + "88" : palette[i - edges.length],
						width: i < edges.length ? 1 : 2,
						points: { show: points.length === 1 },
					})),
				],
			},
			[
				points.map((p) => p.t),
				...keys.map((key) => points.map(({ row }) => (row[key] == null ? null : Number(row[key])))),
			],
			canvas,
		);
	}
	draw();
	media.addEventListener("change", draw);
	const resize = new ResizeObserver(() => chart.setSize({ width: canvas.clientWidth, height: 200 }));
	resize.observe(canvas);
	return () => {
		resize.disconnect();
		media.removeEventListener("change", draw);
		chart.destroy();
		canvas.remove();
	};
}

// Panels read aggregates refreshed every minute, so each says when its data was observed.
const clock = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
function freshness(observed, failing) {
	const note = element("p");
	note.className = "observed";
	if (observed === null) note.textContent = "Not refreshed yet.";
	else {
		const time = element("time", clock.format(new Date(observed)));
		time.dateTime = observed;
		note.append("Observed ", time, ".");
	}
	if (failing) {
		note.append(" The latest refresh failed.");
		note.classList.add("failing");
	}
	return note;
}

async function read(url, signal) {
	const response = await fetch(url, { redirect: "manual", signal });
	if (response.type === "opaqueredirect" || response.status === 401)
		throw new Error("Access expired. Reload to sign in.");
	if (response.status === 409) throw new Error("The data refreshed during paging. Load the chart again.");
	if (!response.ok) throw new Error("Panel unavailable (HTTP " + response.status + ").");
	return response.json();
}

function records({ columns, rows }) {
	return rows.map((row) => Object.fromEntries(columns.map((column, i) => [column, row[i]])));
}

function chartPage(url, params, cursor, signal) {
	const endpoint = new URL(url);
	for (const [key, value] of Object.entries(params)) endpoint.searchParams.set(key, value);
	if (cursor) endpoint.searchParams.set("cursor", cursor);
	return read(endpoint, signal);
}

function groupedChart(parent, spec, url, tableObserved, initial) {
	const form = element("form");
	const search = element("input");
	search.type = "search";
	const searchLabel = element("label", "Find chart series");
	searchLabel.append(search);
	const submit = element("button", "Search");
	form.append(searchLabel, submit);
	const select = element("select");
	const field = element("label", "Chart series");
	field.append(select);
	const next = element("button", "More series");
	const previous = element("button", "Previous series");
	const status = element("p");
	const view = element("div");
	parent.append(form, field, previous, next, status, view);
	let request;
	let dispose;
	let pages = [null];
	let current = 0;
	let more = null;
	let term = "";
	function run(action) {
		request?.abort();
		request = new AbortController();
		const signal = request.signal;
		dispose?.();
		dispose = undefined;
		view.replaceChildren();
		status.textContent = "Loading chart…";
		action(signal).catch((error) => {
			if (signal.aborted) return;
			const retry = element("button", "Load chart again");
			retry.onclick = () => run(action);
			status.replaceChildren(error.message, " ", retry);
		});
	}
	async function points(signal) {
		const params = { read: "points", series: select.value };
		const rows = [];
		let page;
		do {
			page = await chartPage(url, params, page?.next, signal);
			signal.throwIfAborted();
			rows.push(...records(page));
		} while (page.next);
		status.textContent = rows.length ? "" : "No matching chart points.";
		if (page.observed !== tableObserved || page.failing) view.append(freshness(page.observed, page.failing));
		if (rows.length) dispose = plot(view, spec, rows);
	}
	async function catalog(signal, index) {
		const pending = initial;
		initial = null;
		let page;
		if (pending) {
			const [result] = await pending;
			if (result.status === "rejected") throw result.reason;
			page = result.value;
		} else page = await chartPage(url, { read: "catalog", search: term }, pages[index], signal);
		signal.throwIfAborted();
		current = index;
		more = page.next;
		select.replaceChildren(
			...page.rows.map(
				(tuple) => new Option(tuple.map((value) => value ?? "Unknown").join(" / "), JSON.stringify(tuple)),
			),
		);
		previous.hidden = index === 0;
		next.hidden = !more;
		if (page.rows.length) await points(signal);
		else status.textContent = "No matching chart series.";
	}
	const turn = (index) => run((signal) => catalog(signal, index));
	form.onsubmit = (event) => {
		event.preventDefault();
		term = search.value;
		pages = [null];
		// The previous search's cursor would page the new one; navigation returns with its first page.
		previous.hidden = next.hidden = true;
		turn(0);
	};
	select.onchange = () => run(points);
	previous.onclick = () => turn(current - 1);
	next.onclick = () => {
		pages[current + 1] = more;
		turn(current + 1);
	};
	previous.hidden = next.hidden = true;
	turn(0);
}

async function load(section) {
	const result = section.querySelector(".result");
	const id = section.dataset.panel;
	const url = new URL("/api/ui/" + id, location.origin);
	const filters = new URLSearchParams(location.search);
	for (const key of ["repo", "days", "state", "dimension", "milestone", "pr", "host", "lookups"]) {
		const value = filters.get(key);
		if (value !== null) url.searchParams.set(key, value);
	}
	result.textContent = "Loading…";
	try {
		// Series discovery uses only the window's filters, so it can start alongside the bounded table.
		const catalog = section.hasAttribute("data-catalog")
			? Promise.allSettled([chartPage(url, { read: "catalog" }, null)])
			: null;
		const panel = await read(url);
		const { rows, truncated, sql, chart, observed, failing } = panel;
		result.replaceChildren(freshness(observed, failing));
		if (truncated)
			result.append(
				element(
					"p",
					"Showing the first " + number.format(rows.length) + " rows. Narrow the filters to see the rest.",
				),
			);
		if (!rows.length) result.append(element("p", "No matching records."));
		else if (id === "pulse") {
			const stats = element("div");
			stats.className = "stats";
			const [pulse] = records(panel);
			for (const [key, value] of Object.entries(pulse)) {
				const stat = element("div");
				stat.append(element("strong", display(key, value, pulse)), element("span", label(key)));
				stats.append(stat);
			}
			result.append(stats);
		} else {
			if (chart?.group) groupedChart(result, chart, url, observed, catalog);
			else if (chart) plot(result, chart, records(panel));
			const page = element("div");
			result.append(page);
			show(page, panel, 0);
		}
		const details = element("details");
		const command = "quest query - <<'SQL'\n" + sql + "\nSQL";
		details.append(element("summary", "Query in CLI"), element("pre", command));
		const copy = element("button", "Copy command");
		copy.onclick = async () => {
			try {
				await navigator.clipboard.writeText(command);
				copy.textContent = "Copied";
			} catch {
				copy.textContent = "Select the command to copy";
			}
		};
		details.append(copy);
		const controls = element("div");
		controls.className = "controls";
		controls.append(details);
		result.append(controls);
	} catch (error) {
		result.textContent = error.message;
	}
}

const pageSize = 100;
function show(page, panel, offset) {
	const { columns, rows } = panel;
	const controls = element("div");
	controls.className = "controls";
	const turn = (title, target) => {
		const button = element("button", title);
		button.onclick = () => show(page, panel, target);
		controls.append(button);
	};
	if (offset) turn("Previous", offset - pageSize);
	if (rows.length > pageSize) {
		const end = Math.min(rows.length, offset + pageSize);
		controls.append(element("span", "Rows " + (offset + 1) + "–" + end + " of " + number.format(rows.length)));
	}
	if (offset + pageSize < rows.length) turn("Next", offset + pageSize);
	page.replaceChildren(table(records({ columns, rows: rows.slice(offset, offset + pageSize) })), controls);
}

for (const section of document.querySelectorAll("[data-panel]")) load(section);
