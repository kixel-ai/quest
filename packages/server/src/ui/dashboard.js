// All telemetry stays text, including labels and partial data from GitHub.
function element(tag, text) {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	return node;
}
const label = (key) => key.replaceAll("_", " ");
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const currency = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 3 });

// A row with incomplete sessions holds lower bounds on spend.
function display(key, value, row = {}) {
	if (value == null || value === "") return "N/A";
	if (key.endsWith("_usd"))
		return (Number(row.incomplete_sessions) > 0 ? "at least " : "") + currency.format(Number(value));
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

// Select one series at a time so unrelated units and repositories never share a scale. Each series covers the whole
// window, whatever page the table shows.
function plot(parent, spec) {
	const select = element("select");
	spec.series.forEach((series, i) =>
		select.add(new Option(series.name.map((x) => x ?? "Unknown").join(" / ") || "All", String(i))),
	);
	if (spec.series.length > 1 || spec.series[0]?.name.length) {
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
		const series = spec.series[Number(select.value)];
		const ink = getComputedStyle(canvas).color;
		const palette = media.matches ? ["#91d9ad", "#8bbcf3"] : ["#217754", "#385fab"];
		chart = new uPlot(
			{
				width: canvas.clientWidth,
				height: 200,
				tzDate: (timestamp) => uPlot.tzDate(new Date(timestamp * 1000), "Etc/UTC"),
				axes: [{ stroke: ink }, { stroke: ink }],
				series: [
					{},
					...spec.y.map((key, i) => ({
						label: label(key),
						stroke: palette[i],
						width: 2,
						points: { show: series.x.length === 1 },
					})),
				],
			},
			[series.x, ...series.y.map((values) => values.map((value) => (value == null ? null : Number(value))))],
			canvas,
		);
	}
	select.onchange = draw;
	draw();
	media.addEventListener("change", draw);
	const resize = new ResizeObserver(() => chart.setSize({ width: canvas.clientWidth, height: 200 }));
	resize.observe(canvas);
	return () => {
		resize.disconnect();
		media.removeEventListener("change", draw);
		chart.destroy();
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
		note.append("Observed ", time, failing ? ". The latest refresh failed." : ".");
	}
	if (failing) note.classList.add("failing");
	return note;
}

// The first page draws the panel's freshness and chart; later pages of the same refresh replace only the table.
async function load(section, offset = 0, history = [], generation = null) {
	const result = section.querySelector(".result");
	const id = section.dataset.panel;
	const url = new URL("/api/ui/" + id, location.origin);
	url.search = location.search;
	url.searchParams.set("offset", String(offset));
	if (offset) url.searchParams.set("generation", generation);
	const body = offset ? result.querySelector(".page") : result;
	body.textContent = "Loading…";
	try {
		// Access answers an expired session with a redirect to its login, which a fetch cannot follow cross-origin.
		const response = await fetch(url, { redirect: "manual" }).catch(() => null);
		if (response?.status === 409) return load(section);
		if (!response || response.type === "opaqueredirect" || response.status === 401)
			throw new Error("Access expired or the server is unreachable. Reload to sign in.");
		if (!response.ok) throw new Error("Panel unavailable (HTTP " + response.status + ").");
		const { rows, next, sql, chart, observed, failing, generation: current } = await response.json();
		const page = element("div");
		page.className = "page";
		if (!offset) {
			section.dispose?.();
			section.dispose = undefined;
			result.replaceChildren(freshness(observed, failing));
			if (rows.length && chart?.series.length) section.dispose = plot(result, chart);
			result.append(page);
		} else body.replaceWith(page);
		if (!rows.length) page.append(element("p", "No matching records."));
		else if (id === "pulse") {
			const stats = element("div");
			stats.className = "stats";
			for (const [key, value] of Object.entries(rows[0])) {
				const stat = element("div");
				stat.append(element("strong", display(key, value, rows[0])), element("span", label(key)));
				stats.append(stat);
			}
			page.append(stats);
		} else page.append(table(rows));
		const controls = element("div");
		controls.className = "controls";
		function turn(title, target, trail) {
			const button = element("button", title);
			button.onclick = () => load(section, target, trail, current);
			controls.append(button);
		}
		if (history.length) turn("Previous", history.at(-1), history.slice(0, -1));
		if (next !== null || offset)
			controls.append(element("span", "Rows " + (offset + 1) + "–" + (offset + rows.length)));
		if (next !== null) turn("Next", next, [...history, offset]);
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
		controls.append(details);
		page.append(controls);
	} catch (error) {
		body.textContent = error.message;
	}
}
for (const section of document.querySelectorAll("[data-panel]")) load(section);
