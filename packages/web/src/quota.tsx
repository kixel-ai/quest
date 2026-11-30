import {
	parseQuota,
	QUOTA_AGE,
	QUOTA_RESOURCES,
	type QuotaResource,
	type QuotaUpload,
} from "@kixel-ai/quest-core/core";
import { ELIGIBLE } from "./access";
import { bearer } from "./records";
import { RETENTION } from "./spend";
import { Pager, Table } from "./ui/kit";

// GitHub reports installation quota in responses the Worker already sees. Each host reports its person's account
// quota from `GET /rate_limit`, along with the requests Quest itself made on that host.

const HOUR = 60 * 60 * 1000;

// A host keeps samples as old as quest/core accepts, so the Worker must keep them at least that long.
if (RETENTION < QUOTA_AGE) throw new Error("spend.RETENTION is shorter than quest/core's QUOTA_AGE");

/**
 * What became of an upload: a 401 for a token never issued here, a 403 for an outside collaborator's, and a 400 for a
 * body that is refused as a whole.
 */
export type Outcome = { status: 200; samples: number } | { status: 400 | 401 | 403; error: string };

/**
 * Stores the samples a host sent with its person's `authorization`: one row a person, host, resource, and clock hour of
 * the sample's `at`, which a later sample in the hour updates, so a host's rows are bounded by time, never by what it
 * sends.
 */
export async function store(env: Env, authorization: string | undefined, body: string, now: number): Promise<Outcome> {
	const sender = await bearer(env, authorization, now);
	if (sender === null) return { status: 401, error: "This token was never issued here, or it was revoked." };
	// The factory's charts are members' hosts alone, never an outside collaborator's.
	const member = await env.DB.prepare(`SELECT ${ELIGIBLE} AS member`).bind(sender.githubId).first<number>("member");
	if (member !== 1) return { status: 403, error: "Only members of our organizations send quota samples." };
	let upload: QuotaUpload;
	try {
		upload = parseQuota(JSON.parse(body), now);
	} catch (err) {
		return { status: 400, error: err instanceof Error ? err.message : String(err) };
	}
	const hour = Math.floor((upload.at * 1000) / HOUR);
	const writes = upload.samples.map((s) =>
		env.DB.prepare(
			`INSERT INTO github_samples (github_id, host, resource, hour, reset, quota, used)
				VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
				ON CONFLICT (github_id, host, resource, hour) DO UPDATE SET
					used = CASE WHEN ?7 * quota > used * ?6 THEN ?7 ELSE used END,
					quota = CASE WHEN ?7 * quota > used * ?6 THEN ?6 ELSE quota END, reset = max(reset, ?5)`,
		).bind(sender.githubId, upload.host, s.resource, hour, s.reset, s.limit, s.used),
	);
	if (upload.requests !== undefined)
		writes.push(
			env.DB.prepare(
				`INSERT INTO github_request_counts (github_id, host, hour, requests, partial) VALUES (?1, ?2, ?3, ?4, ?5)
				ON CONFLICT (github_id, host, hour) DO UPDATE SET requests = excluded.requests, partial = excluded.partial
				WHERE excluded.partial < github_request_counts.partial
					OR (excluded.partial = github_request_counts.partial AND excluded.requests > github_request_counts.requests)`,
			).bind(sender.githubId, sender.label, hour - 1, upload.requests, Number(upload.partial === true)),
		);
	await env.DB.batch(writes);
	return { status: 200, samples: upload.samples.length };
}

/** One hour of a limit: the most it reported used, and what it was out of. */
export interface Point {
	/** Epoch ms the hour's window began, or the clock hour the host sampled it in. */
	at: number;
	used: number;
	quota: number;
}

/** One limit's history on one token, oldest first. */
export interface Series {
	/** Whose token: an installation's account, or a person's login on a host. */
	subject: string;
	/** An installation's is the Worker's own; a person's is sampled on their host. */
	kind: "installation" | "person";
	resource: QuotaResource;
	points: Point[];
	/** The reading the series stands at: the most used window still running, else the newest. */
	latest: Point;
}

/** The series of the last `days`, no more than is kept, and the span they are drawn between. */
export interface Quotas {
	series: Series[];
	requests: { subject: string; points: { at: number; requests: number; partial: boolean }[] }[];
	days: number;
	since: number;
	until: number;
}

/** Every series that has a point in the last `days`, those nearest their limits first. */
export async function series(env: Env, now: number, days: number): Promise<Quotas> {
	const since = now - Math.min(days * 24 * HOUR, RETENTION);
	// An hour past now holds every window and clock hour that began by now, whole.
	const until = now + HOUR;
	const [windows, samples, counts] = await env.DB.batch<{
		subject: string;
		resource: QuotaResource | null;
		at: number;
		quota: number;
		used: number;
		partial?: number;
	}>([
		// A window resets an hour after it began.
		env.DB.prepare(
			`SELECT i.account AS subject, w.resource, (w.reset - 3600) * 1000 AS at, w.quota, w.used FROM (
				SELECT 'core' AS resource, installation_id, reset, quota, used FROM github_windows
				UNION ALL SELECT 'graphql', installation_id, reset, quota, used FROM github_graphql_windows) w
			JOIN installations i ON i.id = w.installation_id
			WHERE (w.reset - 3600) * 1000 >= ?1 ORDER BY w.reset`,
		).bind(since),
		env.DB.prepare(
			`SELECT COALESCE(p.login, '#' || s.github_id) || ' on ' || s.host AS subject, s.resource, s.hour * ${HOUR} AS at,
				s.quota, s.used
			FROM github_samples s LEFT JOIN people p ON p.github_id = s.github_id
			WHERE s.hour * ${HOUR} >= ?1 ORDER BY s.hour`,
		).bind(since),
		env.DB.prepare(
			`SELECT COALESCE(p.login, '#' || r.github_id) || ' on ' || r.host AS subject,
				NULL AS resource, r.hour * ${HOUR} AS at, 0 AS quota, r.requests AS used, r.partial
			FROM github_request_counts r LEFT JOIN people p ON p.github_id = r.github_id
			WHERE r.hour >= ?1 ORDER BY subject, r.hour DESC`,
		).bind(Math.ceil(since / HOUR)),
	]);
	const kept = new Map<string, Omit<Series, "latest">>();
	for (const [kind, rows] of [
		["installation", windows?.results ?? []],
		["person", samples?.results ?? []],
	] as const)
		for (const { subject, resource, at, quota, used } of rows) {
			if (resource === null) continue;
			const key = `${kind}\0${subject}\0${resource}`;
			const one = kept.get(key) ?? { subject, kind, resource, points: [] };
			one.points.push({ at, used, quota });
			kept.set(key, one);
		}
	// Windows of one installation may overlap, some responses reporting one with nothing used beside the busy one: an hour
	// draws the most used of them, the later on a tie, and the latest reading is, as `spent` reads them, the most used
	// window still running, else the newest, whatever hour each began in.
	const drawn = [...kept.values()].map((one): Series => {
		const hours = new Map<number, Point>();
		for (const p of one.points) {
			const had = hours.get(Math.floor(p.at / HOUR));
			if (had === undefined || p.used * had.quota >= had.used * p.quota) hours.set(Math.floor(p.at / HOUR), p);
		}
		const running = one.points.filter((p) => p.at + HOUR > now);
		return {
			...one,
			points: [...hours.values()].sort((a, b) => a.at - b.at),
			latest: running.length > 0 ? running.reduce((a, b) => (b.used >= a.used ? b : a)) : (one.points.at(-1) as Point),
		};
	});
	const peak = (s: Series) => Math.max(...s.points.map((p) => p.used / p.quota));
	const ranked = drawn.sort(
		(a, b) =>
			peak(b) - peak(a) ||
			Number(a.kind === "person") - Number(b.kind === "person") ||
			a.subject.localeCompare(b.subject),
	);
	const requests = new Map<string, Quotas["requests"][number]>();
	for (const { subject, at, used, partial } of counts?.results ?? []) {
		const host = requests.get(subject) ?? { subject, points: [] };
		host.points.push({ at, requests: used, partial: partial === 1 });
		requests.set(subject, host);
	}
	return { series: ranked, requests: [...requests.values()], days, since, until };
}

// The factory page's GitHub quota: each token's use of REST `core` and GraphQL an hour, drawn against its limit, so a
// person nearing theirs shows before agents stall. Server-side SVG of a fixed size, the numbers in a table under it.

const W = 440;
const H = 96;
const LEFT = 40;
const TOP = 6;
const BOTTOM = 16;

/** The share of its limit at which an hour is drawn as nearly spent. */
const NEAR = 0.9;

/** How many series of a resource the factory page draws, and the drill-down draws a page. */
export const SHOWN = 6;

const NAMES: Record<QuotaResource, string> = { core: "REST (core)", graphql: "GraphQL" };
type QuotaView = QuotaResource | "requests";

/** How many pages of series this quota view has. */
export function quotaPages(quotas: Quotas, resource: QuotaView): number {
	const count =
		resource === "requests" ? quotas.requests.length : quotas.series.filter((s) => s.resource === resource).length;
	return Math.ceil(count / SHOWN);
}

/** An amount as said: `1.2k` from a thousand. */
const say = (n: number) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));

const shortTime = (at: number) =>
	new Date(at).toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		timeZone: "UTC",
	});

/** One series as bars of what each hour used under a dashed line at its limit. */
function Plot(props: { series: Series; since: number; until: number }) {
	const { series, since, until } = props;
	const quota = Math.max(...series.points.map((p) => p.quota));
	const plotH = H - TOP - BOTTOM;
	const width = (W - LEFT) / Math.max(1, Math.round((until - since) / HOUR));
	const x = (at: number) => LEFT + ((at - since) / HOUR) * width;
	const y = (v: number) => TOP + plotH - (v / quota) * plotH;
	// Windows can start less than an hour apart, so each point ends where the next begins, keeping its hover target its own.
	const wide = series.points.map((p, i) => {
		const next = series.points[i + 1];
		return next ? Math.min(width, x(next.at) - x(p.at)) : width;
	});
	// One path a colour, so the chart's size grows with its hours alone.
	const bars = (near: boolean) =>
		series.points
			.map((p, i) => ({ p, w: Math.max(1, (wide[i] ?? width) - 1) }))
			.filter(({ p }) => p.used / p.quota >= NEAR === near && p.used > 0)
			.map(
				({ p, w }) =>
					`M${x(p.at).toFixed(1)} ${y(p.used).toFixed(1)}h${w.toFixed(1)}V${y(0).toFixed(1)}h-${w.toFixed(1)}z`,
			)
			.join("");
	const limit = series.points.map(
		(p, i) => `${x(p.at).toFixed(1)} ${y(p.quota).toFixed(1)}h${(wide[i] ?? width).toFixed(1)}`,
	);
	const label = `${series.subject}, ${NAMES[series.resource]}: an hour's use against its limit of ${say(quota)}`;
	return (
		<svg viewBox={`0 0 ${W} ${H}`} class="block h-auto w-full" role="img" aria-label={label}>
			<g class="fill-muted text-[10px]">
				<path d={`M${LEFT} ${y(0)}H${W}`} class="stroke-line-strong" />
				<text x={LEFT - 4} y={y(0) + 3.5} text-anchor="end">
					0
				</text>
				<text x={LEFT - 4} y={y(quota) + 3.5} text-anchor="end">
					{say(quota)}
				</text>
				<text x={LEFT} y={H - 3}>
					{shortTime(since)}
				</text>
				<text x={W} y={H - 3} text-anchor="end">
					{shortTime(until)}
				</text>
			</g>
			<path d={bars(false)} class="fill-series-1" />
			<path d={bars(true)} class="fill-danger" />
			{/* A limit that changed shows as steps, drawn hour by hour. */}
			<path
				d={limit.map((d) => `M${d}`).join("")}
				fill="none"
				stroke-width="1.5"
				stroke-dasharray="4 3"
				class="stroke-warning"
			/>
			<g class="fill-fg">
				{series.points.map((p, i) => (
					<path
						d={`M${x(p.at).toFixed(1)} ${TOP}h${(wide[i] ?? width).toFixed(1)}v${plotH}h-${(wide[i] ?? width).toFixed(1)}z`}
						class="opacity-0 hover:opacity-10"
					>
						<title>{`${shortTime(p.at)}\n${p.used} of ${p.quota} used (${Math.round((p.used / p.quota) * 100)}%)`}</title>
					</path>
				))}
			</g>
		</svg>
	);
}

/** One series with its latest hour, and its numbers folded away when `table` asks. */
function Figure(props: { series: Series; since: number; until: number; table: boolean }) {
	const { series } = props;
	const last = series.latest;
	const peak = series.points.reduce((a, p) => (p.used / p.quota > a.used / a.quota ? p : a));
	return (
		<figure class="m-0 min-w-0">
			<figcaption class="text-sm font-medium wrap-anywhere">
				{series.subject}{" "}
				<span class="font-normal text-muted">
					{series.kind === "installation" ? "App installation" : "GitHub account"}, latest {shortTime(last.at)}:{" "}
					{say(last.used)} of {say(last.quota)}; peak {Math.round((peak.used / peak.quota) * 100)}%
				</span>
			</figcaption>
			<Plot series={series} since={props.since} until={props.until} />
			{props.table && (
				<details class="text-sm">
					<summary class="cursor-pointer text-xs text-muted">Table</summary>
					<Table>
						<thead>
							<tr>
								<th>{series.kind === "installation" ? "Window start (UTC)" : "Sample hour (UTC)"}</th>
								<th>Used</th>
								<th>Limit</th>
							</tr>
						</thead>
						<tbody class="tabular-nums">
							{[...series.points].reverse().map((p) => (
								<tr>
									<td class="whitespace-nowrap">{shortTime(p.at)}</td>
									<td>{p.used}</td>
									<td>{p.quota}</td>
								</tr>
							))}
						</tbody>
					</Table>
				</details>
			)}
		</figure>
	);
}

function RequestTable(props: { hosts: Quotas["requests"]; latest: boolean }) {
	return (
		<Table>
			<thead>
				<tr>
					<th>Host</th>
					<th>Hour start (UTC)</th>
					<th>Requests</th>
				</tr>
			</thead>
			<tbody class="tabular-nums">
				{props.hosts.flatMap((host) =>
					(props.latest ? host.points.slice(0, 1) : host.points).map((point) => (
						<tr>
							<td>{host.subject}</td>
							<td>{shortTime(point.at)}</td>
							<td>
								{point.requests}
								{point.partial && " (partial hour)"}
							</td>
						</tr>
					)),
				)}
			</tbody>
		</Table>
	);
}

/** The quota section: a chart for each resource's first {@link SHOWN} series, those nearest their limits first. */
export function QuotaSection(props: Quotas) {
	return (
		<section id="quota">
			<h3>GitHub quota</h3>
			<p class="meta">
				Bars show hourly GitHub quota use for each App installation or sampled account. The dashed line marks the limit,
				and bars at {NEAR * 100}% or more are red.
			</p>
			{QUOTA_RESOURCES.map((resource) => {
				const shown = props.series.filter((s) => s.resource === resource);
				return (
					<>
						<h4>{NAMES[resource]}</h4>
						{shown.length === 0 ? (
							<p class="text-muted">Nothing recorded in the span.</p>
						) : (
							<>
								<div class="grid gap-6 lg:grid-cols-2">
									{shown.slice(0, SHOWN).map((series) => (
										<Figure series={series} since={props.since} until={props.until} table={false} />
									))}
								</div>
								<p class="meta">
									<a href={`/factory/quota?resource=${resource}&days=${props.days}`}>
										All {shown.length} series with their numbers
									</a>
								</p>
							</>
						)}
					</>
				);
			})}
			<h4>Quest requests by host</h4>
			<p class="meta">Direct GitHub API attempts across REST and GraphQL on each host.</p>
			{props.requests.length === 0 ? (
				<p class="text-muted">Nothing recorded in the span.</p>
			) : (
				<>
					<RequestTable hosts={props.requests.slice(0, SHOWN)} latest={true} />
					<p class="meta">
						<a href={`/factory/quota?resource=requests&days=${props.days}`}>Hourly request counts by host</a>
					</p>
				</>
			)}
		</section>
	);
}

/** One resource's series, {@link SHOWN} a page, each with its numbers. */
export function QuotaPage(props: Quotas & { resource: QuotaView; page: number }) {
	const shown = props.series.filter((s) => s.resource === props.resource);
	const from = props.page * SHOWN;
	const to = from + SHOWN;
	return (
		<section>
			<h2>{props.resource === "requests" ? "Quest requests by host" : `GitHub quota: ${NAMES[props.resource]}`}</h2>
			<p class="meta">
				<a href={`/factory?days=${props.days}#quota`}>Back to the factory</a>
			</p>
			{props.resource === "requests" ? (
				<RequestTable hosts={props.requests.slice(from, to)} latest={false} />
			) : (
				<div class="grid gap-6 lg:grid-cols-2">
					{shown.slice(from, to).map((series) => (
						<Figure series={series} since={props.since} until={props.until} table={true} />
					))}
				</div>
			)}
			<Pager
				path="/factory/quota"
				query={{ resource: props.resource, days: String(props.days) }}
				page={props.page}
				pages={quotaPages(props, props.resource)}
			/>
		</section>
	);
}
