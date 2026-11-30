import { SIZES } from "@kixel-ai/quest-core/core";
import type { Child } from "hono/jsx";
import * as cards from "../cards";
import type { Queue } from "../inbox";
import * as inbox from "../inbox";
import { promptPath } from "../slugs";
import type { Item, Past, Query, Tab } from "../triage";
import * as triage from "../triage";
import {
	Badge,
	BUTTON,
	Callout,
	Card,
	type Choice,
	Failure,
	Live,
	Menu,
	Pager,
	Pills,
	RiskBadge,
	SizeBadge,
	Tabs,
	type Tone,
} from "./kit";
import { Markdown, plainText, source } from "./markdown";
import { CardLine, MergeCard, MergingItem, reviewsOutcome } from "./merge-card";

// `/inbox`: a tab per queue and one for history, filters, then one item at a time or a page of rows. Each part that
// changes on its own is a live region, and the focused item's region is named for it, so a new item arriving reshapes
// the page, which offers a reload, rather than swapping a different item in under a half-written answer.

/** Everything the inbox page shows, as its lists read it, before the query cuts it down. */
export interface Data {
	waiting: inbox.Prompt[];
	ready: cards.Card[];
	merging: cards.Merging[];
	skipped: cards.Card[];
	deferred: inbox.Prompt[];
	returned: inbox.Prompt[];
	answered: inbox.Prompt[];
	recorded: inbox.Prompt[];
	problems: inbox.Problem[];
	/** The person's other repositories when the page reads one alone, so the filter can switch to them unread. */
	unread: string[];
}

const LABELS: Record<Tab, string> = {
	merge: "Merge ready",
	decisions: "Decisions",
	actions: "Human actions",
	forks: "Forks",
	history: "History",
};

const PAST_LABELS: Record<Past, string> = {
	skipped: "Skipped",
	deferred: "Deferred",
	returned: "Not recorded",
	answered: "Answered",
	recorded: "Recorded",
};

/** What each queue holds, under its tabs. */
const ABOUT: Record<Queue, string> = {
	merge: "Reviewed, green pull requests, lowest risk first.",
	decisions: "Decisions and questions on your quests and drafts.",
	actions: "Steps only you can take, kept out of the decisions and never taken with every recommendation.",
	forks: "Drafts from forks, whose items are anyone's words, so each is answered on its own.",
};

/** The inbox's address for a query, leaving out what is already the default. */
export function href(query: Partial<Query>): string {
	const search = params(query).toString();
	return search === "" ? "/inbox" : `/inbox?${search}`;
}

/** A query's parameters, as {@link href} spells them. */
function params(query: Partial<Query>): URLSearchParams {
	const params = new URLSearchParams();
	if (query.tab) params.set("tab", query.tab);
	if (query.view === "list") params.set("view", "list");
	if (query.repo) params.set("repo", query.repo);
	if (query.risk) params.set("risk", query.risk);
	if (query.size) params.set("size", query.size);
	if (query.past) params.set("past", query.past);
	if (query.page) params.set("page", String(query.page + 1));
	if (query.item) params.set("item", query.item);
	if (query.item && query.next) params.set("next", query.next);
	if (query.item || query.at) params.set("at", String((query.at ?? 0) + 1));
	if (query.take) params.set("take", "1");
	return params;
}

/** The filters and view a query keeps across tabs. */
function kept(query: Query): Partial<Query> {
	return { view: query.view, repo: query.repo, risk: query.risk, size: query.size };
}

/** A word with its first letter capital, as a menu shows a risk tier. */
const capitalized = (word: string) => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`;

/** Whether a query filters what its tabs hold. */
const filtered = (query: Query) => query.repo !== null || query.risk !== null || query.size !== null;

/** What a prompt is about: its quest's title, or its draft's number and title. */
function named(prompt: inbox.Prompt): string {
	return prompt.pull === null ? prompt.title : `#${prompt.pull} ${prompt.title}`;
}

/** The prompt's quest or draft, as a line above its message. */
function About(props: { prompt: inbox.Prompt }) {
	const { prompt } = props;
	return (
		<>
			{prompt.repository} · <a href={prompt.url}>{named(prompt)}</a>
			{prompt.quest && ` (${prompt.quest})`}
			{prompt.fork && " · from a fork, so only answered on its own"}
		</>
	);
}

/** The pull request carrying a quest's answer into its quest, once one is open. */
function Recording(props: { prompt: inbox.Prompt }) {
	const { prompt } = props;
	if (prompt.decision === null) return null;
	return (
		<>
			{" "}
			in <a href={prompt.decision.url}>#{prompt.decision.number}</a>
		</>
	);
}

/** Where a prompt's links resolve from: its quest's file, or its draft's repository, since a draft's body asked it. */
function written(prompt: inbox.Prompt): string {
	return prompt.pull === null ? prompt.url : source(prompt.repository);
}

/** What explains a prompt, on demand: its draft's summary, and its quest's Goal and Plan, as the index holds them. */
function PromptContext(props: { prompt: inbox.Prompt }) {
	const { prompt } = props;
	const { summary, quest, goal, plan } = prompt.context;
	const heading = "mt-3 mb-1 text-xs font-semibold tracking-wide text-muted uppercase";
	return (
		<details data-key="e" class="mt-3 rounded-lg border border-line bg-sunken px-3.5 py-2.5 text-sm open:pb-3.5">
			<summary class="font-medium text-fg">Explain it first</summary>
			{prompt.pull !== null && (
				<>
					<h5 class={heading}>Pull request</h5>
					{summary ? (
						<Markdown class="message" text={summary} base={written(prompt)} />
					) : (
						<p class="text-muted">Its body has no summary.</p>
					)}
				</>
			)}
			{quest && prompt.quest ? (
				<>
					<h5 class={heading}>
						Quest{" "}
						<a class="font-mono tracking-normal normal-case" href={quest}>
							{prompt.quest}
						</a>
					</h5>
					{goal ? <Markdown class="message" text={goal} base={quest} /> : <p class="text-muted">It has no Goal.</p>}
					{plan && (
						<>
							<h5 class={heading}>Plan</h5>
							<Markdown class="message" text={plan} base={quest} />
						</>
					)}
				</>
			) : (
				<p class="text-muted">Its branch claims no quest, so there is no Goal or Plan to show.</p>
			)}
		</details>
	);
}

/** How long a prompt may be deferred, as the form offers it. */
function DeferFor() {
	return (
		<select name="days" aria-label="Defer for" class="w-auto">
			{inbox.DEFER_DAYS.map((days) => (
				<option value={days}>{days === 1 ? "for a day" : `for ${days} days`}</option>
			))}
		</select>
	);
}

/** The id of a prompt's answer form, which the deck's bar submits too. */
const formId = (prompt: inbox.Prompt) => `answer-${prompt.repositoryId}-${prompt.id}`;

/**
 * A waiting prompt: what it is about, its question, and what answers it: a decision's choices, the recommended one
 * marked, an action's report of how it went, or for prose only the person's own words, which any kind also takes.
 * Any kind can be deferred, which hides it from the person until then or until its item changes. The first nine
 * choices answer to their number key in the deck.
 */
export function PromptCard(props: { prompt: inbox.Prompt; permalink?: boolean }) {
	const { prompt } = props;
	const action = prompt.kind === "action";
	// A fork's author wrote its `(Recommended)`, so it marks nothing as the choice to take.
	const marked = (option: inbox.Option) => option.recommended && !prompt.fork;
	return (
		<Card id={triage.key({ type: "prompt", prompt })}>
			<div class="flex flex-wrap items-center gap-1.5">
				<KindBadge prompt={prompt} />
				{prompt.size && <SizeBadge size={prompt.size} />}
				{prompt.risk && <RiskBadge tier={prompt.risk} />}
			</div>
			<p class="meta mt-2">
				<About prompt={prompt} />
				{props.permalink !== false && (
					<>
						{" "}
						· <a href={promptPath(prompt.repositoryId, prompt.id)}>Prompt link</a>
					</>
				)}
			</p>
			<Markdown class="message my-2" text={inbox.question(prompt)} base={written(prompt)} />
			{prompt.returned && <Callout tone="warning">{prompt.returned}</Callout>}
			<form id={formId(prompt)} method="post" action={`/inbox/${prompt.repositoryId}/${prompt.id}`}>
				{/* What a deferral is of, so a page left open never defers what the item has since become. */}
				<input type="hidden" name="kind" value={prompt.kind} />
				{prompt.options.length > 0 && (
					<div class="my-3 flex flex-wrap gap-2">
						{prompt.options.map((option, i) => (
							<button
								type="submit"
								name="choice"
								value={option.label}
								// A column, so a long description wraps under its label instead of squeezing beside it.
								class={`max-w-full flex-col items-start gap-0.5 py-1.5 text-left ${marked(option) || (action && i === 0) ? BUTTON.primary : ""}`}
								data-key={i < 9 ? String(i + 1) : undefined}
								// Dropping a wait removes its item for good, so a stray tap asks first.
								data-confirm={
									action && option.label === inbox.DROP
										? "Drop this wait? Its item is removed as no longer needed, in your name."
										: undefined
								}
							>
								<span class="inline-flex flex-wrap items-center gap-2">
									{i < 9 && <kbd class="text-xs font-normal opacity-60 max-sm:hidden">{i + 1}</kbd>}
									{option.label}
									{marked(option) && <Badge tone="success">Recommended</Badge>}
								</span>
								{option.description && <span class="block text-xs font-normal opacity-80">{option.description}</span>}
							</button>
						))}
					</div>
				)}
				<textarea
					name="text"
					rows={action ? 2 : 3}
					maxlength={inbox.TEXT_LIMIT}
					aria-label={action ? "A note on how it went" : "Answer in your own words"}
					placeholder={
						action
							? "Optional note"
							: prompt.options.length > 0
								? "Or answer in your own words"
								: "Answer in your own words"
					}
				/>
				<div class="mt-2 flex flex-wrap items-center gap-2">
					<button type="submit">{action ? "Send note" : "Answer"}</button>
					<span class="ml-auto flex flex-wrap items-center gap-2">
						<DeferFor />
						<button type="submit" formaction={`/inbox/${prompt.repositoryId}/${prompt.id}/defer`} class={BUTTON.ghost}>
							{action ? "Not at my PC (defer)" : "Defer"}
						</button>
					</span>
				</div>
			</form>
			<PromptContext prompt={prompt} />
		</Card>
	);
}

const KINDS: Record<inbox.Kind, { label: string; tone: Tone }> = {
	decision: { label: "Decision", tone: "info" },
	prose: { label: "Question", tone: "neutral" },
	action: { label: "Action", tone: "warning" },
};

/** What a prompt asks for, as a badge: a fork's draft whatever it asks, else its kind. */
function KindBadge(props: { prompt: inbox.Prompt }) {
	const { prompt } = props;
	if (prompt.fork) return <Badge tone="neutral">Fork</Badge>;
	const kind = KINDS[prompt.kind];
	return <Badge tone={kind.tone}>{kind.label}</Badge>;
}

/** What taking every recommendation answers, shown for confirmation before anything is sent. */
function TakeEvery(props: { taking: { prompt: inbox.Prompt; choice: string }[]; cancel: string }) {
	const { taking } = props;
	return (
		<Card tone="info">
			<form method="post" action="/inbox/recommended">
				<h3 class="mt-0">Take every recommendation ({taking.length})</h3>
				<p class="meta">Each of these decisions is answered with the choice its list recommends:</p>
				<ul class="items">
					{taking.map(({ prompt, choice }) => (
						<li>
							<input type="hidden" name="take" value={`${prompt.repositoryId}:${prompt.id}:${choice}`} />
							{prompt.repository} · {named(prompt)}:{" "}
							<Markdown inline text={inbox.question(prompt)} base={written(prompt)} /> → <strong>{choice}</strong>
						</li>
					))}
				</ul>
				<div class="mt-3 flex flex-wrap items-center gap-2">
					<button type="submit" class={BUTTON.primary}>
						Answer these {taking.length}
					</button>
					<a href={props.cancel}>Cancel</a>
				</div>
			</form>
		</Card>
	);
}

/** Every problem in one banner, folded: per repository, each message once with how often it came. */
function Problems(props: { problems: inbox.Problem[] }) {
	const grouped = triage.group(props.problems);
	if (grouped.total === 0) return null;
	const n = grouped.repositories.length;
	const tone = grouped.failing ? "danger" : "warning";
	const soft =
		tone === "danger"
			? "border-danger-line bg-danger-soft text-danger-ink"
			: "border-warning-line bg-warning-soft text-warning-ink";
	return (
		<details class={`my-3 rounded-lg border px-3.5 py-2.5 text-sm wrap-anywhere ${soft}`}>
			<summary class="font-semibold">
				{n === 1 ? "1 repository has" : `${n} repositories have`}{" "}
				{grouped.total === 1 ? "1 problem" : `${grouped.total} problems`}, so some items may be late or out of order
				<span class="font-normal opacity-80"> · inspect</span>
			</summary>
			<div class="text-fg">
				{grouped.repositories.map((repo) => (
					<section class="mt-3">
						<h4 class="my-1 text-sm font-semibold">{repo.repository}</h4>
						<ul class="my-0 ps-5">
							{repo.lines.map((line) => (
								<li class="my-1">
									{line.text}
									{line.detail !== null &&
										(line.tone === "danger" ? (
											<div class="mt-1 text-muted">
												<Failure error={line.detail} />
											</div>
										) : (
											<details class="mt-1 text-xs">
												<summary class="text-muted">Findings</summary>
												<pre class="problem my-1 max-h-48 overflow-auto whitespace-pre-wrap">{line.detail}</pre>
											</details>
										))}
								</li>
							))}
						</ul>
					</section>
				))}
			</div>
		</details>
	);
}

/** One row of a list: what an item is in badges and one line, opening it in the deck. */
function Row(props: { item: Item; open: string }) {
	const { item } = props;
	if (item.type === "card") {
		const { card } = item;
		const outcome = reviewsOutcome(card);
		const asked = cards.asked(card).length;
		return (
			<li data-item={triage.key(item)} class="my-0 flex min-w-0 flex-col gap-1 px-3 py-2.5">
				<span class="flex flex-wrap items-center gap-1.5">
					{card.size ? <SizeBadge size={card.size} /> : <Badge tone="neutral">Unsized</Badge>}
					<RiskBadge tier={card.risk?.tier ?? null} />
					{outcome !== null && (
						<Badge tone={outcome === "passing" ? "success" : outcome === "attention" ? "warning" : "danger"}>
							{outcome === "passing" ? "Reviews pass" : outcome === "attention" ? "Findings to read" : "Review failing"}
						</Badge>
					)}
					{asked > 0 && <Badge tone="accent">{asked === 1 ? "1 follow-up" : `${asked} follow-ups`}</Badge>}
					{card.fork && <Badge tone="neutral">fork</Badge>}
					<span class="min-w-0 truncate text-xs text-muted">{card.repository}</span>
				</span>
				<a href={props.open} class="min-w-0 truncate font-medium">{`#${card.number} ${card.title}`}</a>
			</li>
		);
	}
	const { prompt } = item;
	return (
		<li data-item={triage.key(item)} class="my-0 flex min-w-0 flex-col gap-1 px-3 py-2.5">
			<span class="flex flex-wrap items-center gap-1.5">
				<KindBadge prompt={prompt} />
				{prompt.size && <SizeBadge size={prompt.size} />}
				{prompt.risk && <RiskBadge tier={prompt.risk} />}
				<span class="min-w-0 truncate text-xs text-muted">
					{prompt.repository} · {named(prompt)}
				</span>
			</span>
			{/* Plain text, since a link in the question would end the row's own link early. */}
			<a href={props.open} class="block min-w-0 truncate font-medium">
				{plainText(inbox.question(prompt)) || named(prompt)}
			</a>
		</li>
	);
}

/** The deck's bar: where it stands, the way back and on, and the item's leading tap, kept in reach of a thumb. */
function DeckBar(props: { items: Item[]; at: number; query: Query }) {
	const { items, at, query } = props;
	const item = items[at];
	if (!item) return null;
	const to = (i: number) => items[i] && href({ ...query, ...triage.place(items, i), page: 0, take: false });
	const prev = to(at - 1);
	const next = to(at + 1);
	const nav =
		"inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border border-line-strong bg-surface px-3 text-sm no-underline hover:no-underline sm:min-h-9";
	const off = `${nav} pointer-events-none opacity-40`;
	const card = item.type === "card" ? item.card : null;
	const prompt = item.type === "prompt" ? item.prompt : null;
	const pick = prompt && inbox.recommended(prompt);
	return (
		// Where the page stands now, which the page script puts in the address bar, so an action taken here returns to the
		// item after it as the deck shows it, even after a live update moved things.
		<div
			data-here={to(at)}
			class="sticky bottom-0 z-10 -mx-4 flex flex-wrap items-center gap-2 border-t border-line bg-canvas/95 px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur sm:mx-0 sm:rounded-xl sm:border sm:pb-2"
		>
			{prev ? (
				<a href={prev} rel="prev" data-key="k" class={nav} aria-label="Previous">
					‹<span class="max-sm:hidden">&nbsp;Prev</span>
				</a>
			) : (
				<span class={off} aria-hidden="true">
					‹
				</span>
			)}
			<span class="text-sm text-muted tabular-nums">
				{at + 1} of {items.length}
			</span>
			{next ? (
				// A prompt has no Skip of its own: moving on leaves it waiting.
				<a href={next} rel="next" data-key={card ? "j" : "j s"} class={nav} aria-label="Next">
					<span class="max-sm:hidden">Next&nbsp;</span>›
				</a>
			) : (
				<span class={off} aria-hidden="true">
					›
				</span>
			)}
			<span class="ms-auto flex flex-wrap items-center gap-2">
				{card && (
					<form method="post" action={`/inbox/pulls/${card.repositoryId}/${card.number}/skip`}>
						<input type="hidden" name="head" value={card.head} />
						<button type="submit" data-key="s">
							Skip
						</button>
					</form>
				)}
				{card && !cards.blocked(card) && (
					<button type="submit" form={`merge-${card.repositoryId}-${card.number}`} data-key="m" class={BUTTON.primary}>
						Merge
					</button>
				)}
				{prompt && pick?.choice && (
					<button
						type="submit"
						form={formId(prompt)}
						name="choice"
						value={pick.choice}
						class={`max-w-48 truncate ${BUTTON.primary}`}
						title={pick.choice}
					>
						{pick.choice}
					</button>
				)}
			</span>
		</div>
	);
}

/** One item at a time, with where it stands and the keys a desktop has for it. */
function Deck(props: { items: Item[]; query: Query }) {
	const { items, query } = props;
	const at = triage.focus(items, query);
	const item = at === null ? undefined : items[at];
	if (at === null || item === undefined) return null;
	const merge = item.type === "card";
	// The item and its bar are one region, so the bar's taps always act on the item shown above them, and the bar
	// sticks for as long as the item scrolls by.
	return (
		<div data-deck>
			<Live id={`inbox-item-${triage.key(item)}`}>
				{item.type === "card" ? <MergeCard card={item.card} /> : <PromptCard prompt={item.prompt} />}
				<DeckBar items={items} at={at} query={query} />
			</Live>
			<p class="meta mt-2 max-sm:hidden">
				Keys: <kbd>j</kbd>/<kbd>k</kbd> next/previous · {merge ? <kbd>m</kbd> : <kbd>1</kbd>}
				{merge ? " merge" : "–9 choose"} · <kbd>s</kbd> skip · <kbd>e</kbd> explain
			</p>
		</div>
	);
}

/** A page of rows, each opening its item in the deck. */
function List(props: { items: Item[]; query: Query }) {
	const { items, query } = props;
	const paged = triage.paginate(items, query.page);
	return (
		<Live id="inbox-list">
			<ol class="my-3 list-none divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface ps-0">
				{paged.rows.map((item, i) => (
					<Row
						item={item}
						open={href({ ...query, ...triage.place(items, paged.offset + i), view: "focus", page: 0 })}
					/>
				))}
			</ol>
			<Pager
				path="/inbox"
				query={Object.fromEntries(params({ ...query, page: 0 }))}
				page={paged.page}
				pages={paged.pages}
			/>
		</Live>
	);
}

/** One part of the history, a page at a time, with what each row offers. */
function History(props: { data: Data; query: Query; keep: (item: Item) => boolean }) {
	const { data, query, keep } = props;
	const prompts = (list: inbox.Prompt[]) => list.filter((prompt) => keep({ type: "prompt", prompt }));
	const lists = {
		skipped: data.skipped.filter((card) => keep({ type: "card", card })),
		deferred: prompts(data.deferred),
		returned: prompts(data.returned),
		answered: prompts(data.answered),
		recorded: prompts(data.recorded),
	};
	const past = query.past ?? triage.PASTS.find((p) => lists[p].length > 0) ?? "skipped";
	const pills: Choice[] = triage.PASTS.map((p) => ({
		href: href({ ...kept(query), tab: "history", past: p }),
		label: PAST_LABELS[p],
		count: lists[p].length,
		current: p === past,
	}));
	const pager = (pages: { page: number; pages: number }) => (
		<Pager
			path="/inbox"
			query={Object.fromEntries(params({ ...kept(query), tab: "history", past }))}
			page={pages.page}
			pages={pages.pages}
		/>
	);
	let body: Child;
	if (past === "skipped") {
		const paged = triage.paginate(lists.skipped, query.page);
		body = (
			<>
				<ul class="items">
					{paged.rows.map((card) => (
						<li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
							<span class="min-w-0">
								<CardLine card={card} />, skipped{card.skipped?.by && ` by ${card.skipped.by}`}
							</span>
							<form method="post" action={`/inbox/pulls/${card.repositoryId}/${card.number}/lift`}>
								<button type="submit">Lift</button>
							</form>
						</li>
					))}
				</ul>
				{pager(paged)}
			</>
		);
	} else if (past === "deferred") {
		const paged = triage.paginate(lists.deferred, query.page);
		body = (
			<>
				<p class="meta">Hidden from you until the time you chose, or until the item changes.</p>
				<ul class="items">
					{paged.rows.map((prompt) => (
						<li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
							<span class="min-w-0">
								<About prompt={prompt} />: <Markdown inline text={inbox.question(prompt)} base={written(prompt)} />
							</span>
							<form method="post" action={`/inbox/${prompt.repositoryId}/${prompt.id}/undefer`}>
								<button type="submit">Bring back</button>
							</form>
						</li>
					))}
				</ul>
				{pager(paged)}
			</>
		);
	} else if (past === "returned") {
		const paged = triage.paginate(lists.returned, query.page);
		body = (
			<>
				{paged.rows.map((prompt) => (
					<Card tone="warning">
						<p class="meta">
							<About prompt={prompt} />
						</p>
						<Markdown text={inbox.question(prompt)} base={written(prompt)} />
						<p>
							<strong>{inbox.describe(prompt.answer)}</strong>
						</p>
						<p class="problem">Not recorded: {prompt.returned}</p>
						<form method="post" action={`/inbox/${prompt.repositoryId}/${prompt.id}/dismiss`}>
							<button type="submit">Dismiss</button>
						</form>
					</Card>
				))}
				{pager(paged)}
			</>
		);
	} else {
		const paged = triage.paginate(lists[past], query.page);
		body = (
			<>
				{past === "answered" && (
					<p class="meta">
						Still in its quest or draft until the answer is recorded there. A quest's answers travel in one pull request
						a few minutes after your last answer, which lands once its checks pass.
					</p>
				)}
				<ul class="items">
					{paged.rows.map((prompt) => (
						<li>
							<About prompt={prompt} />: <Markdown inline text={inbox.question(prompt)} base={written(prompt)} />{" "}
							<strong>{inbox.describe(prompt.answer)}</strong>
							<Recording prompt={prompt} />
						</li>
					))}
				</ul>
				{pager(paged)}
			</>
		);
	}
	return (
		<Live id="inbox-history">
			<Pills label="History" pills={pills} />
			{lists[past].length === 0 ? <p class="text-muted">Nothing {PAST_LABELS[past].toLowerCase()}.</p> : body}
		</Live>
	);
}

/** The filters as dropdowns, each counting what the tab holds under the others, and a way to clear them. */
function Filters(props: { items: Item[]; unread: string[]; query: Query }) {
	const { items, query } = props;
	const base = { ...kept(query), tab: query.tab, past: query.past };
	const count = (pass: (item: Item) => boolean) => items.filter(pass).length;
	const unread = new Set(props.unread);
	const repos = [...new Set([...items.map(triage.repository), ...unread])].sort((a, b) =>
		a.localeCompare(b, "en", { sensitivity: "base" }),
	);
	// The one the query picked stays a choice when nothing of it is left, so the menu still says what is picked.
	if (query.repo !== null && !repos.includes(query.repo)) repos.unshift(query.repo);
	const inRepo = (item: Item) => query.repo === null || triage.repository(item) === query.repo;
	const atRisk = (item: Item) => query.risk === null || triage.risk(item) === query.risk;
	const sized = (item: Item) => query.size === null || triage.size(item) === query.size;
	return (
		<div class="flex flex-wrap items-center gap-x-2">
			<Menu
				label="Repository"
				current={query.repo ?? "All"}
				choices={[
					{ href: href({ ...base, repo: null }), label: "All", current: query.repo === null },
					...repos.map((repo) => ({
						href: href({ ...base, repo }),
						label: repo,
						// One the page did not read has no count it could show.
						count: unread.has(repo) ? undefined : count((i) => triage.repository(i) === repo && atRisk(i) && sized(i)),
						current: repo === query.repo,
					})),
				]}
			/>
			<Menu
				label="Risk"
				current={query.risk === null ? "Any" : capitalized(query.risk)}
				choices={[
					{ href: href({ ...base, risk: null }), label: "Any", current: query.risk === null },
					...triage.RISKS.map((risk) => ({
						href: href({ ...base, risk }),
						label: capitalized(risk),
						count: count((i) => triage.risk(i) === risk && inRepo(i) && sized(i)),
						current: risk === query.risk,
					})),
				]}
			/>
			<Menu
				label="Size"
				current={query.size ?? "Any"}
				choices={[
					{ href: href({ ...base, size: null }), label: "Any", current: query.size === null },
					...SIZES.map((size) => ({
						href: href({ ...base, size }),
						label: size,
						count: count((i) => triage.size(i) === size && inRepo(i) && atRisk(i)),
						current: size === query.size,
					})),
				]}
			/>
			{filtered(query) && (
				<a href={href({ tab: query.tab, view: query.view, past: query.past })} class="text-sm">
					Clear filters
				</a>
			)}
		</div>
	);
}

/**
 * The inbox: its problems in one folded banner, a tab per queue counting what it holds under the filters, then the
 * tab's items one at a time or a page of rows, or a part of the history.
 */
export function Inbox(props: { data: Data; query: Query; now: number }) {
	const { data, now } = props;
	const keep = (item: Item) => triage.matches(item, props.query);
	const all = triage.partition(data.ready, data.waiting);
	const queues = Object.fromEntries(inbox.QUEUES.map((q) => [q, all[q].filter(keep)] as const)) as Record<
		Queue,
		Item[]
	>;
	const counts = Object.fromEntries(inbox.QUEUES.map((q) => [q, queues[q].length])) as Record<Queue, number>;
	const merging = data.merging.filter((m) => props.query.repo === null || m.repository === props.query.repo);
	const tab = props.query.tab ?? triage.opening(queues, props.query.item);
	const query: Query = { ...props.query, tab };
	const tabs: Choice[] = triage.TABS.map((t) => ({
		href: href({ ...kept(query), tab: t }),
		label: LABELS[t],
		count: t === "history" ? undefined : counts[t],
		current: t === tab,
	}));
	const views: Choice[] = triage.VIEWS.map((v) => ({
		href: href({ ...query, view: v, page: 0, item: null, next: null, at: 0, take: false }),
		label: v === "focus" ? "Focus" : "List",
		current: v === query.view,
	}));
	const items = tab === "history" ? [] : queues[tab];
	const taking =
		tab === "decisions"
			? items.flatMap((item) => {
					const choice = item.type === "prompt" ? inbox.recommended(item.prompt)?.choice : undefined;
					return item.type === "prompt" && choice ? [{ prompt: item.prompt, choice }] : [];
				})
			: [];
	// The filters choose from what the tab holds before they apply; the history's every part.
	const filterable: Item[] =
		tab === "history"
			? [
					...data.skipped.map((card) => ({ type: "card" as const, card })),
					...[data.deferred, data.returned, data.answered, data.recorded].flatMap((list) =>
						list.map((prompt) => ({ type: "prompt" as const, prompt })),
					),
				]
			: all[tab];
	return (
		<>
			<h2>Inbox</h2>
			<Live id="inbox-problems">
				<Problems problems={data.problems} />
			</Live>
			<Live id="inbox-controls">
				<Tabs label="Queues" tabs={tabs} />
				<div class="flex flex-wrap items-center justify-between gap-x-4">
					<Filters items={filterable} unread={data.unread} query={query} />
					{tab !== "history" && items.length > 0 && <Pills label="View" pills={views} />}
				</div>
			</Live>
			{tab === "history" ? (
				<History data={data} query={query} keep={keep} />
			) : (
				<>
					<p class="meta my-2">{ABOUT[tab]}</p>
					{/* Its own region, there even while empty, so a merge GitHub finishes leaves the list as it goes. */}
					{tab === "merge" && (
						<Live id="inbox-merging">
							{merging.length > 0 && (
								<>
									<h3>Merging</h3>
									<ul class="items">
										{merging.map((m) => (
											<MergingItem merging={m} now={now} />
										))}
									</ul>
								</>
							)}
						</Live>
					)}
					{query.take ? (
						<TakeEvery taking={taking} cancel={href({ ...query, take: false })} />
					) : (
						<>
							{taking.length > 0 && (
								<p class="my-3">
									<a
										href={href({ ...query, take: true, item: null, next: null, at: 0, page: 0 })}
										class="inline-flex min-h-9 items-center rounded-md border border-line-strong bg-surface px-3 text-sm no-underline hover:no-underline"
									>
										Take every recommendation ({taking.length})…
									</a>
								</p>
							)}
							{items.length === 0 ? (
								<Live id="inbox-empty">
									<Callout
										tone="success"
										title={
											filtered(query)
												? `Nothing in ${LABELS[tab]} matches these filters.`
												: inbox.QUEUES.every((q) => counts[q] === 0)
													? "Nothing waits on you."
													: `Nothing in ${LABELS[tab]}.`
										}
									/>
								</Live>
							) : query.view === "focus" ? (
								<Deck items={items} query={query} />
							) : (
								<List items={items} query={query} />
							)}
						</>
					)}
				</>
			)}
		</>
	);
}
