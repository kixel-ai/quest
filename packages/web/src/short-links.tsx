import { isQuest, parse } from "@kixel-ai/quest-core/core";
import type { Hono } from "hono";
import { accepts } from "hono/accepts";
import type { Child } from "hono/jsx";
import type { Person } from "./auth";
import * as briefs from "./briefs";
import * as inbox from "./inbox";
import { bearer } from "./records";
import * as slugs from "./slugs";
import * as spend from "./spend";
import { PromptCard } from "./ui/inbox";
import { Badge, Card, RiskBadge, SIZES, SizeBadge } from "./ui/kit";
import { Markdown, source } from "./ui/markdown";
import { type Ctx, Page } from "./ui/page";

const HTML = "text/html";
const MARKDOWN = "text/markdown";
const JSON_TYPE = "application/json";
const TEXT = "text/plain";
type Format = typeof HTML | typeof MARKDOWN | typeof JSON_TYPE | typeof TEXT;

function split(path: string): { stem: string; format?: Format } {
	if (path.endsWith(".json")) return { stem: path.slice(0, -5), format: JSON_TYPE };
	if (path.endsWith(".md")) return { stem: path.slice(0, -3), format: MARKDOWN };
	return { stem: path };
}

function formatOf(c: Ctx, suffix: Format | undefined, fallback: Format): Format {
	const supports = [fallback, ...[HTML, MARKDOWN, JSON_TYPE, TEXT].filter((format) => format !== fallback)];
	return suffix ?? (accepts(c, { header: "Accept", supports, default: fallback }) as Format);
}

/** Decode each path segment once, keeping the request within the indexed quest tree. */
function questFile(stem: string): string | null {
	try {
		const parts = stem.split("/").map(decodeURIComponent);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: decoded controls cannot safely go in a command or URL.
		if (parts.some((p) => p === "" || p === "." || p === ".." || /[/\\\x00-\x1f\x7f]/.test(p))) return null;
		const path = `quest/${parts.join("/")}.md`;
		return isQuest(path) ? path : null;
	} catch {
		return null;
	}
}

interface Instructions {
	heading: "## Agent Instructions";
	commands: string[];
	endpoints: string[];
	note?: string;
}

const instructions = (commands: string[], endpoints: string[], note?: string): Instructions => ({
	heading: "## Agent Instructions",
	commands,
	endpoints,
	note,
});

// Indent repository-controlled text as a Markdown code block, so it cannot add its own headings or links.
const literal = (text: string) =>
	text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => `    ${line}`)
		.join("\n");
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

function footer(info: Instructions): string {
	return [
		info.heading,
		...(info.note ? ["", info.note] : []),
		"",
		...info.commands.map((command) => `    ${command}`),
		"",
		...info.endpoints.map((endpoint) => `- ${endpoint}`),
	].join("\n");
}

interface Brief {
	path: string;
	title: string;
	data: object;
	markdown: string;
	html: Child;
	agent: Instructions;
}

function response(c: Ctx, format: Format, brief: Brief) {
	c.header("Content-Location", brief.path);
	if (format === HTML)
		return c.html(
			<Page c={c} title={brief.title} alternate={`${brief.path}.md`} canonical={brief.path}>
				{brief.html}
			</Page>,
		);
	if (format === JSON_TYPE) return c.json({ ...brief.data, url: brief.path, agentInstructions: brief.agent });
	return c.body(`${brief.markdown}\n\n${footer(brief.agent)}\n`, 200, { "Content-Type": `${format}; charset=utf-8` });
}

function itemBrief(item: briefs.Item, path: string): Brief {
	const title = `${item.repository} #${item.number}`;
	const endpoints = [`GET ${path}.json`];
	const commands =
		item.kind === "pull"
			? [
					`quest status ${item.githubUrl}`,
					`quest pr view ${item.githubUrl}`,
					...(item.state === "open" && item.head ? [`quest merge ${item.githubUrl} --land ${item.head}`] : []),
				]
			: ["quest login", `gh issue view ${item.number} --repo ${item.repository}`];
	if (item.kind === "pull") endpoints.push("POST /forge/status", "POST /forge/view");
	const agent = instructions(
		commands,
		endpoints,
		item.kind === "pull"
			? "Use the GitHub URL in CLI commands. Merge only with maintainer authorization after reviewing the current head."
			: "Use GitHub CLI for issue actions.",
	);
	const size = SIZES.find((size) => size === item.size);
	const cost =
		item.cost === null
			? null
			: `${item.cost.complete ? "" : "at least "}${new Intl.NumberFormat("en-US", {
					style: "currency",
					currency: "USD",
				}).format(item.cost.usd)}`;
	const reviewLine = (r: (typeof item.reviews)[number]) =>
		`${r.reviewer} · ${r.rounds} ${r.rounds === 1 ? "round" : "rounds"}${r.score === null ? "" : ` · ${r.score}/10`}${r.claimed ? " · as the PR body's review record states" : ""}`;
	const findingLine = (f: (typeof item.findings)[number]) =>
		[f.severity, f.title, f.path ? `${f.path}${f.line === null ? "" : `:${f.line}`}` : null]
			.filter(Boolean)
			.join(" · ");
	const open = item.prompts.length + item.findings.length + item.signals.length;
	const detail = [
		`Status: ${item.state}`,
		size && `Size: ${size}`,
		item.risk && `Risk: ${item.risk}`,
		cost && `Cost: ${cost}`,
	]
		.filter(Boolean)
		.join(" · ");
	return {
		path,
		title,
		data: item,
		agent,
		markdown: [
			`# ${title}`,
			"",
			literal(item.title),
			"",
			detail,
			"",
			`[GitHub](${item.githubUrl})`,
			...(item.summary ? ["", "## Summary", "", literal(item.summary)] : []),
			...(item.reviews.length ? ["", "## Reviews", "", literal(item.reviews.map(reviewLine).join("\n"))] : []),
			...(item.findings.length ? ["", "## Open findings", "", literal(item.findings.map(findingLine).join("\n"))] : []),
			...(item.signals.length
				? [
						"",
						"## Blocking signals",
						"",
						...item.signals.flatMap((s) => [
							`[GitHub ${s.kind}](${s.url})`,
							"",
							literal(`${s.author} · ${s.text}`),
							"",
						]),
					]
				: []),
			...(item.prompts.length
				? [
						"",
						"## Open prompts",
						"",
						...item.prompts.flatMap((p) => [`[Prompt ${p.id}](${p.url})`, "", literal(p.message), ""]),
					]
				: []),
		].join("\n"),
		html: (
			<Card>
				<p class="meta">{title}</p>
				<h1>{item.title}</h1>
				<div class="flex flex-wrap items-center gap-2">
					<Badge tone={item.state === "merged" ? "success" : "neutral"}>{item.state}</Badge>
					{size && <SizeBadge size={size} />}
					{item.risk && <RiskBadge tier={item.risk} />}
					{cost && <span>Cost {cost}</span>}
				</div>
				<p>
					<a href={item.githubUrl}>Open on GitHub</a>
				</p>
				{item.summary && <Markdown text={item.summary} base={source(item.repository, item.head ?? "HEAD")} />}
				{item.reviews.length > 0 && (
					<ul>
						{item.reviews.map((r) => (
							<li>{reviewLine(r)}</li>
						))}
					</ul>
				)}
				{open > 0 && (
					<details>
						<summary>
							{item.findings.length} open findings · {item.prompts.length} open prompts
							{item.signals.length > 0 && ` · ${item.signals.length} blocking signals`}
						</summary>
						<ul>
							{item.findings.map((f) => (
								<li>{findingLine(f)}</li>
							))}
							{item.signals.map((s) => (
								<li>
									<a href={s.url}>GitHub {s.kind}</a> · {s.author} · {s.text}
								</li>
							))}
							{item.prompts.map((p) => (
								<li>
									<a href={p.url}>{p.message.split("\n", 1)[0]}</a>
								</li>
							))}
						</ul>
					</details>
				)}
			</Card>
		),
	};
}

function questBrief(repo: briefs.Target, file: string, doc: { commit: string; text: string }): Brief {
	const path = slugs.questPath(repo.slug, file);
	const name = `${repo.owner}/${repo.name}`;
	const title = parse(file, doc.text).title?.text ?? file;
	const githubUrl = source(name, doc.commit, file);
	return {
		path,
		title,
		data: { kind: "quest", repository: name, path: file, githubUrl, commit: doc.commit, text: doc.text },
		markdown: `# Quest in ${name}\n\n[GitHub](${githubUrl})\n\n${literal(doc.text)}`,
		agent: instructions(
			["quest unblocked --unclaimed", "quest waiting --maintainer", `quest start ${quote(file)}`],
			[`GET ${path}.json`],
			`Run the commands in a checkout of ${name}. Start a quest only when asked and when it is ready and unclaimed.`,
		),
		html: (
			<Card>
				<p class="meta">
					{name} · <a href={githubUrl}>Open on GitHub</a>
				</p>
				<Markdown text={doc.text} base={githubUrl} />
			</Card>
		),
	};
}

function promptBrief(prompt: inbox.Prompt, waiting: boolean): Brief {
	const path = slugs.promptPath(prompt.repositoryId, prompt.id);
	const answer = `POST /inbox/${prompt.repositoryId}/${prompt.id}`;
	const commands = ["quest waiting --maintainer"];
	if (prompt.pull !== null) commands.push(`quest pr view ${prompt.url}`);
	return {
		path,
		title: prompt.title,
		data: {
			...prompt,
			kind: "prompt",
			githubUrl: prompt.url,
			promptKind: prompt.kind,
			waiting,
			options: prompt.options.map((option) => ({ ...option, recommended: option.recommended && !prompt.fork })),
		},
		markdown: [
			`# Decision prompt in ${prompt.repository}`,
			"",
			literal(prompt.title),
			"",
			`[Source on GitHub](${prompt.url})`,
			"",
			literal(inbox.question(prompt)),
			"",
			...prompt.options.flatMap((o) => [
				literal(
					`${o.label}${o.recommended && !prompt.fork ? " (Recommended)" : ""}${o.description ? ` · ${o.description}` : ""}`,
				),
				"",
			]),
			...(prompt.answer
				? ["## Recorded answer", "", literal([prompt.answer.choice, prompt.answer.text].filter(Boolean).join("\n"))]
				: []),
		]
			.join("\n")
			.trimEnd(),
		agent: instructions(
			commands,
			[`GET ${path}.json`, ...(waiting ? [`${answer} (signed-in browser form)`] : [])],
			`Run the commands in a checkout of ${prompt.repository}. Use the HTML prompt to submit the maintainer's answer.`,
		),
		html: waiting ? (
			<PromptCard prompt={prompt} permalink={false} />
		) : (
			<Card>
				<h1>{prompt.title}</h1>
				<p>
					<a href={prompt.url}>Open on GitHub</a>
				</p>
				<Markdown text={inbox.question(prompt)} base={prompt.url} />
				{prompt.answer ? (
					<p>Answer: {[prompt.answer.choice, prompt.answer.text].filter(Boolean).join(" · ")}</p>
				) : (
					<p>
						Open the <a href="/inbox">Inbox</a> to check whether this prompt still needs an answer.
					</p>
				)}
			</Card>
		),
	};
}

const DOC = `# Kixel Quest

Kixel Quest serves briefs for GitHub pull requests and issues, quest documents, and decision prompts.

## Short URLs

- \`/<repo>/<number>\` opens a GitHub PR or issue, for example \`/moq/69\`.
- \`/<repo>/q/<quest-path>\` opens a document under \`quest/\`. Omit the \`.md\` extension, as in \`/moq/q/m0/example\`.
- \`/p/<id>\` opens a decision prompt. Its ID combines the GitHub repository ID and the prompt's local ID, as in \`/p/123-4\`.
- \`/llms.txt\` is this guide.

## Authentication and formats

Run \`quest login\` and send \`Authorization: Bearer <quest-token>\` on agent reads. Repository and maintainer access match the signed-in website.

Send \`Accept: text/markdown\` or \`Accept: application/json\`, or append \`.md\` or \`.json\` to a short URL. A suffix takes precedence. A Bearer request without a format defaults to Markdown. For HTML, sign in with GitHub or explicitly request \`Accept: text/html\`.

## CLI and API actions

- PRs use \`quest status <GitHub PR URL>\` or \`quest pr view <GitHub PR URL>\`. Their APIs are \`POST /forge/status\` and \`POST /forge/view\` with JSON \`{"pull":{"owner":"OWNER","repo":"REPO","number":69}}\`. With maintainer authorization, land a reviewed head with \`quest merge <GitHub PR URL> --land <head-sha>\`.
- Quests use \`quest unblocked --unclaimed\`, \`quest waiting --maintainer\` or \`quest start quest/<quest-path>.md\` in the repository checkout. The document's \`.json\` URL returns its indexed contents.
- Prompts use \`GET /p/<id>.json\` for reads and the signed-in HTML page to answer.
- Issues use \`gh issue view <number> --repo OWNER/REPO\` for details and GitHub CLI for writes.
- Services post operational alerts to \`POST /alerts\` with an alert key a maintainer mints at \`/alerts/keys\`, not a \`quest login\` token. Its JSON body is \`{"env", "severity", "fingerprint", "title", "detail"}\`, as https://github.com/kixel-ai/quest/blob/main/packages/web/README.md describes.`;

/** Registers negotiated reads after the site's named routes. */
export function register(
	app: Hono<{ Bindings: Env; Variables: { person: Person } }>,
	signedIn: (c: Ctx) => Promise<Person | null>,
) {
	const serve =
		(load: (c: Ctx, viewer: number, stem: string) => Promise<Brief | null>, prefix: RegExp) => async (c: Ctx) => {
			const { pathname, search } = new URL(c.req.url);
			const { stem, format: suffix } = split(pathname.replace(prefix, ""));
			const authorization = c.req.header("Authorization");
			const format = formatOf(c, suffix, authorization === undefined ? HTML : MARKDOWN);
			c.header("Cache-Control", "no-store");
			c.header("Vary", "Accept, Authorization, Cookie");
			const token =
				authorization === undefined
					? null
					: await bearer(c.env, authorization.replace(/^Bearer /i, "Bearer "), Date.now());
			if (authorization === undefined) await signedIn(c);
			const viewer = token?.githubId ?? c.var.person?.githubId;
			if (viewer === undefined) {
				if (format === HTML && authorization === undefined)
					return c.redirect(`/sign-in?back=${encodeURIComponent(pathname + search)}`);
				c.header("WWW-Authenticate", "Bearer");
				return c.json({ error: "Use quest login and send its Bearer token, or sign in with GitHub." }, 401);
			}
			try {
				const brief = await load(c, viewer, stem);
				return brief ? response(c, format, brief) : c.notFound();
			} catch (error) {
				if (error instanceof spend.Refused)
					return c.json({ error: error.message }, 429, { "Retry-After": String(error.retryAfter) });
				throw error;
			}
		};

	for (const url of ["/llms.txt", "/llms.txt.md", "/llms.txt.json"])
		app.get(url, (c) => {
			const format = formatOf(c, split(c.req.path).format, TEXT);
			const agent = instructions(
				["quest login", "quest status <GitHub PR URL>", "quest pr view <GitHub PR URL>", "quest waiting --maintainer"],
				["GET /llms.txt", "GET /forge"],
			);
			c.header("Vary", "Accept");
			return response(c, format, {
				path: "/llms.txt",
				title: "Kixel Quest",
				data: { text: DOC },
				markdown: DOC,
				agent,
				html: <Markdown text={DOC} />,
			});
		});

	app.get(
		"/p/:id{[0-9]+-[0-9]+(?:\\.md|\\.json)?}",
		serve(async (c, viewer, stem) => {
			const [repoId, id] = stem.split("-").map(slugs.numberOf);
			if (!repoId || !id) return null;
			const found = await inbox.byId(c.env, viewer, repoId, id);
			return found ? promptBrief(found.prompt, found.waiting) : null;
		}, /^\/p\//),
	);

	app.get(
		"/:slug/q/*",
		serve(async (c, viewer, stem) => {
			const slug = slugs.normalize(c.req.param("slug") ?? "");
			const file = questFile(stem);
			if (!slug || !file) return null;
			const repo = await briefs.target(c.env, viewer, slug);
			if (!repo) return null;
			const doc = await briefs.quest(c.env, viewer, repo, file);
			return doc ? questBrief(repo, file, doc) : null;
		}, /^\/[^/]+\/q\//),
	);

	app.get(
		"/:slug/:number{[0-9]+(?:\\.md|\\.json)?}",
		serve(async (c, viewer, stem) => {
			const slug = slugs.normalize(c.req.param("slug") ?? "");
			const number = slugs.numberOf(stem);
			if (!slug || !number || number > 0x7fffffff) return null;
			const repo = await briefs.target(c.env, viewer, slug);
			if (!repo) return null;
			const item = await briefs.item(c.env, viewer, repo, number);
			return item ? itemBrief(item, slugs.itemPath(repo.slug, number)) : null;
		}, /^\/[^/]+\//),
	);
}
