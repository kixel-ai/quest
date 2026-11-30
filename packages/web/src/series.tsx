import { GITHUB } from "./github";
import {
	type Branch,
	type Browse,
	type Glance,
	type History,
	type Listing,
	PAGE,
	POINTS,
	RECENT,
	type SeriesRow,
	seriesPath,
	type UnreadRun,
} from "./metrics";
import { Badge, Callout, Menu, Pager, Table } from "./ui/kit";

// The metrics pages: every repository's CI series, browsed by folder of benchmark name or found by search a page at a
// time, and one series' whole history, so no page grows with how many series a repository measures.

const DAYS = RECENT / (24 * 60 * 60 * 1000);

/** A measurement as the pages show it, to four significant digits. */
function shown(n: number): string {
	return n.toLocaleString("en-US", { maximumSignificantDigits: 4 });
}

const bounds = (p: { lower: number | null; upper: number | null }) =>
	p.lower === null && p.upper === null
		? ""
		: ` (${p.lower === null ? "" : shown(p.lower)}..${p.upper === null ? "" : shown(p.upper)})`;

/** A line through `values` in order, scaled to their own range, as a series' history at a glance. */
function Sparkline(props: { values: number[]; width?: number }) {
	const { values } = props;
	if (values.length < 2) return <span class="meta">–</span>;
	// A loop, not spread arguments, which overflow the call stack on a long series.
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const v of values) {
		min = Math.min(min, v);
		max = Math.max(max, v);
	}
	// Halved, so a range of two measurements near the largest a number holds stays finite.
	const span = max / 2 - min / 2 || 1;
	const [w, h] = [props.width ?? 120, 24];
	const points = values
		.map(
			(v, i) =>
				`${((i / (values.length - 1)) * w).toFixed(1)},${(h - 2 - ((v / 2 - min / 2) / span) * (h - 4)).toFixed(1)}`,
		)
		.join(" ");
	return (
		<svg
			width={w}
			height={h}
			viewBox={`0 0 ${w} ${h}`}
			class="max-w-full text-info"
			role="img"
			aria-label={`${values.length} points`}
		>
			<polyline points={points} fill="none" stroke="currentColor" stroke-width="1.5" />
		</svg>
	);
}

/** Where the listing is, which every link on it keeps. */
export interface Place {
	/** The repository listed, by name, or null for every one. */
	repository: string | null;
	branch: string | null;
	prefix: string;
	q: string;
}

/** The listing at `place`. */
export function metricsUrl(place: Place): string {
	const query = placeQuery(place);
	const search = new URLSearchParams(query).toString();
	return search === "" ? "/factory/metrics" : `/factory/metrics?${search}`;
}

function placeQuery(place: Place): Record<string, string> {
	return {
		...(place.repository === null ? {} : { repo: place.repository }),
		...(place.branch === null ? {} : { branch: place.branch }),
		...(place.prefix === "" ? {} : { prefix: place.prefix }),
		...(place.q === "" ? {} : { q: place.q }),
	};
}

/** The folder holding a benchmark, through its last `/`, or empty at the top. */
export const folderOf = (benchmark: string) => benchmark.slice(0, benchmark.lastIndexOf("/") + 1);

/** A page's series, each with its latest point and history; names shown past `prefix`, the folder they are in. */
function SeriesTable(props: { rows: SeriesRow[]; prefix: string; repositories: boolean }) {
	// More than one branch is the default's only for the days after its rename, when both have recent points.
	const named = new Set(props.rows.map((s) => s.branch)).size > 1;
	return (
		<Table>
			<thead>
				<tr>
					<th>Benchmark</th>
					<th>Latest</th>
					<th>Last {DAYS} days</th>
				</tr>
			</thead>
			<tbody>
				{props.rows.map((s) => (
					<tr id={`series-${s.id}`}>
						<td class="min-w-40 wrap-anywhere">
							{props.repositories && <div class="text-xs text-muted">{s.repository}</div>}
							{/* A name ending in `/` sits in the folder it names, which would leave nothing past the prefix. */}
							<a href={seriesPath(s.repositoryId, s.id)}>{s.benchmark.slice(props.prefix.length) || s.benchmark}</a>
							{named && <span class="meta"> on {s.branch}</span>}
							<div class="flex flex-wrap items-center gap-1.5 text-xs text-muted">
								{s.measure} ({s.unit})
							</div>
						</td>
						<td class={s.unread ? "problem" : ""}>
							<span class="whitespace-nowrap">
								{shown(s.latest.value)}
								{bounds(s.latest)}
							</span>{" "}
							<span class="text-xs whitespace-nowrap">
								at <a href={s.latest.url}>{s.latest.commit.slice(0, 9)}</a>
							</span>
							{s.unread && <div class="text-xs">Its workflow's latest run went unread, as listed above.</div>}
						</td>
						<td>
							<Sparkline values={s.history} />
							<div class="text-xs text-muted">{s.points} points</div>
						</td>
					</tr>
				))}
			</tbody>
		</Table>
	);
}

/** Each workflow whose latest metrics went unread, which would otherwise pass as a quiet day. */
function Unread(props: { runs: UnreadRun[] }) {
	return props.runs.map((u) => (
		<Callout tone="danger">
			{u.repository}: {u.workflow || "A workflow"} on {u.branch || "no branch"}:{" "}
			<a href={u.url}>its latest run's metrics</a> went unread: {u.error}
		</Callout>
	));
}

/** The folders a prefix passes through, each a link up to it. */
function Crumbs(props: { place: Place }) {
	const { place } = props;
	// Every part through each `/`, an empty one included, since a name such as `a//b` opens the folder `a//`.
	const parts = place.prefix.split("/").slice(0, -1);
	const label = (part: string) => (part === "" ? <span class="text-faint italic">empty</span> : part);
	return (
		<nav aria-label="Folder" class="my-3 flex flex-wrap items-center gap-1 text-sm wrap-anywhere">
			<a href={metricsUrl({ ...place, prefix: "", q: "" })}>{place.repository}</a>
			{parts.map((part, i) => (
				<>
					<span class="text-faint">/</span>
					{i === parts.length - 1 ? (
						<span class="font-medium">{label(part)}</span>
					) : (
						<a href={metricsUrl({ ...place, prefix: `${parts.slice(0, i + 1).join("/")}/`, q: "" })}>{label(part)}</a>
					)}
				</>
			))}
		</nav>
	);
}

/** The search box, keeping the listing's repository, branch, and folder. */
function Search(props: { place: Place }) {
	const { place } = props;
	return (
		<form method="get" action="/factory/metrics" class="my-3 flex gap-2">
			{place.repository !== null && <input type="hidden" name="repo" value={place.repository} />}
			{place.branch !== null && <input type="hidden" name="branch" value={place.branch} />}
			{place.prefix !== "" && <input type="hidden" name="prefix" value={place.prefix} />}
			<input
				type="search"
				name="q"
				value={place.q}
				placeholder={place.prefix === "" ? "Search benchmarks and measures" : `Search in ${place.prefix}`}
				aria-label="Search benchmarks and measures"
				class="min-w-0 flex-1"
				maxlength={200}
			/>
			<button type="submit">Search</button>
		</form>
	);
}

/** Every repository with metrics, as the listing's front page shows them. */
function Repositories(props: { glance: Glance[] }) {
	if (props.glance.length === 0)
		return <p class="text-muted">No repository you can read uploaded metrics in the last {DAYS} days.</p>;
	return (
		<ul class="items">
			{props.glance.map((g) => (
				<li>
					<a href={metricsUrl({ repository: g.repository, branch: null, prefix: "", q: "" })} class="font-medium">
						{g.repository}
					</a>
					<div class="mt-1 flex flex-wrap items-center gap-1.5 text-sm text-muted">
						{g.main.toLocaleString("en-US")} series
						{g.others > 0 && `, ${g.others.toLocaleString("en-US")} on other branches`}
						{g.unread > 0 && <Badge tone="danger">{g.unread} unread on the default branch</Badge>}
						{g.unreadOthers > 0 && <Badge tone="warning">{g.unreadOthers} unread on branches</Badge>}
					</div>
				</li>
			))}
		</ul>
	);
}

/** What one metrics page shows, as its route read it. */
export interface MetricsView {
	place: Place;
	page: number;
	/** Every repository with metrics, offered by the repository menu and listed when none is picked. */
	glance: Glance[];
	/** The picked repository's branches, and how many it has, when one is picked. */
	branches: { branches: Branch[]; total: number } | null;
	unread: UnreadRun[];
	/** The page's entries, unless it lists repositories. */
	listing: Listing | null;
}

/** The query a listing's state reads as, for `browse`; null for the front page, which lists repositories. */
export function browsing(place: Place, repositoryId: number | null, page: number): Browse | null {
	if (repositoryId === null && place.q === "") return null;
	return { repositoryId, branch: place.branch, prefix: place.prefix, q: place.q, page };
}

/**
 * The metrics listing: a repository's series by folder of benchmark name, or every match of a search, `PAGE` entries
 * a page, with what went unread above them; without a repository, every repository at a glance.
 */
export function Metrics(props: { view: MetricsView }) {
	const { place, listing, page } = props.view;
	const pages = listing === null ? 0 : Math.ceil(listing.total / PAGE);
	const branchLabel = (b: string | null) => b ?? "Default branch";
	return (
		<>
			<h2>CI metrics</h2>
			<p class="my-0 text-sm text-muted">
				Each repository's <code>kixel-metrics</code> series with a point in the last {DAYS} days.{" "}
				<a href="/factory">← Back to the factory</a>
			</p>
			<div class="flex flex-wrap items-center gap-x-3">
				<Menu
					label="Repository"
					current={place.repository ?? "All"}
					choices={[
						{
							href: metricsUrl({ ...place, repository: null, branch: null, prefix: "" }),
							label: "All repositories",
							current: place.repository === null,
						},
						...props.view.glance.map((g) => ({
							href: metricsUrl({ repository: g.repository, branch: null, prefix: "", q: place.q }),
							label: g.repository,
							count: g.main,
							current: g.repository === place.repository,
						})),
					]}
				/>
				{props.view.branches !== null && props.view.branches.branches.length > 1 && (
					<Menu
						label="Branch"
						current={branchLabel(place.branch)}
						choices={props.view.branches.branches.map((b) => ({
							href: metricsUrl({ ...place, branch: b.branch, prefix: "" }),
							label: (
								<>
									{branchLabel(b.branch)}
									{b.unread > 0 && <span class="text-xs font-normal text-danger-ink"> {b.unread} unread</span>}
								</>
							),
							count: b.series,
							current: b.branch === place.branch,
						}))}
					/>
				)}
			</div>
			{props.view.branches !== null && props.view.branches.total > props.view.branches.branches.length && (
				<p class="meta">
					The branch menu offers the first {props.view.branches.branches.length} of {props.view.branches.total} branches
					by name.
				</p>
			)}
			<Search place={place} />
			<Unread runs={props.view.unread} />
			{place.repository !== null && place.q === "" && <Crumbs place={place} />}
			{listing === null ? (
				<Repositories glance={props.view.glance} />
			) : listing.total === 0 ? (
				<p class="text-muted">
					{place.q === "" ? `No series here has a point in the last ${DAYS} days.` : `No series matches “${place.q}”.`}
				</p>
			) : (
				<>
					<p class="meta tabular-nums">
						{place.q === ""
							? `${listing.total.toLocaleString("en-US")} ${listing.total === 1 ? "entry" : "entries"} here`
							: `${listing.total.toLocaleString("en-US")} series ${listing.total === 1 ? "matches" : "match"}`}
						{pages > 1 && `, ${PAGE} a page`}.
					</p>
					{listing.folders.length > 0 && (
						<ul class="my-3 grid list-none gap-2 ps-0 sm:grid-cols-2 lg:grid-cols-3">
							{listing.folders.map((f) => (
								<li class="my-0">
									<a
										href={metricsUrl({ ...place, prefix: place.prefix + f.folder })}
										class="flex items-center justify-between gap-3 rounded-lg border border-line bg-surface px-3 py-2 no-underline hover:border-line-strong hover:no-underline"
									>
										<span class="min-w-0 font-medium wrap-anywhere text-fg">
											<span aria-hidden="true" class="text-faint">
												▸{" "}
											</span>
											{f.folder}
										</span>
										<span class="flex shrink-0 items-center gap-1.5 text-sm text-muted tabular-nums">
											{f.series.toLocaleString("en-US")}
										</span>
									</a>
								</li>
							))}
						</ul>
					)}
					{listing.series.length > 0 && (
						<SeriesTable
							rows={listing.series}
							prefix={place.q === "" ? place.prefix : ""}
							repositories={place.repository === null}
						/>
					)}
					<Pager path="/factory/metrics" query={placeQuery(place)} page={page} pages={pages} />
				</>
			)}
		</>
	);
}

/** The page of one series: a page of its points, newest first. */
export function Series(props: { series: History; page: number }) {
	const s = props.series;
	const pages = Math.ceil(s.total / POINTS);
	const back = metricsUrl({
		repository: s.repository,
		branch: s.main ? null : s.branch,
		prefix: folderOf(s.benchmark),
		q: "",
	});
	return (
		<>
			<p class="my-0 text-sm text-muted wrap-anywhere">
				<a href={back}>
					← {s.repository}
					{folderOf(s.benchmark) === "" ? "" : ` / ${folderOf(s.benchmark)}`}
				</a>
			</p>
			<h2 class="wrap-anywhere">{s.benchmark}</h2>
			<p>
				{s.measure} ({s.unit}) on {s.branch}
				{s.main ? ", the default branch" : ""}. {s.total.toLocaleString("en-US")} points in all.
			</p>
			<Sparkline values={s.points.map((p) => p.value).reverse()} width={320} />
			<h3>Points{pages > 1 && <span class="font-normal text-muted">, newest first</span>}</h3>
			<Table>
				<thead>
					<tr>
						<th>Value</th>
						<th>Run started (UTC)</th>
						<th>Artifact</th>
					</tr>
				</thead>
				<tbody>
					{s.points.map((p) => (
						<tr>
							<td>
								{shown(p.value)}
								{bounds(p)}
							</td>
							<td class="whitespace-nowrap">
								<a href={p.url}>{new Date(p.at).toISOString().slice(0, 16).replace("T", " ")}</a>
								<div class="text-xs">
									<a href={`${GITHUB}/${s.repository}/commit/${p.commit}`}>{p.commit.slice(0, 9)}</a>
								</div>
							</td>
							<td class="min-w-32 wrap-anywhere">
								{p.artifact}
								<div class="text-xs text-muted">sample {p.sample}</div>
							</td>
						</tr>
					))}
				</tbody>
			</Table>
			{s.testResults.length > 0 && (
				<details>
					<summary>Test failures for these points ({s.testResultsTotal})</summary>
					<Table>
						<thead>
							<tr>
								<th>Test</th>
								<th>Outcome</th>
								<th>Artifact</th>
							</tr>
						</thead>
						<tbody>
							{s.testResults.map((t) => (
								<tr>
									<td class="wrap-anywhere">{t.test}</td>
									<td>{t.passed ? "Passed on retry" : "Failed"}</td>
									<td class="wrap-anywhere">
										<a href={t.url}>{t.artifact}</a>
									</td>
								</tr>
							))}
						</tbody>
					</Table>
					{s.testResultsTotal > s.testResults.length && (
						<p class="text-muted">
							Showing {s.testResults.length} of {s.testResultsTotal} test failures.
						</p>
					)}
				</details>
			)}
			<Pager
				path={`/factory/series/${s.id}`}
				query={{ repository: String(s.repositoryId) }}
				page={props.page}
				pages={pages}
			/>
		</>
	);
}
