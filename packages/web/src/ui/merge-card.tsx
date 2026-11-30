import type { Child } from "hono/jsx";
import * as cards from "../cards";
import { ago } from "../dashboard";
import { GITHUB } from "../github";
import { question, TEXT_LIMIT } from "../inbox";
import type { LocalReview } from "../review";
import { besidePosted, type ShownRound, seatName, tallied } from "../rounds";
import {
	Badge,
	BUTTON,
	Callout,
	Card,
	type Outcome,
	ReviewBadge,
	RiskBadge,
	reviewOutcome,
	riskTone,
	SizeBadge,
	type Tone,
} from "./kit";
import { Markdown, source } from "./markdown";

// A merge card puts what a tap decides on first, each part in the color of how it stands: size, risk, reviews, and the
// follow-ups the tap answers. What explains them sits behind "Explain it first", and nothing on it is a code diff.

const CHANGE: Record<cards.Change, { label: string; tone: Tone }> = {
	new: { label: "new quest", tone: "accent" },
	edit: { label: "edits a quest", tone: "info" },
	same: { label: "unchanged here", tone: "neutral" },
};

/** A commit, linking its page on GitHub. */
function Commit(props: { repository: string; commit: string }) {
	return (
		<a class="font-mono" href={`${GITHUB}/${props.repository}/commit/${props.commit}`}>
			{props.commit.slice(0, 7)}
		</a>
	);
}

/** The pull request a card or a merge intent is for, as one line. */
function PullLine(props: { repository: string; number: number; title: string; url: string; shortUrl?: string }) {
	return (
		<>
			{props.repository} · <a href={props.shortUrl ?? props.url}>{`#${props.number} ${props.title}`}</a>
		</>
	);
}

/** A card's pull request as one line, with its author, head, and whether it is from a fork, as a skipped card lists it. */
export function CardLine(props: { card: cards.Card }) {
	const { card } = props;
	return (
		<>
			<PullLine {...card} />
			{card.author && ` by ${card.author}`}, at <Commit repository={card.repository} commit={card.head} />
			{card.fork && " · from a fork"}
		</>
	);
}

/**
 * How a card's reviews come out together: the worst of its reviewers', or null when none reviewed it. Only GitHub's
 * reviews can pass it; the body's tallies, which its author can edit, may only worsen it.
 */
export function reviewsOutcome(card: Pick<cards.Card, "reviews" | "localReviews" | "rounds">): Outcome | null {
	const outcomes = [
		...card.reviews.map((r) => reviewOutcome(r.state)),
		...card.localReviews.filter((r) => !r.shadow && localOutcome(r) !== "passing").map(localOutcome),
		// A refuted finding is worth a look, as is one each seat's latest round left open, which the maintainer accepted.
		...card.rounds
			.filter((r, i) => {
				if (r.seat === "shadow") return false;
				const latest = !card.rounds
					.slice(i + 1)
					.some((later) => seatName(later) === seatName(r) && later.seat === r.seat);
				const t = tallied(r);
				return t.refuted > 0 || (latest && t.open > 0);
			})
			.map((): Outcome => "attention"),
	].filter((outcome) => outcome !== null);
	if (outcomes.length === 0) return null;
	for (const worst of ["failing", "attention"] as const) if (outcomes.includes(worst)) return worst;
	return "passing";
}

/** A local reviewer's outcome: findings still open, or ones the author refuted, are worth a look. */
function localOutcome(review: LocalReview): Outcome {
	const refuted = review.refuted ?? 0;
	return review.findings - review.fixed - refuted > 0 || refuted > 0 ? "attention" : "passing";
}

const OUTCOME: Record<Outcome, { label: string; tone: Tone }> = {
	passing: { label: "Reviews pass", tone: "success" },
	attention: { label: "Reviews: worth a look", tone: "warning" },
	failing: { label: "Changes requested", tone: "danger" },
	missing: { label: "Review missing", tone: "danger" },
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One local reviewer's tally, as a line. */
function tally(review: LocalReview): string {
	const rounds = review.rounds ? `${plural(review.rounds, "round")}, ` : "";
	if (review.findings === 0) return `${rounds}no findings`;
	return `${rounds}${plural(review.findings, "finding")}: ${review.fixed} fixed, ${review.refuted ?? 0} refuted`;
}

/** A score's tone, by the scale `quest review` gives every reviewer: 10 lands as is, 7 to 9 after its findings are
 * fixed, 4 to 6 needs rework, and 0 to 3 is the wrong approach. */
function scoreTone(score: number): Tone {
	return score === 10 ? "success" : score >= 7 ? "info" : score >= 4 ? "warning" : "danger";
}

const SCORE_LABELS: [number, string][] = [
	[10, "lands as is"],
	[7, "lands once its findings are fixed"],
	[4, "needs rework"],
	[0, "the wrong approach"],
];

/** What a score says on the scale `scoreTone` colors. */
const scoreLabel = (score: number) => SCORE_LABELS.find(([at]) => score >= at)?.[1] ?? "";

/** A posted round's findings and how they settled, as a line. */
function settled(round: ShownRound): string {
	if (round.findings.length === 0) return "no findings";
	const t = tallied(round);
	const parts = [`${t.fixed} fixed`, `${t.refuted} refuted`];
	if (t.deferred > 0) parts.push(`${t.deferred} deferred`);
	return `${plural(round.findings.length, "finding")}: ${parts.join(", ")}`;
}

/** How a finding's severity and outcome are colored. */
const SEVERITY_TONES: Record<string, Tone> = { high: "danger", medium: "warning", low: "neutral" };
const OUTCOME_TONES: Record<string, Tone> = { fixed: "success", refuted: "info", deferred: "neutral" };

/** A posted round's findings, one line each, with where it is and how it settled. */
function Findings(props: { round: ShownRound }) {
	return (
		<ul class="my-1 list-none ps-4 text-sm">
			{props.round.findings.map((f) => (
				<li>
					<Badge tone={SEVERITY_TONES[f.severity] ?? "neutral"}>{f.severity}</Badge>{" "}
					<Badge tone={OUTCOME_TONES[f.outcome] ?? "warning"}>{f.outcome === "uncertain" ? "open" : f.outcome}</Badge>{" "}
					{f.title} <code class="text-muted break-all">{f.start === null ? f.path : `${f.path}:${f.start}`}</code>
				</li>
			))}
		</ul>
	);
}

/** A score as a badge in its band's tone, beside what follows it. */
function Score(props: { score: number | null | undefined }) {
	if (typeof props.score !== "number") return null;
	return (
		<>
			<Badge tone={scoreTone(props.score)} title={scoreLabel(props.score)}>
				{`${props.score}/10`}
			</Badge>{" "}
		</>
	);
}

/** A line, with its rationale and anything `more` holds on demand. */
function Explained(props: {
	line: Child;
	score: number | null | undefined;
	rationale: string | null | undefined;
	muted: boolean;
	more?: Child;
}) {
	return (
		<li class={props.muted ? "text-muted" : undefined}>
			{props.rationale || props.more ? (
				<details>
					<summary class="cursor-pointer">{props.line}</summary>
					{props.rationale && (
						<p class="my-1 ps-4 text-muted">
							{scoreLabel(props.score ?? 0)}: {props.rationale}
						</p>
					)}
					{props.more}
				</details>
			) : (
				props.line
			)}
		</li>
	);
}

/**
 * A PR's local review: each round a writer posted, in order, with its seat, score, and findings; then the reviewers its
 * body's `## Review` record names, each with its tally of rounds and findings and, for one in the latest round no post
 * repeats, its score. Every score has its rationale on demand. Nothing when there is neither.
 */
export function LocalReviewers(props: { reviews: LocalReview[]; rounds?: ShownRound[] }) {
	const rounds = props.rounds ?? [];
	const reviews = besidePosted(props.reviews, rounds);
	if (reviews.length === 0 && rounds.length === 0) return null;
	return (
		<div class="my-1">
			{rounds.length > 0 && (
				<ol class="my-1 list-none ps-0">
					{rounds.map((round) => (
						<Explained
							muted={round.seat === "shadow"}
							score={round.score}
							rationale={round.rationale}
							more={round.findings.length > 0 ? <Findings round={round} /> : undefined}
							line={
								<>
									<Score score={round.score} />
									<span class="font-medium">{seatName(round)}</span>
									{round.seat === "shadow" && " (shadow, gates nothing)"}
									{`, round ${round.round}: ${settled(round)}`}
								</>
							}
						/>
					))}
				</ol>
			)}
			{reviews.length > 0 && (
				<>
					{/* The record is the author's text, which they can edit, so it reads as their claim. */}
					<p class="my-0 text-muted text-sm">As the PR body's review record states:</p>
					{/* No PR-wide round count: the record tallies each reviewer's own rounds, which a shadow or a second vendor
					shares and a reviewer passed over for quota splits, so no sum or maximum of them is the PR's. */}
					<ul class="my-1 list-none ps-0">
						{reviews.map((review) => (
							<Explained
								muted={review.shadow}
								score={review.score}
								rationale={review.rationale}
								line={
									<>
										<Score score={review.score} />
										<span class="font-medium">{review.seat}</span>
										{review.shadow && " (shadow, gates nothing)"}: {tally(review)}
									</>
								}
							/>
						))}
					</ul>
				</>
			)}
		</div>
	);
}

/** How Merge will land the card, as the index last read its base; the tap reads the base's rules again. */
function landing(card: cards.Card): string {
	if (card.landing.kind === "unread")
		return `${card.base}'s rules are not read yet, so Merge reads them first, then pins this head where the queue's gate holds ${card.base}, or merges it directly.`;
	if (card.landing.kind === "direct")
		return `As last read, no queue gates ${card.base}, so Merge merges this head directly once GitHub allows and it holds ${card.base}'s tip, and never a later push.`;
	return card.landing.error
		? `As last read, ${card.base} requires the queue's gate, so Merge pins this head for the queue, which lands it once it runs again.`
		: `As last read, ${card.base} requires the queue's gate, so Merge pins this head for the queue.`;
}

/**
 * A merge card: a header of badges that scans by color, the pull request in its own words, its risk, reviews, and the
 * follow-ups a tap answers each in a section of its tone, the context behind "Explain it first", and the taps. A tap
 * names the head it was shown, so a new head refuses it; Delete asks first, since it closes the pull request.
 */
export function MergeCard(props: { card: cards.Card }) {
	const { card } = props;
	const asked = cards.asked(card);
	const blocked = cards.blocked(card);
	const action = `/inbox/pulls/${card.repositoryId}/${card.number}`;
	const form = `merge-${card.repositoryId}-${card.number}`;
	const from = source(card.repository, card.head);
	const tier = card.risk?.tier ?? null;
	const outcome = reviewsOutcome(card);
	const reviewed = card.reviewed;
	const queueError = card.landing.kind === "queue" ? card.landing.error : null;
	return (
		<Card id={`pull-${card.repositoryId}-${card.number}`} tone={riskTone(tier)}>
			<div class="flex flex-wrap items-center gap-1.5">
				{card.size ? (
					<SizeBadge size={card.size} />
				) : (
					<Badge tone="neutral" title="No size recorded">
						Unsized
					</Badge>
				)}
				<RiskBadge tier={tier} />
				<Badge tone={outcome === null ? (reviewed ? "success" : "neutral") : OUTCOME[outcome].tone}>
					{outcome === null ? (reviewed ? "Review attested" : "No reviews") : OUTCOME[outcome].label}
				</Badge>
				{asked.length > 0 && <Badge tone="accent">{plural(asked.length, "follow-up")}</Badge>}
				{card.fork && <Badge tone="neutral">fork</Badge>}
				{queueError && (
					<Badge tone="warning" title={queueError}>
						Queue error
					</Badge>
				)}
			</div>
			<h4 class="mt-3 mb-0.5 text-base font-semibold text-fg">
				<a href={card.shortUrl ?? card.url}>{`#${card.number} ${card.title}`}</a>
			</h4>
			<p class="meta my-0">
				{card.repository}
				{card.author && ` · by ${card.author}`} · <Commit repository={card.repository} commit={card.head} /> into{" "}
				{card.base}
			</p>
			{card.summary && <Markdown class="message mt-3" text={card.summary} base={from} />}

			<div class="grid gap-x-3 sm:grid-cols-2">
				<Callout tone={riskTone(tier)} title="Risk">
					{card.risk ? (
						<p class="font-medium">{card.risk.reason}</p>
					) : (
						<p class="text-muted">Its review record names no risk tier.</p>
					)}
					{card.risk?.state === "diff-identical" && (
						<p class="text-muted">
							{card.reviewed?.carried
								? "Judged at an earlier head that this one only merged the base into since."
								: "Judged at an earlier head whose diff this one keeps."}
						</p>
					)}
				</Callout>
				<Callout tone={outcome === null ? "neutral" : OUTCOME[outcome].tone} title="Reviews">
					{card.localReviews.length === 0 && card.rounds.length === 0 && card.reviews.length === 0 && (
						<p class="text-muted">No reviewer is recorded on it.</p>
					)}
					<LocalReviewers reviews={card.localReviews} rounds={card.rounds} />
					{card.localReviews.length > 0 && (
						<p class="meta my-1">The record's tallies come from the pull request's body, which its author can edit.</p>
					)}
					{card.risk !== null && (
						<p class="meta my-1">
							The risk reason and rounds above are what a writer's quest review posted for the head below.
						</p>
					)}
					{card.reviews.length > 0 && (
						<div class="my-1.5 flex flex-wrap gap-1.5">
							{card.reviews.map((r) => (
								<ReviewBadge outcome={reviewOutcome(r.state)}>
									{`${r.reviewer} ${r.state.toLowerCase().replaceAll("_", " ")}`}
								</ReviewBadge>
							))}
						</div>
					)}
					{reviewed && (
						<p class="text-muted">
							Reviewed at <Commit repository={card.repository} commit={reviewed.head} />
							{reviewed.state === "diff-identical" &&
								(reviewed.carried
									? ", which this head only merged the base into since"
									: ", whose diff this head keeps")}
							{card.answered && ", before its follow-ups' answers were recorded"}
						</p>
					)}
				</Callout>
			</div>

			{queueError && (
				<Callout tone="warning" title={`${card.base}'s queue cannot run`}>
					<p>{queueError}</p>
				</Callout>
			)}
			{card.classError && <Callout tone="warning">It cannot merge on its own: {card.classError}</Callout>}
			{card.answered && !blocked && (
				<Callout tone="success">Its follow-ups' answers are recorded at this head, so Merge only lands it.</Callout>
			)}
			{blocked && <Callout tone="danger">No Merge, since {blocked}.</Callout>}

			<form id={form} method="post" action={`${action}/merge`}>
				<input type="hidden" name="head" value={card.head} />
				<input type="hidden" name="base" value={card.base} />
				<input type="hidden" name="shown" value={cards.shown(card)} />
				{asked.length > 0 && (
					<Callout
						tone="accent"
						title={asked.length === 1 ? "A follow-up to settle" : `${asked.length} follow-ups to settle`}
					>
						{asked.map((followUp, i) => (
							<FollowUpField card={card} followUp={followUp} i={i} />
						))}
					</Callout>
				)}
			</form>

			<Explain card={card} from={from} />

			<div class="mt-4 border-t border-line pt-3">
				<p class="meta mt-0 mb-2">{landing(card)}</p>
				<div class="flex flex-wrap items-center gap-2">
					{!blocked && (
						<button type="submit" form={form} class={BUTTON.primary}>
							Merge
						</button>
					)}
					<form method="post" action={`${action}/skip`}>
						<input type="hidden" name="head" value={card.head} />
						<button type="submit">Skip</button>
					</form>
					<form
						method="post"
						action={`${action}/delete`}
						class="ms-auto"
						data-confirm={`Close ${card.repository}#${card.number} without merging? Its author is told who closed it.`}
						data-confirm-label="Delete"
					>
						<input type="hidden" name="head" value={card.head} />
						<button type="submit" class={BUTTON.danger}>
							Delete
						</button>
					</form>
				</div>
			</div>
		</Card>
	);
}

/** One follow-up a tap answers: what it is, its Goal on demand, Keep or Drop, and its decisions. */
function FollowUpField(props: { card: cards.Card; followUp: cards.FollowUp; i: number }) {
	const { card, followUp, i } = props;
	const change = CHANGE[followUp.change];
	return (
		<fieldset class="border-accent-line bg-surface">
			<legend class="flex flex-wrap items-center gap-1.5">
				<a href={source(card.repository, card.head, followUp.path)}>{followUp.title ?? followUp.path}</a>
				<Badge tone={change.tone}>{change.label}</Badge>
			</legend>
			<p class="my-0 font-mono text-xs text-muted">{followUp.path}</p>
			{followUp.goal && (
				<details class="my-2">
					<summary class="text-sm text-muted">Goal</summary>
					<Markdown
						class="message mt-1"
						text={followUp.goal}
						base={source(card.repository, card.head, followUp.path)}
					/>
				</details>
			)}
			{/* A fork's branch takes no push, so a drop could only be refused; an absent choice means keep. */}
			{followUp.change !== "same" && !card.fork && (
				<div class="my-2 flex flex-wrap gap-2" role="radiogroup" aria-label="Keep or drop it">
					<Pill name={`keep.${i}`} value="keep" checked>
						Keep (recommended)
					</Pill>
					<Pill name={`keep.${i}`} value="drop">
						{followUp.change === "new" ? "Drop, deleting it" : "Drop, undoing its edit"}
					</Pill>
				</div>
			)}
			{followUp.decisions.map((ask, j) => {
				const id = `merge-${card.repositoryId}-${card.number}-ask-${i}-${j}`;
				const choosing = ask.kind === "decision" && ask.options.length > 0;
				return (
					<>
						<div id={id}>
							<Markdown
								class="message my-2"
								text={question(ask)}
								base={source(card.repository, card.head, followUp.path)}
							/>
						</div>
						{/* A fork cannot take the answer, so none is invited. */}
						{!card.fork && choosing && (
							<div class="my-2 flex flex-wrap gap-2" role="radiogroup" aria-labelledby={id}>
								{ask.options.map((option) => (
									<Pill name={`choice.${i}.${j}`} value={option.label} checked={option.recommended}>
										<span>
											{option.label}
											{option.recommended && " (recommended)"}
											{option.description && (
												<span class="block text-xs font-normal opacity-80">{option.description}</span>
											)}
										</span>
									</Pill>
								))}
							</div>
						)}
						{!card.fork && (
							<textarea
								name={`text.${i}.${j}`}
								rows={2}
								maxlength={TEXT_LIMIT}
								aria-label={choosing ? "A note beside your choice" : "Answer in your own words"}
								aria-describedby={id}
								placeholder={
									choosing ? "Optional note beside your choice" : "Answer in your own words (required unless dropped)"
								}
							/>
						)}
					</>
				);
			})}
		</fieldset>
	);
}

/** A radio choice drawn as a pill, filled while chosen. */
function Pill(props: { name: string; value: string; checked?: boolean; children: Child }) {
	return (
		<label class="inline-flex min-h-11 max-w-full cursor-pointer items-center gap-2 rounded-full border border-line-strong bg-surface px-3 text-sm has-checked:border-fg has-checked:bg-fg has-checked:text-canvas has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-link sm:min-h-9">
			<input type="radio" class="sr-only" name={props.name} value={props.value} checked={props.checked} />
			{props.children}
		</label>
	);
}

/** What explains a card, on demand: its quest's Goal and Plan, and its full review record. */
function Explain(props: { card: cards.Card; from: string }) {
	const { card } = props;
	const quest = card.quest;
	const at = quest && source(card.repository, "HEAD", quest.path);
	return (
		<details data-key="e" class="mt-3 rounded-lg border border-line bg-sunken px-3.5 py-2.5 text-sm open:pb-3.5">
			<summary class="font-medium text-fg">Explain it first</summary>
			{quest && at ? (
				<>
					<h5 class="mt-3 mb-1 text-xs font-semibold tracking-wide text-muted uppercase">
						Quest{" "}
						<a class="font-mono tracking-normal normal-case" href={at}>
							{quest.path}
						</a>
					</h5>
					{quest.goal ? (
						<Markdown class="message" text={quest.goal} base={at} />
					) : (
						<p class="text-muted">Its quest has no Goal.</p>
					)}
					{quest.plan && (
						<>
							<h5 class="mt-3 mb-1 text-xs font-semibold tracking-wide text-muted uppercase">Plan</h5>
							<Markdown class="message" text={quest.plan} base={at} />
						</>
					)}
				</>
			) : (
				<p class="text-muted">Its branch claims no quest on {card.base}, so there is no Goal or Plan to show.</p>
			)}
			<h5 class="mt-3 mb-1 text-xs font-semibold tracking-wide text-muted uppercase">Review record</h5>
			{card.review ? (
				<Markdown class="message" text={card.review} base={props.from} />
			) : (
				<p class="text-muted">Its body has no review record.</p>
			)}
		</details>
	);
}

/**
 * A Merge tap waiting for GitHub to allow its merge, with why and a Cancel that brings its card back; or one that
 * stopped unmerged, with why, so whoever tapped it knows to look again.
 */
export function MergingItem(props: { merging: cards.Merging; now: number }) {
	const { merging } = props;
	return (
		<li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
			<span>
				{merging.gone && (
					<>
						<Badge tone="warning">Stopped</Badge>{" "}
					</>
				)}
				<PullLine {...merging} /> at <Commit repository={merging.repository} commit={merging.head} />
				<span class="block text-sm text-muted">
					{merging.gone ? "Stopped waiting on" : "Waiting since"} {merging.by}'s tap {ago(props.now, merging.at)}:{" "}
					{merging.reason}
				</span>
			</span>
			{!merging.gone && (
				<form method="post" action={`/inbox/pulls/${merging.repositoryId}/${merging.number}/cancel`}>
					<input type="hidden" name="id" value={merging.id} />
					<button type="submit">Cancel</button>
				</form>
			)}
		</li>
	);
}
