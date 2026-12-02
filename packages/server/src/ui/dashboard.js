// All telemetry stays text, including labels and partial data from GitHub.
function element(tag, text) {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	return node;
}
const label = (key) => key.replaceAll("_", " ");
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const currency = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 3 });

function display(key, value) {
	if (value == null || value === "") return "N/A";
	if (key.endsWith("_usd")) return currency.format(Number(value));
	if (key.endsWith("_pct")) return number.format(Number(value)) + "%";
	return typeof value === "number" ? number.format(value) : String(value);
}

function cell(key, value) {
	const td = element("td", display(key, value));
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
		for (const key of keys) tr.append(cell(key, row[key]));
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
						points: { show: points.length === 1 },
					})),
				],
			},
			[
				points.map((p) => p.t),
				...spec.y.map((key) => points.map(({ row }) => (row[key] == null ? null : Number(row[key])))),
			],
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

async function load(section, offset = 0, history = []) {
	const result = section.querySelector(".result");
	const id = section.dataset.panel;
	const url = new URL("/api/ui/" + id, location.origin);
	url.search = location.search;
	url.searchParams.set("offset", String(offset));
	result.textContent = "Loading…";
	try {
		const response = await fetch(url);
		if (!response.ok)
			throw new Error(
				response.status === 401
					? "Access expired. Reload to sign in."
					: "Panel unavailable (HTTP " + response.status + ").",
			);
		const { rows, next, sql, chart, observed, failing } = await response.json();
		result.replaceChildren(freshness(observed, failing));
		let dispose;
		if (!rows.length) result.append(element("p", "No matching records."));
		else if (id === "pulse") {
			const stats = element("div");
			stats.className = "stats";
			for (const [key, value] of Object.entries(rows[0])) {
				const stat = element("div");
				stat.append(element("strong", display(key, value)), element("span", label(key)));
				stats.append(stat);
			}
			result.append(stats);
		} else {
			if (chart) dispose = plot(result, chart, rows);
			result.append(table(rows));
		}
		const controls = element("div");
		controls.className = "controls";
		function page(title, target, trail) {
			const button = element("button", title);
			button.onclick = () => {
				dispose?.();
				load(section, target, trail);
			};
			controls.append(button);
		}
		if (history.length) page("Previous", history.at(-1), history.slice(0, -1));
		if (next !== null || offset)
			controls.append(element("span", "Rows " + (offset + 1) + "–" + (offset + rows.length)));
		if (next !== null) page("Next", next, [...history, offset]);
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
		result.append(controls);
	} catch (error) {
		result.textContent = error.message;
	}
}
for (const section of document.querySelectorAll("[data-panel]")) load(section);
