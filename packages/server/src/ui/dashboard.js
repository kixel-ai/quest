// All telemetry stays text, including labels and partial data from GitHub.
function element(tag, text) {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	return node;
}
const label = (key) => key.replaceAll("_", " ");
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const currency = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 3 });

// A row with incomplete sessions or costs holds lower bounds on spend.
function display(key, value, row = {}) {
	if (value == null || value === "") return "N/A";
	if (key.endsWith("_usd"))
		return (
			(Object.keys(row).some((name) => name.startsWith("incomplete_") && Number(row[name]) > 0)
				? "at least "
				: "") + currency.format(Number(value))
		);
	if (key.endsWith("_pct")) return number.format(Number(value)) + "%";
	return typeof value === "number" ? number.format(value) : String(value);
}

function cell(key, value, row) {
	const td = element("td", display(key, value, row));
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
	const keys = Object.keys(rows[0]);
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

// Select one series at a time so unrelated units and repositories never share a scale.
function plot(parent, spec, rows) {
	const groups = new Map();
	for (const row of rows) {
		const name = JSON.stringify((spec.group ?? []).map((key) => row[key]));
		if (!groups.has(name)) groups.set(name, []);
		groups.get(name).push(row);
	}
	const select = element("select");
	for (const name of groups.keys())
		select.add(
			new Option(
				JSON.parse(name)
					.map((x) => x ?? "Unknown")
					.join(" / "),
				name,
			),
		);
	if (spec.group) {
		const field = element("label", "Chart series");
		field.append(select);
		parent.append(field);
	}
	const canvas = element("div");
	canvas.className = "plot";
	parent.append(canvas);
	let chart;
	const media = matchMedia("(prefers-color-scheme: dark)");
	function draw() {
		chart?.destroy();
		const points = groups
			.get(select.value)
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
	select.onchange = draw;
	draw();
	media.addEventListener("change", draw);
	const resize = new ResizeObserver(() => chart.setSize({ width: canvas.clientWidth, height: 200 }));
	resize.observe(canvas);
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
		note.append("Observed ", time, failing ? ". The latest refresh failed." : ".");
	}
	if (failing) note.classList.add("failing");
	return note;
}

// Each panel arrives whole: its chart plots every row, and its table shows them a page at a time.
async function load(section) {
	const result = section.querySelector(".result");
	const id = section.dataset.panel;
	const url = new URL("/api/ui/" + id, location.origin);
	url.search = location.search;
	result.textContent = "Loading…";
	try {
		// Access answers an expired session with a redirect to its login, which a fetch cannot follow cross-origin.
		const response = await fetch(url, { redirect: "manual" }).catch(() => null);
		if (!response || response.type === "opaqueredirect" || response.status === 401)
			throw new Error("Access expired or the server is unreachable. Reload to sign in.");
		if (!response.ok) throw new Error("Panel unavailable (HTTP " + response.status + ").");
		const { columns, rows: values, truncated, sql, chart, observed, failing } = await response.json();
		const rows = values.map((row) => Object.fromEntries(columns.map((column, i) => [column, row[i]])));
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
			for (const [key, value] of Object.entries(rows[0])) {
				const stat = element("div");
				stat.append(element("strong", display(key, value, rows[0])), element("span", label(key)));
				stats.append(stat);
			}
			result.append(stats);
		} else {
			if (chart) plot(result, chart, rows);
			const page = element("div");
			result.append(page);
			show(page, rows, 0);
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
function show(page, rows, offset) {
	const controls = element("div");
	controls.className = "controls";
	const turn = (title, target) => {
		const button = element("button", title);
		button.onclick = () => show(page, rows, target);
		controls.append(button);
	};
	if (offset) turn("Previous", offset - pageSize);
	if (rows.length > pageSize) {
		const end = Math.min(rows.length, offset + pageSize);
		controls.append(element("span", "Rows " + (offset + 1) + "–" + end + " of " + number.format(rows.length)));
	}
	if (offset + pageSize < rows.length) turn("Next", offset + pageSize);
	page.replaceChildren(table(rows.slice(offset, offset + pageSize)), controls);
}

for (const section of document.querySelectorAll("[data-panel]")) load(section);
