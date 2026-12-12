// A small typed model of the Grafana dashboard JSON these dashboards use, and builders that lay panels out on
// Grafana's 24-column grid. Every query goes to the ClickHouse data source the host provisions under one UID.

import { type QueryId, query } from "./queries";

/** The ClickHouse data source every panel and variable reads, as the host provisions it. */
export const DATASOURCE = { type: "grafana-clickhouse-datasource", uid: "clickhouse" } as const;

/** The tag every Quest dashboard carries, which each dashboard's link menu lists. */
export const TAG = "quest";

/** The `/design/theme.md` quest size colors. */
export const SIZE_COLORS = { XS: "#9ba5b4", S: "#4ade80", M: "#4da3ff", L: "#b98cff", XL: "#ff9a3c" } as const;

/** Quest, review and host states, colored by what they ask of a reader. */
export const STATE_COLORS = {
	ready: "green",
	claimed: "blue",
	waiting: "orange",
	blocked: "red",
	scheduled: "purple",
	low: "green",
	medium: "orange",
	high: "red",
	active: "green",
	stale: "red",
	"no heartbeat": "orange",
	unattributed: "text",
} as const;

/** A ClickHouse query as the data source's SQL editor saves it; format 0 is a time series and 1 a table. */
export interface Target {
	refId: string;
	datasource: typeof DATASOURCE;
	editorType: "sql";
	queryType: "table" | "timeseries";
	format: 0 | 1;
	rawSql: string;
}

export interface Link {
	title: string;
	url: string;
	targetBlank?: boolean;
}

export interface Override {
	matcher: { id: "byName" | "byRegexp"; options: string };
	properties: { id: string; value: unknown }[];
}

export interface ValueMapping {
	type: "value";
	options: Record<string, { color: string; index: number }>;
}

export interface FieldConfig {
	defaults: {
		unit?: string;
		decimals?: number;
		mappings?: ValueMapping[];
		links?: Link[];
		custom?: Record<string, unknown>;
	};
	overrides: Override[];
}

export interface GridPos {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface Panel {
	id: number;
	type: "table" | "timeseries" | "barchart" | "xychart" | "stat" | "row";
	title: string;
	description?: string;
	gridPos: GridPos;
	datasource?: typeof DATASOURCE;
	targets?: Target[];
	fieldConfig?: FieldConfig;
	options?: Record<string, unknown>;
	/** A relative window replacing the dashboard's, such as `${days}d`. */
	timeFrom?: string;
	hideTimeOverride?: boolean;
	collapsed?: boolean;
	panels?: Panel[];
}

interface Option {
	text: string;
	value: string;
	selected: boolean;
}

export type Variable =
	| {
			type: "query";
			name: string;
			label: string;
			datasource: typeof DATASOURCE;
			query: string;
			definition: string;
			refresh: 1;
			sort: 0;
			includeAll: boolean;
			multi: false;
			allowCustomValue: true;
			current: { text: string; value: string } | Record<string, never>;
			options: [];
	  }
	| {
			type: "custom";
			name: string;
			label: string;
			query: string;
			includeAll: boolean;
			multi: false;
			allowCustomValue: false;
			current: { text: string; value: string };
			options: Option[];
	  };

export interface Dashboard {
	uid: string;
	title: string;
	description: string;
	tags: string[];
	editable: false;
	graphTooltip: 1;
	timezone: "utc";
	schemaVersion: 39;
	version: 1;
	time: { from: string; to: string };
	timepicker: { hidden: boolean };
	refresh: "";
	links: { title: string; type: "dashboards"; tags: string[]; asDropdown: true; includeVars: true; keepTime: true }[];
	templating: { list: Variable[] };
	panels: Panel[];
}

/** A query variable whose options a ClickHouse query lists; with `all`, selecting All drops its filter. */
export function queryVariable(name: string, label: string, sql: string, all = true): Variable {
	return {
		type: "query",
		name,
		label,
		datasource: DATASOURCE,
		query: sql,
		definition: sql,
		refresh: 1,
		sort: 0,
		includeAll: all,
		multi: false,
		allowCustomValue: true,
		current: all ? { text: "All", value: "$__all" } : {},
		options: [],
	};
}

/** A variable with a fixed list of values, `selected` (by default the first) or with `all`, All selected. */
export function customVariable(
	name: string,
	label: string,
	values: readonly string[],
	options: { all?: boolean; selected?: string } = {},
): Variable {
	const selected = options.all ? "$__all" : (options.selected ?? values[0]!);
	if (selected !== "$__all" && !values.includes(selected)) throw new Error(`${name} offers no ${selected}`);
	return {
		type: "custom",
		name,
		label,
		query: values.join(","),
		includeAll: options.all ?? false,
		multi: false,
		allowCustomValue: false,
		current: { text: selected === "$__all" ? "All" : selected, value: selected },
		options: [
			...(options.all ? [{ text: "All", value: "$__all", selected: true }] : []),
			...values.map((value) => ({ text: value, value, selected: value === selected })),
		],
	};
}

// Units by column-name suffix, so every table formats the same kind of value alike.
const UNITS: [suffix: string, unit: string][] = [
	["_usd", "currencyUSD"],
	["_pct", "percent"],
	["_ms(_per_[a-z]+)?", "ms"],
	["_seconds(_saved)?", "s"],
	["_hours", "h"],
	["_days", "d"],
	["_bytes", "bytes"],
];

function tableOverrides(): Override[] {
	return [
		...UNITS.map(([suffix, unit]) => ({
			matcher: { id: "byRegexp" as const, options: `^.*${suffix}$` },
			properties: [{ id: "unit", value: unit }],
		})),
		{
			matcher: { id: "byRegexp", options: "^.*_url$" },
			properties: [{ id: "links", value: [{ title: "Open", url: "${__value.raw}", targetBlank: true }] }],
		},
		{
			matcher: { id: "byName", options: "size" },
			properties: [
				{ id: "mappings", value: [colors(SIZE_COLORS)] },
				{ id: "custom.cellOptions", value: { type: "color-text" } },
			],
		},
		{
			matcher: { id: "byName", options: "thin" },
			properties: [
				{ id: "mappings", value: [colors({ true: "orange" })] },
				{ id: "custom.cellOptions", value: { type: "color-text" } },
			],
		},
		...["state", "risk_tier", "culprit_tier", "tier", "host_status"].map((name) => ({
			matcher: { id: "byName" as const, options: name },
			properties: [
				{ id: "mappings", value: [colors(STATE_COLORS)] },
				{ id: "custom.cellOptions", value: { type: "color-text" } },
			],
		})),
	];
}

/** A value mapping that colors each listed value and keeps its text. */
function colors(map: Record<string, string>): ValueMapping {
	return {
		type: "value",
		options: Object.fromEntries(Object.entries(map).map(([value, color], index) => [value, { color, index }])),
	};
}

function target(id: QueryId, kind: "table" | "timeseries"): Target {
	return {
		refId: "A",
		datasource: DATASOURCE,
		editorType: "sql",
		queryType: kind,
		format: kind === "table" ? 1 : 0,
		rawSql: query(id).sql,
	};
}

/** A panel before layout: its size and everything but its position and ID. */
export type Draft = Omit<Panel, "id" | "gridPos"> & { w: number; h: number };

/** A table of a query's rows, linking a column's cells where `links` names it. */
export function table(id: QueryId, size: { w: number; h: number }, links: Record<string, Link> = {}): Draft {
	return {
		...size,
		type: "table",
		title: query(id).title,
		description: query(id).description,
		datasource: DATASOURCE,
		targets: [target(id, "table")],
		fieldConfig: {
			defaults: { custom: { filterable: true, cellOptions: { type: "auto" } } },
			overrides: [
				...tableOverrides(),
				...Object.entries(links).map(([name, link]) => ({
					matcher: { id: "byName" as const, options: name },
					properties: [{ id: "links", value: [link] }],
				})),
			],
		},
		options: { showHeader: true, cellHeight: "sm", footer: { show: false } },
	};
}

/** Chart options: the value unit, stacked bars for daily counts, fields set apart on a right axis with their own unit, and fields left off. */
export interface ChartOptions {
	unit: string;
	bars?: boolean;
	right?: Record<string, string>;
	hidden?: string[];
}

/** Matches a chart field by its column, whether or not its display name adds the series' labels. */
const column = (name: string) => ({ id: "byRegexp" as const, options: `^${name}( .*)?$` });

/**
 * A time series of a windowed query whose first column is its time, one series per label column. Its x axis spans
 * `$days`, the window the query reads, from the start of its first day.
 */
export function chart(id: QueryId, size: { w: number; h: number }, options: ChartOptions): Draft {
	return {
		...size,
		type: "timeseries",
		title: query(id).title,
		description: query(id).description,
		datasource: DATASOURCE,
		targets: [target(id, "timeseries")],
		// From the start of the window's first UTC day, where its first daily bucket sits.
		timeFrom: "now-${days}d/d",
		hideTimeOverride: true,
		fieldConfig: {
			defaults: {
				unit: options.unit,
				custom: options.bars
					? { drawStyle: "bars", fillOpacity: 80, stacking: { mode: "normal", group: "A" } }
					: { drawStyle: "line", fillOpacity: 0, spanNulls: false },
			},
			overrides: [
				...Object.entries(options.right ?? {}).map(([name, unit]) => ({
					matcher: column(name),
					properties: [
						{ id: "unit", value: unit },
						{ id: "custom.axisPlacement", value: "right" },
						{ id: "custom.drawStyle", value: "line" },
						{ id: "custom.stacking", value: { mode: "none" } },
					],
				})),
				...(options.hidden ?? []).map(hide),
			],
		},
		options: { legend: { displayMode: "list", placement: "bottom", showLegend: true }, tooltip: { mode: "multi" } },
	};
}

/** Leaves a field off the plot and legend, keeping it in the tooltip. */
function hide(name: string): Override {
	return {
		matcher: column(name),
		properties: [
			{ id: "custom.hideFrom", value: { legend: true, tooltip: false, viz: true } },
			{ id: "unit", value: "none" },
		],
	};
}

/** Bar options: the value unit, whether each row's fields stack into one bar, and fields left off. */
export interface BarOptions {
	unit: string;
	stacked?: boolean;
	hidden?: string[];
}

/** Horizontal bars, one group per row labeled by the query's first, text column, one bar per numeric field. */
export function bars(id: QueryId, size: { w: number; h: number }, options: BarOptions): Draft {
	return {
		...size,
		type: "barchart",
		title: query(id).title,
		description: query(id).description,
		datasource: DATASOURCE,
		targets: [target(id, "table")],
		fieldConfig: {
			defaults: { unit: options.unit, custom: { fillOpacity: 80, lineWidth: 1 } },
			overrides: (options.hidden ?? []).map(hide),
		},
		options: {
			orientation: "horizontal",
			stacking: options.stacked ? "normal" : "none",
			showValue: "auto",
			groupWidth: 0.7,
			barWidth: 0.9,
			xTickLabelRotation: 0,
			legend: { displayMode: "list", placement: "bottom", showLegend: true },
			tooltip: { mode: "multi" },
		},
	};
}

/** XY options: the y fields' unit, the x field and its unit, and fields left off the plot. */
export interface XyOptions {
	unit: string;
	x: { field: string; unit: string };
	hidden?: string[];
}

/**
 * Points, one per row, labeled by the query's first, text column: its first numeric field, `x`, across, and each
 * other numeric field a series up, as Grafana's automatic mapping reads them.
 */
export function xy(id: QueryId, size: { w: number; h: number }, options: XyOptions): Draft {
	return {
		...size,
		type: "xychart",
		title: query(id).title,
		description: query(id).description,
		datasource: DATASOURCE,
		targets: [target(id, "table")],
		fieldConfig: {
			defaults: { unit: options.unit, custom: { show: "points" } },
			overrides: [
				{
					matcher: { id: "byName", options: options.x.field },
					properties: [{ id: "unit", value: options.x.unit }],
				},
				...(options.hidden ?? []).map(hide),
			],
		},
		options: {
			mapping: "auto",
			series: [{}],
			legend: { displayMode: "list", placement: "bottom", showLegend: true },
			tooltip: { mode: "multi" },
		},
	};
}

/** Single values from a query's one row, one stat per column. */
export function stats(id: QueryId, size: { w: number; h: number }): Draft {
	return {
		...size,
		type: "stat",
		title: query(id).title,
		description: query(id).description,
		datasource: DATASOURCE,
		targets: [target(id, "table")],
		fieldConfig: { defaults: {}, overrides: tableOverrides() },
		options: {
			reduceOptions: { calcs: ["lastNotNull"], fields: "", values: false },
			colorMode: "none",
			graphMode: "none",
			textMode: "value_and_name",
			justifyMode: "center",
		},
	};
}

/** A full-width row heading the panels after it. */
export function row(title: string): Draft {
	return { w: 24, h: 1, type: "row", title, collapsed: false, panels: [] };
}

/** Lay drafts out left to right, wrapping at Grafana's 24 columns, and number them. */
export function layout(drafts: Draft[]): Panel[] {
	let x = 0;
	let y = 0;
	let tallest = 0;
	return drafts.map(({ w, h, ...draft }, i) => {
		if (w < 1 || w > 24) throw new Error(`${draft.title} is ${w} columns wide`);
		if (x + w > 24 || draft.type === "row") {
			x = 0;
			y += tallest;
			tallest = 0;
		}
		const panel: Panel = { id: i + 1, gridPos: { x, y, w, h }, ...draft };
		x += w;
		tallest = Math.max(tallest, h);
		return panel;
	});
}

/** A dashboard of `drafts`, linking every other Quest dashboard and keeping the selected variables across them. */
export function dashboard(spec: {
	uid: string;
	title: string;
	description: string;
	variables: Variable[];
	drafts: Draft[];
	/** Hidden on dashboards whose every panel reads a windowed view. */
	timepicker?: boolean;
}): Dashboard {
	return {
		uid: spec.uid,
		title: spec.title,
		description: spec.description,
		tags: [TAG],
		editable: false,
		graphTooltip: 1,
		timezone: "utc",
		schemaVersion: 39,
		version: 1,
		time: { from: "now-30d", to: "now" },
		timepicker: { hidden: !spec.timepicker },
		refresh: "",
		links: [
			{ title: "Quest", type: "dashboards", tags: [TAG], asDropdown: true, includeVars: true, keepTime: true },
		],
		templating: { list: spec.variables },
		panels: layout(spec.drafts),
	};
}
