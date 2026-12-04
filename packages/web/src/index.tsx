import { ALERT_BODY_LIMIT, QUOTA_RESOURCES, TASK_UPLOAD_LIMIT } from "@kixel-ai/quest-core/core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { Child } from "hono/jsx";
import { matchedRoutes } from "hono/route";
import { streamText } from "hono/streaming";
import { Access } from "./access";
import * as alert from "./alert";
import * as auth from "./auth";
import * as cards from "./cards";
import { randomToken, sha256 } from "./crypto";
import * as dashboard from "./dashboard";
import { List, Overview } from "./dashboard";
import * as decisionRecords from "./decision-records";
import * as factory from "./factory";
import { Factory, Pulls } from "./factory";
import * as fanout from "./fanout";
import * as github from "./github";
import * as heartbeats from "./heartbeats";
import * as inbox from "./inbox";
import * as incidents from "./incidents";
import { appClient, type Credentials, credentials } from "./installation";
import * as live from "./live";
import * as login from "./login";
import * as mbx from "./mbx";
import * as members from "./members";
import * as metrics from "./metrics";
import * as nix from "./nix";
import * as overview from "./overview";
import * as queues from "./queue";
import * as quota from "./quota";
import * as reads from "./reads";
import * as records from "./records";
import * as repos from "./repos";
import * as reviewPosts from "./review-posts";
import { browsing, Metrics, Series } from "./series";
import * as shortLinks from "./short-links";
import { numberOf } from "./slugs";
import * as spend from "./spend";
import * as tasks from "./tasks";
import * as timing from "./timing";
import * as transcripts from "./transcripts";
import * as trends from "./trends";
import * as triage from "./triage";
import { Inbox } from "./ui/inbox";
import { Badge, BUTTON, Callout, Card, Failure, Live, Table, Tile, Tiles, type Tone } from "./ui/kit";
import { type Ctx, Page, THEME, THEMES, waiting } from "./ui/page";
import * as views from "./views";
import { receive } from "./webhook";

type Vars = { person: auth.Person };

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

// Cookies are __Host- prefixed: Secure, path /, and unreadable by any other host.
const SESSION = "session";
const OAUTH = "oauth";
const SETUP = "setup";
const SEED = "seed";
const BACK = "back";
const SIGNED_OUT = "signed-out";
const host = { prefix: "host", httpOnly: true, sameSite: "Lax" } as const;
const FLOW_AGE = 10 * 60;

// GitHub signs its deliveries instead, and caps a payload at 25 MB.
app.post("/github/webhook", bodyLimit({ maxSize: 25 * 1024 * 1024 }), (c) => receive(c.env, c.req.raw, Date.now()));

// A GitHub Actions job's key for the shared mbx Rust cache, traded for its OIDC token (src/mbx.ts). The answer holds a
// secret, so nothing may keep it.
app.post("/mbx/credentials", async (c) => {
	c.header("Cache-Control", "no-store");
	const outcome = await mbx.credentials(c.env, c.req.header("Authorization"), Date.now());
	if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
	return c.json(outcome.body);
});

// `quest run`'s task result cache (src/tasks.ts): a lookup names a run's digests, and an upload holds one pass with its
// reports, whose JUnit XML can run to megabytes.
for (const [path, limit, handle] of [
	["/tasks/lookup", tasks.LOOKUP_LIMIT, tasks.lookup],
	["/tasks/upload", TASK_UPLOAD_LIMIT, tasks.upload],
] as const) {
	app.post(
		path,
		bodyLimit({ maxSize: limit, onError: (c) => c.json({ error: `Over ${limit} bytes.` }, 413) }),
		async (c) => {
			let body: string;
			try {
				body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await c.req.arrayBuffer());
			} catch {
				return c.json({ error: "Not UTF-8." }, 400);
			}
			return handle(c.env, c.req.header("Authorization"), body, Date.now());
		},
	);
}

// `quest`'s record sender, with a token from `quest login` rather than a cookie. One upload holds the sessions a host queued
// for one repository, which comes to kilobytes each; the limit keeps a Worker from parsing more than it can hold.
app.post(
	"/records",
	bodyLimit({
		maxSize: 10 * 1024 * 1024,
		onError: (c) => c.json({ error: "Over 10 MB: send fewer sessions at once." }, 413),
	}),
	async (c) => {
		// Decoded strictly, so the text the raw store keeps is the bytes sent, less a byte order mark.
		let body: string;
		try {
			body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await c.req.arrayBuffer());
		} catch {
			return c.json({ error: "Not UTF-8." }, 400);
		}
		const outcome = await records.store(c.env, c.req.header("Authorization"), body, Date.now());
		if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
		return c.json({ records: outcome.records, breakages: outcome.breakages, refused: outcome.refused });
	},
);

// The sender's GitHub account headroom and hourly Quest request count, with a token from `quest login`.
app.on(
	["POST", "PUT"],
	"/quota",
	bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: "Over 4 KB: send one sample a resource." }, 413) }),
	async (c) => {
		let body: string;
		try {
			body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await c.req.arrayBuffer());
		} catch {
			return c.json({ error: "Not UTF-8." }, 400);
		}
		const outcome = await quota.store(c.env, c.req.header("Authorization"), body, Date.now());
		if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
		return c.json({ samples: outcome.samples });
	},
);

// `quest review`'s posts of each run and each finding's outcome, with a token from `quest login`. A run holds a few rounds'
// findings, which come to kilobytes.
app.post(
	"/reviews",
	bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: "Over 1 MB: post fewer runs at once." }, 413) }),
	async (c) => {
		let body: string;
		try {
			body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await c.req.arrayBuffer());
		} catch {
			return c.json({ error: "Not UTF-8." }, 400);
		}
		const outcome = await reviewPosts.store(c.env, c.req.header("Authorization"), body, Date.now());
		if (outcome.status === 503)
			return c.json({ error: outcome.error }, 503, { "Retry-After": String(outcome.retryAfter) });
		if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
		return c.json({ runs: outcome.runs, outcomes: outcome.outcomes });
	},
);

// `quest`'s posts of each agent decision and how it landed, with a token from `quest login`. A decision is a few hundred
// bytes, and a backfill posts a few thousand at a time.
app.post(
	"/decisions",
	bodyLimit({
		maxSize: 1024 * 1024,
		onError: (c) => c.json({ error: "Over 1 MB: post fewer decisions at once." }, 413),
	}),
	async (c) => {
		let body: string;
		try {
			body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await c.req.arrayBuffer());
		} catch {
			return c.json({ error: "Not UTF-8." }, 400);
		}
		const outcome = await decisionRecords.store(c.env, c.req.header("Authorization"), body, Date.now());
		if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
		return c.json({ decisions: outcome.decisions, refused: outcome.refused });
	},
);

// `quest` sends its heartbeat every 45 to 60 minutes with a token from `quest login`.
app.post(
	"/heartbeats",
	bodyLimit({
		maxSize: 1024 * 1024,
		onError: (c) => c.json({ error: "Over 1 MB: send fewer sessions at once." }, 413),
	}),
	async (c) => {
		let body: string;
		try {
			body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await c.req.arrayBuffer());
		} catch {
			return c.json({ error: "Not UTF-8." }, 400);
		}
		const outcome = await heartbeats.store(c.env, c.req.header("Authorization"), body, Date.now());
		if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
		return c.json({ ended: outcome.ended, refused: outcome.refused });
	},
);

// `quest`'s upload of one session's gzipped transcript, after its record, for a person who agreed at `quest login`. It
// streams into the raw store, so no limit here but Cloudflare's on a request body.
app.put("/transcripts/:harness/:session", async (c) => {
	const outcome = await transcripts.store(
		c.env,
		{
			authorization: c.req.header("Authorization"),
			harness: c.req.param("harness"),
			session: c.req.param("session"),
			length: c.req.header("Content-Length"),
			body: c.req.raw.body,
		},
		Date.now(),
	);
	if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
	return c.json({});
});

// A stored transcript, gzipped, for its sender's token or a maintainer's of its session's repository.
app.get("/transcripts/:harness/:session", async (c) => {
	const outcome = await transcripts.read(
		c.env,
		{ authorization: c.req.header("Authorization"), harness: c.req.param("harness"), session: c.req.param("session") },
		Date.now(),
	);
	if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
	return new Response(outcome.body, {
		headers: {
			"Content-Type": "application/gzip",
			"Content-Length": String(outcome.size),
			"Cache-Control": "no-store",
		},
	});
});

// An operational alert, with an alert key minted at /alerts/keys rather than a `quest login` token: one hit of its
// repository's incident of the key's source and the alert's fingerprint (src/incidents.ts).
app.post(
	"/alerts",
	bodyLimit({
		maxSize: ALERT_BODY_LIMIT,
		onError: (c) => c.json({ error: `Over ${ALERT_BODY_LIMIT / 1024} KiB: send less detail.` }, 413),
	}),
	async (c) => {
		c.header("Cache-Control", "no-store");
		const outcome = await incidents.post(c.env, c.req.header("Authorization"), await c.req.arrayBuffer(), Date.now());
		if (outcome.status === 429)
			return c.json({ error: outcome.error }, 429, { "Retry-After": String(outcome.retryAfter) });
		if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
		const { id, opened, incident } = outcome;
		return c.json({ id, status: incident?.status ?? null, hits: incident?.hitCount ?? null, opened });
	},
);

// `just rebuild`: derives the views again from the raw store and replaces their rows, for an admin's token from `quest login`. It
// answers a line per stream as each finishes, with how many entries it skipped, each of which `raw_skipped` names, and
// `rebuilt` last only when all did. One that would lose an entry the views hold fails.
app.post("/rebuild", async (c) => {
	const holder = await records.bearer(c.env, c.req.header("Authorization"), Date.now());
	if (!holder) return c.json({ error: "Not a token." }, 401);
	if (!holder.member) return c.json({ error: "Only an admin's token rebuilds." }, 403);
	const admin = await c.env.DB.prepare("SELECT 1 FROM people WHERE github_id = ? AND admin = 1")
		.bind(holder.githubId)
		.first();
	if (!admin) return c.json({ error: "Only an admin's token rebuilds." }, 403);
	return streamText(c, async (out) => {
		try {
			let entries = 0;
			for await (const done of views.rebuild(c.env)) {
				entries += done.entries;
				await out.writeln(`${done.stream} ${done.entries}${done.skipped > 0 ? ` skipped ${done.skipped}` : ""}`);
			}
			await out.writeln(`rebuilt ${entries}`);
		} catch (err) {
			console.error("the rebuild failed", err);
			await out.writeln(`failed ${err instanceof Error ? err.message : String(err)}`);
		}
	});
});

// Names the Worker version that answered a deploy's smoke check (scripts/smoke.ts), so it waits out the rollout.
const VERSION_HEADER = "X-Worker-Version";

// `quest`'s forge reads, with a token from `quest login`. `GET /forge` names the repositories whose reads come here, so `quest`
// reads the rest from GitHub.
app.get("/forge", async (c) => {
	const outcome = await reads.info(c.env, c.req.header("Authorization"), Date.now());
	c.header("Cache-Control", "no-store");
	if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
	return c.json(outcome.info);
});

// Forge reads use the index and fall through to GitHub when needed.
app.post(
	"/forge/:call",
	bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: "Over 256 KB: not a forge call." }, 413) }),
	async (c) => {
		const call = c.req.param("call");
		c.header("Cache-Control", "no-store");
		if (call !== "writers" && call !== "reviews" && !reads.isRead(call))
			return c.json({ error: `Not a call served here: ${call}.` }, 404);
		const now = Date.now();
		const rawBody = await c.req.text();
		const authorization = c.req.header("Authorization");

		const asker = await records.bearer(c.env, authorization, now);
		let outcome: reads.Outcome;
		if (call === "writers") outcome = await reads.writers(c.env, asker, rawBody, now);
		else if (call === "reviews") outcome = await reads.reviews(c.env, asker, rawBody);
		else {
			outcome = await reads.read(c.env, asker, call, rawBody, now);
		}
		if ("retryAfter" in outcome) c.header("Retry-After", String(outcome.retryAfter));
		if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
		// Which source answered, so the reads the index cannot answer yet show up and can be indexed.
		c.header("Quest-Read", outcome.source);
		return c.body(outcome.body, 200, { "Content-Type": "application/json" });
	},
);

// `quest login` asks for a code to show, which a signed-in person approves at /login. Asking stores nothing.
app.post(
	"/login/device",
	bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: "invalid_request" }, 413) }),
	async (c) => {
		c.header("Cache-Control", "no-store");
		const code = await login.start(c.env, await c.req.text(), new URL(c.req.url).origin, Date.now());
		return code === null ? c.json({ error: "invalid_request" }, 400) : c.json(code);
	},
);

// ...then asks every few seconds for the token its approved code earns.
app.post(
	"/login/token",
	bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: "invalid_request" }, 413) }),
	async (c) => {
		c.header("Cache-Control", "no-store");
		const collected = await login.collect(c.env, await c.req.text());
		return c.json(collected.body, collected.status);
	},
);

// ...and `quest logout` revokes the token it holds, which is its own authorization.
app.post(
	"/login/revoke",
	bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: "invalid_request" }, 413) }),
	async (c) => {
		c.header("Cache-Control", "no-store");
		return (await login.revoke(c.env, await c.req.text())) ? c.json({}) : c.json({ error: "invalid_request" }, 400);
	},
);

// Every form posts to this origin; refuse a cross-site post.
app.use(csrf());
app.use(fanout.shared);

/** The posted form, or a 400: a body that is not one is the sender's mistake, which must not page as the site's. */
async function readForm(c: Ctx): Promise<FormData> {
	try {
		return await c.req.formData();
	} catch {
		throw new HTTPException(400, { message: "Not a form." });
	}
}

// Pages run only the script and styles this origin serves, so markup that slipped past escaping still couldn't run.
// Forms post here, apart from the App's manifest, which goes to GitHub.
app.use(async (c, next) => {
	await next();
	if (!c.res.headers.get("Content-Type")?.startsWith("text/html")) return;
	c.res.headers.set(
		"Content-Security-Policy",
		`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self' ${new URL(c.req.url).origin.replace(/^http/, "ws")}; form-action 'self' ${github.GITHUB}; frame-ancestors 'none'; base-uri 'none'`,
	);
	c.res.headers.set("X-Content-Type-Options", "nosniff");
	c.res.headers.set("Referrer-Policy", "same-origin");
});

async function signedIn(c: Ctx, options?: { allowUnknown?: boolean }): Promise<auth.Person | null> {
	const cookie = getCookie(c, SESSION, "host");
	if (!cookie) return null;
	const person = await timing.part("session", () => auth.sessionPerson(c.env, cookie, Date.now(), options));
	if (person) c.set("person", person);
	return person;
}

async function requireApp(c: Ctx): Promise<auth.App> {
	const found = await auth.loadApp(c.env);
	if (!found) throw new Error("no GitHub App yet: open the home page to create it");
	return found;
}

/** The signed-out home page's one card. */
function Welcome(props: { children: Child }) {
	return (
		<div class="mx-auto mt-[12vh] max-w-md">
			<Card>
				<h2 class="mt-0 mb-2">Kixel Quest</h2>
				<p class="text-muted">Our software factory: every quest, pull request, and decision across our repositories.</p>
				<div class="mt-5">{props.children}</div>
			</Card>
		</div>
	);
}

/** The signed-in home page for a GitHub account outside every allowed organization. */
function Contributor(props: { login: string }) {
	return (
		<div class="mx-auto mt-[8vh] max-w-lg">
			<Card>
				<h2 class="mt-0 mb-2">Contributor access</h2>
				<p class="text-muted">
					Signed in as <strong class="text-fg">{props.login}</strong>. Internal dashboards, stats, and private
					repositories are limited to organization members.
				</p>
				<p class="text-muted">
					Use <a href="/login">/login</a> to approve a <code>quest login</code> code from your terminal and{" "}
					<a href="/tokens">/tokens</a> to manage or revoke your host tokens. Contribute to public repositories by
					claiming quests and opening pull requests from a fork; <code>quest</code> reads GitHub on your own quota. If
					you recently joined an allowed organization, sign out and sign in again to refresh access.
				</p>
				<div class="mt-5 flex flex-wrap gap-3">
					<a
						href="/login"
						class={`${BUTTON.primary} inline-flex min-h-10 items-center rounded-md border px-4 text-sm font-medium no-underline hover:no-underline`}
					>
						Approve a host
					</a>
					<a
						href="/tokens"
						class="inline-flex min-h-10 items-center rounded-md border border-line px-4 text-sm font-medium text-fg no-underline hover:bg-sunken hover:no-underline"
					>
						Tokens
					</a>
				</div>
			</Card>
		</div>
	);
}

app.get("/", timing.timed, async (c) => {
	c.header(VERSION_HEADER, c.env.VERSION.id);
	const person = await signedIn(c);
	if (person) {
		// What a person reads, which a later reader of the same browser must not.
		c.header("Cache-Control", "no-store");
		if (!person.member) {
			return c.html(
				<Page c={c} title="Contributor access" waiting={false}>
					<Contributor login={person.login} />
				</Page>,
			);
		}
		const viewer = person.githubId;
		const now = Date.now();
		const [summary, tally, pulse, anomalies] = await Promise.all([
			timing.part("summary", () => dashboard.summary(c.env, viewer)),
			timing.part("tally", () => overview.tally(c.env, viewer, now)),
			timing.part("pulse", () => overview.pulse(c.env, viewer, now)),
			timing.part("anomalies", () => overview.anomalies(c.env, viewer, now)),
		]);
		const maintainer = person.maintains.size > 0;
		return c.html(
			<Page c={c} live waiting={overview.waiting(tally.total)}>
				<Overview home={{ summary, tally, pulse, anomalies, maintainer, now }} />
			</Page>,
		);
	}
	if (await timing.part("app", () => auth.loadApp(c.env))) return c.redirect("/sign-in");

	// A fresh deployment: an owner of the organization creates the App from its manifest.
	const state = randomToken();
	setCookie(c, SETUP, state, { ...host, maxAge: FLOW_AGE });
	const origin = new URL(c.req.url).origin;
	const action = `${github.GITHUB}/organizations/${c.env.GITHUB_ORG}/settings/apps/new?state=${state}`;
	return c.html(
		<Page c={c} bare>
			<Welcome>
				<p>This deployment has no GitHub App yet. An owner of {c.env.GITHUB_ORG} creates it in one click.</p>
				<form method="post" action={action}>
					<input type="hidden" name="manifest" value={JSON.stringify(github.manifest(origin))} />
					<button type="submit" class={BUTTON.primary}>
						Create the GitHub App
					</button>
				</form>
			</Welcome>
		</Page>,
	);
});

app.get("/setup/callback", async (c) => {
	const state = getCookie(c, SETUP, "host");
	deleteCookie(c, SETUP, { prefix: "host", secure: true });
	const code = c.req.query("code");
	if (!state || c.req.query("state") !== state || !code) return c.text("Setup expired; start again.", 400);

	// Anyone can call this with a code of their own, which must not page as a failure of the site.
	const created = await github.convertManifest(code).catch((err) => {
		if (err instanceof github.GitHubError && (err.status === 404 || err.status === 422)) return null;
		throw err;
	});
	if (!created) return c.text("Setup expired; start again.", 400);
	// Anyone can make an App from this manifest; only one the configured organization owns may be stored.
	if (created.owner.type !== "Organization" || created.owner.login.toLowerCase() !== c.env.GITHUB_ORG.toLowerCase()) {
		return c.text(`The App must belong to ${c.env.GITHUB_ORG}, not ${created.owner.login}.`, 403);
	}
	if (await auth.loadApp(c.env)) return c.text("This deployment already has its GitHub App.", 409);
	const seed = await auth.storeApp(c.env, created, Date.now());
	setCookie(c, SEED, seed, { ...host, maxAge: 60 * 60 });
	return c.redirect("/sign-in");
});

/** The page on this site `path` names, as an absolute URL, or the home page: a path such as `//evil.example/` names another host. */
function onSite(c: Ctx, path: string | undefined): string {
	const origin = new URL(c.req.url).origin;
	const url = URL.parse(path ?? "/", origin);
	return url?.origin === origin ? url.href : `${origin}/`;
}

// Signing in returns to the page `back` names, such as the approval of a `quest login` code.
app.get("/sign-in", async (c) => {
	const found = await auth.loadApp(c.env);
	if (!found) return c.redirect("/");
	// GitHub signs in an App it already approved without asking, so after signing out, a page reading itself again would
	// sign the person straight back in. Signing in is offered once, and started only by choosing it.
	if (getCookie(c, SIGNED_OUT, "host") !== undefined && c.req.query("go") === undefined) {
		const back = c.req.query("back");
		const href = `/sign-in?go=1${back === undefined ? "" : `&back=${encodeURIComponent(back)}`}`;
		return c.html(
			<Page c={c} title="Signed out" bare>
				<Welcome>
					<p>You are signed out.</p>
					<a
						href={href}
						class={`${BUTTON.primary} inline-flex min-h-10 items-center rounded-md border px-4 text-sm font-medium no-underline hover:no-underline`}
					>
						Sign in with GitHub
					</a>
				</Welcome>
			</Page>,
		);
	}
	deleteCookie(c, SIGNED_OUT, { prefix: "host", secure: true });
	const state = randomToken();
	const verifier = randomToken();
	setCookie(c, OAUTH, `${state}.${verifier}`, { ...host, maxAge: FLOW_AGE });
	const back = c.req.query("back");
	if (back !== undefined) setCookie(c, BACK, onSite(c, back), { ...host, maxAge: FLOW_AGE });
	else deleteCookie(c, BACK, { prefix: "host", secure: true });
	const url = new URL(`${github.GITHUB}/login/oauth/authorize`);
	url.search = new URLSearchParams({
		client_id: found.clientId,
		redirect_uri: `${new URL(c.req.url).origin}/sign-in/callback`,
		state,
		code_challenge: await sha256(verifier),
		code_challenge_method: "S256",
	}).toString();
	return c.redirect(url.toString());
});

app.get("/sign-in/callback", async (c) => {
	const found = await requireApp(c);
	const [state, verifier] = (getCookie(c, OAUTH, "host") ?? "").split(".");
	deleteCookie(c, OAUTH, { prefix: "host", secure: true });
	const code = c.req.query("code");
	if (!state || !verifier || c.req.query("state") !== state || !code) {
		return c.text("Sign-in expired; start again.", 400);
	}

	const now = Date.now();
	const redirectUri = `${new URL(c.req.url).origin}/sign-in/callback`;
	// Anyone can call this with a code of their own, which must not page as a failure of the site.
	const grant = await github.exchangeCode(found, code, verifier, redirectUri, now).catch((err) => {
		if (err instanceof github.BadCode) return null;
		throw err;
	});
	if (!grant) return c.text("Sign-in expired; start again.", 400);
	const user = await github.viewer(grant.accessToken);

	const seedCookie = getCookie(c, SEED, "host");
	if (seedCookie && (await auth.seed(c.env, seedCookie, user, now)))
		deleteCookie(c, SEED, { prefix: "host", secure: true });
	// Record whatever org memberships GitHub could confirm. Even during an installation outage, identity-only sign-in
	// still succeeds so `/login`, `/tokens`, and sign-out remain usable while member-gated routes fail closed with 503.
	const read = await members.lookup(c.env, user, now);
	if (read.failed.length > 0) {
		console.error(
			"sign-in could not read memberships:",
			read.failed.map((f) => f.error),
		);
	}
	await auth.join(c.env, user, now);
	await c.env.DB.batch([
		...members.record(c.env, user.id, read, now, now + auth.ACCESS_RETRY),
		// Expire memberships past MEMBERSHIP_GRACE when a lookup failed, matching periodic refreshes.
		...(read.failed.length > 0 ? [auth.expire(c.env, user.id, now)] : []),
	]);

	// The session first, then its token, only while the session still exists: a sign-out everywhere as this runs ends
	// with only this sign-in's own token revoked, and leaves alone what a newer sign-in holds.
	const session = await auth.startSession(c.env, user.id, now);
	if (!(await auth.storeGrant(c.env, { githubId: user.id, session, grant }, now))) {
		await github.revokeToken(found, grant.accessToken);
		return c.redirect("/");
	}
	setCookie(c, SESSION, session, { ...host, maxAge: auth.SESSION_AGE / 1000 });
	const back = getCookie(c, BACK, "host");
	deleteCookie(c, BACK, { prefix: "host", secure: true });
	return c.redirect(back === undefined ? "/" : onSite(c, back));
});

app.post("/sign-out", async (c) => {
	const cookie = getCookie(c, SESSION, "host");
	if (cookie) await auth.endSession(c.env, cookie);
	deleteCookie(c, SESSION, { prefix: "host", secure: true });
	setCookie(c, SIGNED_OUT, "1", { ...host, maxAge: 24 * 60 * 60 });
	return c.redirect("/sign-in");
});

// The account menu's theme: light or dark in a cookie, or none to follow the system. Back to the page it was picked on,
// only ever on this site: as an absolute URL, since a path such as `//evil.example/` would name another host.
app.post("/theme", async (c) => {
	const form = await readForm(c);
	const picked = THEMES.find((t) => t === form.get("theme"));
	if (picked) setCookie(c, THEME, picked, { ...host, maxAge: 400 * 24 * 60 * 60 });
	else if (form.get("theme") === "system") deleteCookie(c, THEME, { prefix: "host", secure: true });
	else return c.text("Not a theme.", 400);
	return c.redirect(onSite(c, String(form.get("back") ?? "/")), 303);
});

// Identity-only signed-in routes (`/login`, `/tokens`, `/sign-out/everywhere`): stay usable even during a GitHub
// membership outage (treating unknown membership as non-member) so contributors can approve `quest login` and anyone
// can revoke tokens or withdraw transcripts.
const person = createMiddleware<{ Bindings: Env; Variables: Vars }>(async (c, next) => {
	if (!(await signedIn(c, { allowUnknown: true }))) {
		// A form's post cannot be replayed after signing in, so it goes home instead.
		if (c.req.method !== "GET") return c.redirect("/");
		const url = new URL(c.req.url);
		return c.redirect(`/sign-in?back=${encodeURIComponent(url.pathname + url.search)}`);
	}
	// What only a signed-in person sees, which a later user of the same browser must not find in its history.
	c.header("Cache-Control", "no-store");
	await next();
});

// Organization-member routes: signed-out visitors sign in, and external contributors see 404.
const member = createMiddleware<{ Bindings: Env; Variables: Vars }>(async (c, next) => {
	const who = await signedIn(c);
	if (!who) {
		if (c.req.method !== "GET") return c.redirect("/");
		const url = new URL(c.req.url);
		return c.redirect(`/sign-in?back=${encodeURIComponent(url.pathname + url.search)}`);
	}
	if (!who.member) return c.notFound();
	c.header("Cache-Control", "no-store");
	await next();
});

/** Who a page behind `person` is for. */
function visitor(c: Ctx): auth.Person {
	return c.var.person as auth.Person;
}

/** The GitHub id a page behind `person` reads as. */
function viewing(c: Ctx): number {
	return visitor(c).githubId;
}

// The deployment's accounts and repositories are for admins; anyone else sees nothing there.
const admin = createMiddleware<{ Bindings: Env; Variables: Vars }>(async (c, next) => {
	if (!(await signedIn(c))?.admin) return c.notFound();
	c.header("Cache-Control", "no-store");
	await next();
});

// The list behind a number on the home page.
app.get("/list", member, async (c) => {
	c.header("Cache-Control", "no-store");
	const me = viewing(c);
	// What waited on the maintainer is the inbox now, item by item, so an old link to its list opens that.
	if (c.req.query("kind") === "you") {
		const name = c.req.query("repo");
		return c.redirect(name === undefined ? "/inbox" : `/inbox?repo=${encodeURIComponent(name)}`, 301);
	}
	const which = dashboard.parseList(c.req.query("kind"), c.req.query("state"), c.req.query("milestone"));
	if (!which) return c.notFound();
	const name = c.req.query("repo");
	const repo = name === undefined ? null : await dashboard.repo(c.env, me, name);
	// A repository the person cannot read looks the same as one that is not indexed.
	if (name !== undefined && !repo) return c.notFound();
	const page = dashboard.parsePage(c.req.query("page"));
	if (page === null) return c.notFound();
	const items = await dashboard.list(c.env, me, which, repo, Date.now());
	const title = dashboard.title(which, repo);
	const here = repo && `${repo.owner}/${repo.name}`;
	return c.html(
		<Page c={c} live title={title}>
			<Live id="list">
				<List
					title={title}
					items={items}
					page={page}
					href={dashboard.listHref(which, here)}
					all={here && dashboard.listHref(which, null)}
				/>
			</Live>
		</Page>,
	);
});

/** A list's page from its `?page=`, counted from 1, as an index from 0; null for one that names no page. */
function pageOf(raw: string | undefined): number | null {
	if (raw === undefined) return 0;
	const n = Number(raw);
	return Number.isSafeInteger(n) && n >= 1 && String(n) === raw ? n - 1 : null;
}

/** The factory's scope from a request's `?days=` and `?repo=`; null for a span it does not offer or a repository the person cannot read. */
async function factoryScope(c: Ctx, days: string | undefined, name: string | undefined): Promise<factory.Scope | null> {
	const span = factory.parseSpan(days);
	if (span === null) return null;
	if (name === undefined) return { days: span, repository: null };
	// A repository the person cannot read looks the same as one that is not indexed.
	const repo = await dashboard.repo(c.env, viewing(c), name);
	return repo && { days: span, repository: { id: repo.id, name: `${repo.owner}/${repo.name}` } };
}

// How the factory is doing: what finished in the last span against the span before, each number opening its PRs.
// It reads D1 and each readable repository's object, one failing the page, and is not live: a change would make every
// open page run every query again.
app.get("/factory", timing.timed, member, async (c) => {
	c.header("Cache-Control", "no-store");
	const me = viewing(c);
	const maintains = visitor(c).maintains ?? new Set<number>();
	const scope = await timing.part("scope", () => factoryScope(c, c.req.query("days"), c.req.query("repo")));
	const view = trends.parseView(c.req.query("agents"), c.req.query("quests"));
	if (scope === null || view === null) return c.notFound();
	const now = factory.end(Date.now());
	const header = waiting(c);
	// Whose token spends how much of GitHub's limits is for admins, as the Repositories page's spend is, and is no
	// repository's, so a page narrowed to one leaves it out.
	const isAdmin = visitor(c).admin === true && scope.repository === null;
	const kept = factory.keeper(c, me, scope, now);
	// The report and the trends share one read of the PRs that closed, which spans both.
	const closed = records.closedOnce(c.env, me, {
		since: now - Math.max(2 * scope.days, trends.FEWEST) * DAY,
		until: now,
		repository: scope.repository?.id ?? null,
	});
	const [report, charts, glance, unread, readable, quotas] = await Promise.all([
		timing.part("report", () => kept.report(closed)),
		timing.part("trends", () => trends.trends(c.env, me, scope, view, now, closed).then(kept.trends)),
		timing.part("metrics", () => metrics.glance(c.env, me, now)),
		timing.part("unread", () => factory.givenUp(c.env, me, scope.repository?.id ?? null)),
		timing.part("repositories", () => factory.repositories(c.env, me)),
		isAdmin ? timing.part("quota", () => quota.series(c.env, now, scope.days)) : null,
	]);
	const at = { days: scope.days, until: now, repository: scope.repository?.name ?? null };
	return c.html(
		<Page c={c} waiting={header}>
			<Factory
				report={report}
				maintains={maintains}
				repositories={readable}
				metrics={glance}
				unread={unread}
				trends={<trends.TrendsSection trends={charts} at={at} />}
				quota={quotas && <quota.QuotaSection {...quotas} />}
			/>
		</Page>,
	);
});

// One GitHub limit's quota series for admins, a page at a time, each with its numbers.
app.get("/factory/quota", member, async (c) => {
	c.header("Cache-Control", "no-store");
	const days = factory.parseSpan(c.req.query("days"));
	const page = pageOf(c.req.query("page"));
	const requested = c.req.query("resource");
	const resource = requested === "requests" ? requested : QUOTA_RESOURCES.find((r) => r === requested);
	if (visitor(c).admin !== true || days === null || page === null || resource === undefined) return c.notFound();
	const quotas = await quota.series(c.env, Date.now(), days);
	if (page > 0 && page >= quota.quotaPages(quotas, resource)) return c.notFound();
	return c.html(
		<Page c={c} title="GitHub quota">
			<quota.QuotaPage {...quotas} resource={resource} page={page} />
		</Page>,
	);
});

// Every repository's metrics series, by folder or by search, a page at a time.
app.get("/factory/metrics", member, async (c) => {
	c.header("Cache-Control", "no-store");
	const me = viewing(c);
	const name = c.req.query("repo");
	const repo = name === undefined ? null : await dashboard.repo(c.env, me, name);
	if (name !== undefined && !repo) return c.notFound();
	const branch = c.req.query("branch") ?? null;
	const prefix = c.req.query("prefix") ?? "";
	const q = (c.req.query("q") ?? "").trim();
	const page = pageOf(c.req.query("page"));
	// A folder is a benchmark name's leading part through a `/`, and only a repository has branches and folders.
	const folder = prefix === "" || (prefix.endsWith("/") && [...prefix].length <= 1024);
	if (page === null || !folder || q.length > 200 || (repo === null && (branch !== null || prefix !== "")))
		return c.notFound();
	const place = { repository: repo && `${repo.owner}/${repo.name}`, branch, prefix, q };
	const now = Date.now();
	const browse = browsing(place, repo?.id ?? null, page);
	// The front page lists every repository on one page.
	if (browse === null && page > 0) return c.notFound();
	const [glance, branches, unread, listing] = await Promise.all([
		metrics.glance(c.env, me, now),
		repo && metrics.branches(c.env, me, repo.id, now),
		metrics.unread(c.env, me, { repositoryId: repo?.id ?? null, branch }, now),
		browse && metrics.browse(c.env, me, browse, now),
	]);
	if (listing && page > 0 && page * metrics.PAGE >= listing.total) return c.notFound();
	return c.html(
		<Page c={c} title="CI metrics">
			<Metrics view={{ place, page, glance, branches, unread, listing }} />
		</Page>,
	);
});

// One metrics series' history, a page at a time.
app.get("/factory/series/:id", member, async (c) => {
	c.header("Cache-Control", "no-store");
	const me = viewing(c);
	const id = Number(c.req.param("id"));
	const page = pageOf(c.req.query("page"));
	// The repository that holds it, which every link names; a link filed before they did makes the page ask each one.
	const named = c.req.query("repository");
	const repositoryId = named === undefined ? null : Number(named);
	if (!Number.isSafeInteger(id) || id <= 0 || page === null) return c.notFound();
	if (repositoryId !== null && (!Number.isSafeInteger(repositoryId) || repositoryId <= 0)) return c.notFound();
	const series = await metrics.history(c.env, me, { id, repositoryId, page });
	if (!series || (page > 0 && series.points.length === 0)) return c.notFound();
	return c.html(
		<Page c={c} title={series.benchmark}>
			<Series series={series} page={page} />
		</Page>,
	);
});

// The PRs behind one of the factory page's numbers, a page at a time.
app.get("/factory/pulls", member, async (c) => {
	c.header("Cache-Control", "no-store");
	const me = viewing(c);
	const scope = await factoryScope(c, c.req.query("days"), c.req.query("repo"));
	const set = c.req.query("set");
	const page = pageOf(c.req.query("page"));
	if (scope === null || set === undefined || page === null) return c.notFound();
	// The end of the report the number was on, so its PRs are the ones it counted; the page's end now when none, or a
	// later one.
	const now = Date.now();
	const until = Number(c.req.query("until"));
	const at = Number.isSafeInteger(until) && until > 0 && until <= now ? until : factory.end(now);
	// A trend's columns open sets of their own, which no split of the trends changes.
	const kept = factory.keeper(c, me, scope, at);
	const found = set.startsWith("trend:")
		? await kept.trendSet(set, () => trends.trends(c.env, me, scope, trends.DEFAULT_VIEW, at))
		: (await kept.report()).sets.get(set);
	if (!found || (page > 0 && page * factory.PULLS >= found.lines.length)) return c.notFound();
	const shown = found.lines.slice(page * factory.PULLS, (page + 1) * factory.PULLS);
	const [readable] = await Promise.all([
		fanout.repositories(c.env, me, Access.read, scope.repository?.id ?? null),
		records.attribute(
			c.env,
			shown.flatMap((l) => (l.pull === null ? [] : [l.pull])),
		),
	]);
	const slugs = new Map(
		readable.flatMap((r) => (r.slug ? [[`${r.owner}/${r.name}`.toLowerCase(), r.slug] as const] : [])),
	);
	return c.html(
		<Page c={c} title={found.title}>
			<Pulls
				set={found}
				id={set}
				page={page}
				slugs={slugs}
				at={{ days: scope.days, until: at, repository: scope.repository?.name ?? null }}
			/>
		</Page>,
	);
});

// Returns a low path to a tap: a pull request removing it from its risk file's `## Low` list, in the person's name,
// which lands as their decision. Only a maintainer of its repository, who taps its merge cards, may.
app.post("/factory/low", member, async (c) => {
	const me = c.get("person");
	if (me.maintains.size === 0) return c.notFound();
	const form = await readForm(c);
	const [repo, name, sha] = ["repo", "pattern", "sha"].map((field) => form.get(field));
	const days = factory.parseSpan(String(form.get("days") ?? ""));
	if (typeof name !== "string" || typeof sha !== "string" || days === null) return c.text("Not a low path.", 400);
	const now = Date.now();
	const row = (await factory.report(c.env, me.githubId, { days, repository: null }, now)).low.find(
		(r) => String(r.repositoryId) === repo && r.pattern === name && r.sha === sha && me.maintains.has(r.repositoryId),
	);
	if (!row) return c.text("That low path changed since the page showed it, or is no longer listed. Look again.", 409);
	// The page this redirects back to would build from the report it kept this minute and offer the tap again instead of
	// linking the pull request it opens, so drop that report first, where failing to changes nothing.
	const scope = form.get("scope");
	const repository = typeof scope === "string" ? scope : null;
	const page = await factoryScope(c, String(days), repository ?? undefined);
	if (page !== null) await factory.keeper(c, me.githubId, page, factory.end(now)).forget();
	const token = await auth.userToken(c.env, me.githubId, now);
	try {
		const result = await repos
			.repository(c.env, row.repositoryId)
			.returnClass({ name, sha, why: row.why, person: me.githubId, token, now });
		if (result === "signed-out") return auth.rejected(c.env, me.githubId, token);
		if (result === "gone") return c.text("That repository is no longer indexed, or you no longer maintain it.", 409);
		if ("refused" in result) return c.text(`Not returned, since ${result.refused}`, 409);
	} catch (err) {
		return failed(c, "Not returned", err);
	}
	// Back to the page the form was on, narrowed to a repository when it was.
	const back = factory.factoryHref({ days, repository });
	return c.redirect(`${back}#${factory.lowAnchor(row)}`);
});

// Retries or clears a run attempt whose read was given up, as listed on the factory page. Only a maintainer of its
// repository may: Retry reads it again, holding what it held meanwhile; Clear forgets it until GitHub reports it changed.
const settleRun = (action: "retry" | "clear") => async (c: Ctx) => {
	const me = c.get("person");
	const form = await readForm(c);
	const [repo, run, attempt] = ["repo", "run", "attempt"].map((field) => {
		const value = form.get(field);
		return typeof value === "string" && /^[1-9][0-9]{0,14}$/.test(value) ? Number(value) : null;
	});
	if (repo == null || !me.maintains.has(repo)) return c.notFound();
	const days = factory.parseSpan(String(form.get("days") ?? ""));
	if (run == null || attempt == null || days === null) return c.text("Not a run attempt.", 400);
	const result = await repos.repository(c.env, repo).settleUnread({ run, attempt, action, person: me.githubId });
	if (result === "gone") return c.text("That repository is no longer indexed, or you no longer maintain it.", 409);
	if (result === "stale") return c.text("That run attempt is no longer listed as unread. Look again.", 409);
	const scope = form.get("scope");
	const back = factory.factoryHref({ days, repository: typeof scope === "string" ? scope : null });
	return c.redirect(`${back}#unread`);
};
app.post("/factory/runs/retry", member, settleRun("retry"));
app.post("/factory/runs/clear", member, settleRun("clear"));

// An open page's socket, told when anything the person can see changes.
app.get("/live", member, async (c) => {
	if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") return c.text("Expected a WebSocket.", 426);
	// Cookies ride along on a cross-site WebSocket too, and CSRF protection covers only forms.
	if (c.req.header("Origin") !== new URL(c.req.url).origin) return c.text("Cross-origin socket.", 403);
	return live.connect(c.env, c.get("person").githubId, c.req.raw);
});

app.post("/sign-out/everywhere", person, async (c) => {
	const me = c.get("person").githubId;
	// Sessions, hosts' tokens and approvals end in one batch, so no host approval lands after the approvals go and a
	// failure leaves the session to retry from. GitHub is asked last, since revoking there can fail: its token then acts
	// for nobody, and signing in again to sign out everywhere retries it.
	await c.env.DB.batch([auth.endSessions(c.env, me), ...records.revocations(c.env, me, null)]);
	await auth.revoke(c.env, me, Date.now());
	deleteCookie(c, SESSION, { prefix: "host", secure: true });
	return c.redirect("/");
});

/** How a host's `quest` pairs this site with a token to send it records. */
function Pairing(props: { origin: string }) {
	return (
		<>
			<p>
				Each host pairs with this site by running <code>quest login</code>, which shows a code to approve at{" "}
				<a href="/login">/login</a> and keeps the token it earns in <code>~/.config/quest/login.json</code>. Then{" "}
				<code>quest records install</code> starts the sender.
			</p>
			{props.origin !== "https://kixel.quest" && (
				<p>
					<code>quest</code> pairs with https://kixel.quest unless <code>QUEST_KIXEL_URL={props.origin}</code> names
					this site.
				</p>
			)}
		</>
	);
}

// The tokens a person's hosts use to send session records. Signing out everywhere revokes each one.
app.get("/tokens", person, async (c) => {
	c.header("Cache-Control", "no-store");
	const me = c.get("person");
	const reads = c.req.query("reads");
	const before = /^[0-9]{1,15}$/.test(reads ?? "") ? Number(reads) : null;
	const [held, kept] = await Promise.all([
		records.tokens(c.env, me.githubId),
		transcripts.setting(c.env, me.githubId, before),
	]);
	const date = (at: number) => new Date(at).toISOString().slice(0, 10);
	return c.html(
		<Page c={c} waiting={false}>
			<h2>Record tokens</h2>
			<p>
				<code>quest</code> sends each agent session's record here when it ends, with a token for its host.
			</p>
			<Pairing origin={new URL(c.req.url).origin} />
			<p class="meta">
				In a repository you can push to, <code>quest</code> also reads pull request, claim, and wait state here with a
				token, from the index where it can and from GitHub on the App's rate limit where not, so it draws nothing on
				yours. Anywhere else it reads GitHub as you.
			</p>
			<Tiles>
				<Tile value={held.length} label={held.length === 1 ? "token" : "tokens"} />
			</Tiles>
			{held.length === 0 && (
				<p class="text-muted">
					No tokens yet: run <code>quest login</code> on each host.
				</p>
			)}
			<ul class="items">
				{held.map((token) => (
					<li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
						<div>
							<strong>{token.label}</strong>
							<div class="meta">
								made {date(token.createdAt)}, {token.usedAt === null ? "never used" : `last used ${date(token.usedAt)}`}
							</div>
						</div>
						<form
							method="post"
							action={`/tokens/${token.id}/revoke`}
							data-confirm={`Revoke ${token.label}'s token? That host stops sending records until it pairs with a new token.`}
						>
							<button type="submit" class={BUTTON.danger}>
								Revoke
							</button>
						</form>
					</li>
				))}
			</ul>
			<TranscriptSetting setting={kept} date={date} />
		</Page>,
	);
});

/** Whether a person's sessions' transcripts are stored, who has read them, and the way to turn it off. */
function TranscriptSetting(props: { setting: transcripts.Setting; date: (at: number) => string }) {
	const { since, stored, reads, older } = props.setting;
	return (
		<>
			<h2 class="mt-8" id="transcripts">
				Transcripts
			</h2>
			<p>
				{since === null ? (
					<>
						Off. <code>quest login --transcripts</code> asks to store each of your sessions' full transcripts here;
						opting in on any host turns it on.
					</>
				) : (
					<>
						On since {props.date(since)}: Kixel Quest stores the full transcript of each of your sessions, sub-agents
						included, that any of your hosts uploads. <code>quest</code> uploads them from each host that opted in;
						<code>quest setup --no-transcripts</code> stops a host's uploads.
					</>
				)}
			</p>
			<p class="meta">
				Only you and, while this is on, the maintainers of each session's repository can read one, and each maintainer's
				read is listed below, newest first. Transcripts are kept as sent, so they hold whatever the session saw: tokens
				pasted into it and files from your machine included.
			</p>
			{stored && (
				<form
					method="post"
					action="/tokens/transcripts/off"
					data-confirm="Turn transcripts off and delete every one you sent? Hosts stop uploading them, and the deleted ones can't be recovered."
				>
					<button type="submit" class={BUTTON.danger}>
						{since === null ? "Delete the transcripts left" : "Turn off and delete them"}
					</button>
				</form>
			)}
			{reads.length > 0 && (
				<>
					<h3 class="mt-6">Read by maintainers</h3>
					<ul class="items">
						{reads.map((read) => (
							<li>
								<strong>{read.reader}</strong> read {read.harness} session <code class="break-all">{read.session}</code>
								<div class="meta">{[read.repository, props.date(read.at)].filter(Boolean).join(", ")}</div>
							</li>
						))}
					</ul>
					{older !== null && <a href={`/tokens?reads=${older}#transcripts`}>Older reads</a>}
				</>
			)}
		</>
	);
}

app.post("/tokens/transcripts/off", person, async (c) => {
	await transcripts.turnOff(c.env, c.get("person").githubId, Date.now());
	return c.redirect("/tokens");
});

app.post("/tokens/:id{[0-9]+}/revoke", person, async (c) => {
	await records.revoke(c.env, c.get("person").githubId, Number(c.req.param("id")));
	return c.redirect("/tokens");
});

/** The alert keys a person's repositories post with, and minting one, with the secret of one just minted. */
async function AlertKeys(props: { c: Ctx; minted?: { secret: string; key: incidents.Key }; error?: string }) {
	const { c } = props;
	const me = visitor(c);
	const [held, maintained] = await Promise.all([
		incidents.keys(c.env, me.githubId),
		fanout.repositories(c.env, me.githubId, Access.maintain),
	]);
	const date = (at: number) => new Date(at).toISOString().slice(0, 10);
	const origin = new URL(c.req.url).origin;
	return (
		<Page c={c} title="Alert keys">
			<h2>Alert keys</h2>
			<p>
				A service, host, or job posts each operational alert to <code>POST {origin}/alerts</code> with a key minted
				here, bound to one repository and one source. Repeated alerts with the same fingerprint count toward one open
				incident of that repository.
			</p>
			{props.error !== undefined && <Callout tone="danger">{props.error}</Callout>}
			{props.minted !== undefined && (
				<Callout tone="success" title={`Key for ${props.minted.key.repository} as ${props.minted.key.source}`}>
					<p>Copy it now: only its hash is kept, so it is never shown again.</p>
					<pre class="break-all whitespace-pre-wrap">{props.minted.secret}</pre>
					<pre class="break-all whitespace-pre-wrap">
						{`curl -fsS ${origin}/alerts -H "Authorization: Bearer $ALERT_KEY" \\
\t-d '{"env": "prod", "severity": "critical", "fingerprint": "healthcheck", "title": "Health check failing", "detail": "..."}'`}
					</pre>
				</Callout>
			)}
			{maintained.length === 0 ? (
				<p class="text-muted">You maintain no repository here, so you can mint no key.</p>
			) : (
				<form method="post" action="/alerts/keys" class="mt-4 flex flex-wrap items-end gap-2">
					<label>
						Repository{" "}
						<select name="repository" required>
							{maintained.map((repo) => (
								<option value={String(repo.id)}>
									{repo.owner}/{repo.name}
								</option>
							))}
						</select>
					</label>
					<label>
						Source <input name="source" required placeholder="probe:prod" pattern="[a-z0-9][a-z0-9._:\/\-]{0,63}" />
					</label>
					<label>
						Label <input name="label" required maxlength={100} placeholder="uptime probe on host-1" />
					</label>
					<button type="submit" class={BUTTON.primary}>
						Mint key
					</button>
				</form>
			)}
			{held.length > 0 && (
				<ul class="items mt-6">
					{held.map((key) => (
						<li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
							<div>
								<strong>{key.label}</strong> <code>{key.source}</code> in {key.repository}
								<div class="meta">
									{[
										`made ${date(key.createdAt)}${key.createdBy === null ? "" : ` by ${key.createdBy}`}`,
										key.lastUsedAt === null ? "never used" : `last used ${date(key.lastUsedAt)}`,
										key.revokedAt === null ? null : `revoked ${date(key.revokedAt)}`,
										key.revokedAt === null && key.moved
											? "inactive: the repository moved to another account than it was minted under"
											: null,
									]
										.filter(Boolean)
										.join(", ")}
								</div>
							</div>
							{key.revokedAt === null && (
								<form
									method="post"
									action={`/alerts/keys/${key.id}/revoke`}
									data-confirm={`Revoke ${key.label}? Its alerts are refused from then on.`}
								>
									<button type="submit" class={BUTTON.danger}>
										Revoke
									</button>
								</form>
							)}
						</li>
					))}
				</ul>
			)}
		</Page>
	);
}

app.get("/alerts/keys", member, async (c) => c.html(<AlertKeys c={c} />));

// Answered with the page, not a redirect, so the secret is shown once and kept nowhere.
app.post("/alerts/keys", member, async (c) => {
	const form = await readForm(c);
	const repository = Number(form.get("repository"));
	if (!Number.isSafeInteger(repository) || repository <= 0)
		return c.html(<AlertKeys c={c} error="Pick a repository." />, 400);
	const asked = {
		repositoryId: repository,
		source: String(form.get("source") ?? ""),
		label: String(form.get("label") ?? ""),
	};
	const minted = await incidents.mint(c.env, viewing(c), asked, Date.now());
	if ("error" in minted) return c.html(<AlertKeys c={c} error={minted.error} />, 400);
	const key = (await incidents.keys(c.env, viewing(c))).find((k) => k.id === minted.id);
	if (key === undefined) throw new Error(`alert key ${minted.id} is not listed after minting it`);
	return c.html(<AlertKeys c={c} minted={{ secret: minted.secret, key }} />);
});

app.post("/alerts/keys/:id{[0-9]+}/revoke", member, async (c) => {
	await incidents.revoke(c.env, viewing(c), Number(c.req.param("id")), Date.now());
	return c.redirect("/alerts/keys", 303);
});

/** Where a `quest login` code is approved, signing in first. */
function LoginForm(props: { code: string; error?: string }) {
	return (
		<>
			<h2>Approve a host</h2>
			<p>
				Approve only a code your own <code>quest login</code> shows right now. The host it runs on then acts here as you
				until you revoke it on <a href="/tokens">Tokens</a>: it posts its sessions, and in each repository you can push
				to, private ones included, it reads through Kixel Quest. If you agreed there to store your transcripts, it also
				uploads each session's full transcript; turn that off on <a href="/tokens">Tokens</a>.
			</p>
			{props.error && (
				<Callout tone="danger">
					<p>{props.error}</p>
				</Callout>
			)}
			<form method="post" action="/login" class="mt-4 flex flex-wrap gap-2">
				<input
					name="code"
					value={props.code}
					placeholder="XXXX-XXXX"
					required
					autocomplete="off"
					aria-label="Code"
					class="min-w-0 flex-1 font-mono uppercase sm:max-w-xs"
				/>
				<button type="submit" class={BUTTON.primary}>
					Approve
				</button>
			</form>
		</>
	);
}

// Never prefilled from a link: a code the person types is one their own terminal showed them, where one in a link may be
// an attacker's, approved with a single tap.
app.get("/login", person, async (c) => {
	return c.html(
		<Page c={c} title="Approve a host" waiting={false}>
			<LoginForm code="" />
		</Page>,
	);
});

app.post("/login", person, async (c) => {
	const code = (await readForm(c)).get("code");
	c.header("Cache-Control", "no-store");
	const session = getCookie(c, SESSION, "host") ?? "";
	if (await login.approve(c.env, { githubId: c.get("person").githubId, session }, code, Date.now()))
		return c.html(
			<Page c={c} title="Approved" waiting={false}>
				<h2>Approved</h2>
				<p>
					Back in your terminal, <code>quest login</code> finishes within a few seconds. If it keeps waiting, the code
					was mistyped, or you approved another host's code before this one collected its token, which replaces it:
					enter it again on this page.
				</p>
			</Page>,
		);
	return c.html(
		<Page c={c} title="Approve a host" waiting={false}>
			<LoginForm
				code={typeof code === "string" ? code : ""}
				error="That is not a code quest login shows, or someone else approved it. Run quest login again for a new one."
			/>
		</Page>,
		400,
	);
});

app.get("/people", admin, async (c) => {
	const [people, accounts, pending] = await Promise.all([
		auth.people(c.env),
		repos.accounts(c.env),
		repos.pending(c.env),
	]);
	return c.html(
		<Page c={c} waiting={false}>
			<h2>People</h2>
			<p>
				Anyone with a GitHub account can sign in to approve <code>quest login</code> and manage their tokens; only
				members of the allowed accounts below see dashboards, stats, and the repositories of the accounts they belong
				to. The inbox, queue, and merge cards of a repository are its account's owners'; this deployment's admins also
				manage the pages below.
			</p>
			<Tiles>
				<Tile value={people.total} label={people.total === 1 ? "person signed in" : "people signed in"} />
				<Tile value={people.admins.length} label={people.admins.length === 1 ? "admin" : "admins"} tone="info" />
			</Tiles>
			<p class="meta">Admins: {people.admins.join(", ")}</p>
			<h2 class="mt-10">Accounts</h2>
			<p>
				Only members of these users and organizations see dashboards and stats, and only the App's installations on them
				are indexed. Removing one drops everything its installations indexed and revokes its members' dashboard access.
			</p>
			<ul class="items">
				{accounts.map((a) => (
					<li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
						<strong>{a.login}</strong>
						{/* Opens the page confirming what removal deletes. */}
						<form method="get" action={`/accounts/${a.githubId}/remove`}>
							<button type="submit" class={BUTTON.danger}>
								Remove
							</button>
						</form>
					</li>
				))}
			</ul>
			<form method="post" action="/accounts" class="mt-4 flex flex-wrap gap-2">
				<input
					name="login"
					placeholder="GitHub user or organization"
					required
					aria-label="GitHub user or organization"
					class="min-w-0 flex-1 sm:max-w-xs"
				/>
				<button type="submit" class={BUTTON.primary}>
					Allow
				</button>
			</form>
			<h3>Pending installations</h3>
			{pending.length === 0 ? (
				<p class="text-muted">None.</p>
			) : (
				<>
					<p>Installed on accounts not allowed, so nothing of their repositories is read.</p>
					<ul class="items">
						{pending.map((p) => (
							<li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
								<span>
									<strong>{p.account}</strong>{" "}
									<span class="meta">
										installed {new Date(p.installedAt).toISOString().slice(0, 10)}
										{p.installer !== null && ` by ${p.installer}`}
									</span>
								</span>
								{p.allowable ? (
									<form method="post" action={`/pending/${p.id}/allow`}>
										<button type="submit">Allow {p.account}</button>
									</form>
								) : (
									<Badge tone="neutral">An enterprise, which cannot be allowed</Badge>
								)}
							</li>
						))}
					</ul>
				</>
			)}
		</Page>,
	);
});

/** The GitHub user or organization a form's `login` names, looked up as the admin, or the response saying why not. */
async function lookup(c: Ctx, now: number): Promise<github.User | Response> {
	const login = (await readForm(c)).get("login");
	if (!isLogin(login)) return c.text("Not a GitHub login.", 400);
	return (await account(c.env, c.get("person").githubId, login, now)) ?? c.text(`No GitHub account ${login}.`, 400);
}

/** Whether `login` is shaped like a GitHub login. */
function isLogin(login: unknown): login is string {
	return typeof login === "string" && /^[A-Za-z0-9-]{1,39}$/.test(login);
}

/**
 * The GitHub user or organization that holds `login` now, looked up with person `me`'s GitHub sign-in; null when
 * GitHub names none. Throws {@link auth.SignedOut} when Kixel Quest holds no sign-in of theirs that GitHub takes.
 */
async function account(env: Env, me: number, login: string, now: number): Promise<github.User | null> {
	const token = await auth.userToken(env, me, now);
	try {
		return await github.userByLogin(token, login);
	} catch (err) {
		if (!(err instanceof github.GitHubError)) throw err;
		if (err.status === 404) return null;
		if (err.status === 401) return auth.rejected(env, me, token);
		throw err;
	}
}

app.post("/accounts", admin, async (c) => {
	const now = Date.now();
	const account = await lookup(c, now);
	if (account instanceof Response) return account;
	await repos.allow(c.env, { githubId: account.id, login: account.login }, now);
	return c.redirect("/people");
});

// Removing an account deletes what its repositories indexed, answers not yet recorded on GitHub included, so it is
// confirmed on a page that says so first.
app.get("/accounts/:id/remove", admin, async (c) => {
	const id = Number(c.req.param("id"));
	if (!Number.isSafeInteger(id)) return c.notFound();
	const account = (await repos.accounts(c.env)).find((a) => a.githubId === id);
	if (!account) return c.notFound();
	const indexed = await repos.listOf(c.env, id);
	return c.html(
		<Page c={c} title={`Remove ${account.login}`}>
			<h2>Remove {account.login}?</h2>
			<Callout tone="danger">
				<p>
					Its installations stop being indexed and wait under Pending installations. Everything indexed from{" "}
					{indexed.length === 0
						? "them, which is nothing now,"
						: `its ${indexed.length} ${indexed.length === 1 ? "repository" : "repositories"}`}{" "}
					is deleted, including prompts and any answers not yet recorded on GitHub. Allowing it again indexes the
					repositories again, but not those answers.
				</p>
				{indexed.length > 0 && (
					<ul>
						{indexed.map((r) => (
							<li>{r.name}</li>
						))}
					</ul>
				)}
			</Callout>
			<form method="post" action={`/accounts/${id}/remove`} class="flex flex-wrap items-center gap-3">
				<button type="submit" class={BUTTON.danger}>
					Remove {account.login}
				</button>
				<a href="/people">Cancel</a>
			</form>
		</Page>,
	);
});

app.post("/accounts/:id/remove", admin, async (c) => {
	const id = Number(c.req.param("id"));
	if (!Number.isSafeInteger(id)) return c.notFound();
	await repos.disallow(c.env, id, Date.now());
	return c.redirect("/people");
});

app.post("/pending/:id/allow", admin, async (c) => {
	const id = Number(c.req.param("id"));
	if (!Number.isSafeInteger(id) || !(await repos.allowPending(c.env, id, Date.now()))) return c.notFound();
	return c.redirect("/people");
});

// A repository's share of the webhook index's REST spend, for an admin measuring a rollout.
app.get("/repos/:id/webhook-spend", async (c) => {
	const now = Date.now();
	const holder = await records.bearer(c.env, c.req.header("Authorization"), now);
	if (!holder) return c.json({ error: "Not a token." }, 401);
	if (!holder.member) return c.notFound();
	const admin = await c.env.DB.prepare("SELECT 1 FROM people WHERE github_id = ? AND admin = 1")
		.bind(holder.githubId)
		.first();
	if (!admin) return c.notFound();

	const id = Number(c.req.param("id"));
	const from = Number(c.req.query("from"));
	const to = Number(c.req.query("to"));
	if (
		![id, from, to].every(Number.isSafeInteger) ||
		id <= 0 ||
		from <= 0 ||
		from >= to ||
		to - from > spend.RETENTION / 1000
	)
		return c.json({ error: "Use a repository ID and a window of up to seven days in epoch seconds." }, 400);

	const repo = await c.env.DB.prepare("SELECT id, owner, name FROM repositories WHERE id = ?").bind(id).first();
	if (!repo) return c.notFound();
	const { results } = await fanout
		.index(c.env, id)
		.prepare(
			`SELECT installation_id, trigger, route, SUM(requests) AS paid, SUM(free) AS free
			FROM github_webhook_routes WHERE reset > ?1 AND reset <= ?2
			GROUP BY installation_id, trigger, route ORDER BY paid DESC, trigger, route`,
		)
		.bind(from, to)
		.all();
	return c.json({ repository: repo, routes: results }, 200, { "Cache-Control": "no-store" });
});

// Which repositories are indexed is the App's installation, chosen on GitHub: its user token cannot reach a private
// repository before the App does, so the app cannot add one itself.
/**
 * The App's slug as GitHub last answered it in this data center, read again after the page answers, so the page never
 * waits on GitHub; null until it first answers. GitHub's, not one stored at creation, so renaming the App on GitHub moves
 * the link with it.
 */
async function appSlug(c: Ctx, app: Credentials): Promise<string | null> {
	const key = `${new URL(c.req.url).origin}/.kept/app/slug`;
	c.executionCtx.waitUntil(
		(async () => {
			try {
				const { slug } = await (await appClient(app, Date.now())).get<{ slug: string }>("/app");
				await caches.default.put(key, new Response(slug, { headers: { "Cache-Control": "max-age=86400" } }));
			} catch (err) {
				// A GitHub error only costs the link.
				if (!(err instanceof github.GitHubError)) throw err;
			}
		})(),
	);
	return (await caches.default.match(key))?.text() ?? null;
}

app.get("/repos", admin, async (c) => {
	const app = await credentials(c.env);
	if (!app) throw new Error("no GitHub App yet: open the home page to create it");
	const now = Date.now();
	const [slug, indexed, blocked, spent, asked] = await Promise.all([
		appSlug(c, app),
		repos.list(c.env),
		repos.blockedSlugs(c.env),
		spend.spent(c.env, now),
		spend.asked(c.env),
	]);
	const failing = indexed.filter((r) => r.error).length;
	const utc = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
	return c.html(
		<Page c={c} waiting={false}>
			<h2>Repositories</h2>
			<h3>Indexed from GitHub</h3>
			<p>
				Kixel Quest indexes every repository the App is installed on, on the accounts <a href="/people">allowed</a>.{" "}
				{slug === null ? (
					"GitHub has yet to answer with the App's install link; reload to see it."
				) : (
					<>
						<a href={`${github.GITHUB}/apps/${encodeURIComponent(slug)}/installations/new`}>
							Add or remove repositories on GitHub
						</a>
						.
					</>
				)}
			</p>
			<form method="post" action="/repos/slug" class="mt-4 flex flex-wrap gap-2">
				<label>
					GitHub repository ID <input name="id" inputmode="numeric" required />
				</label>
				<label>
					Short slug <input name="slug" required />
				</label>
				<button type="submit">Reserve slug</button>
				<button type="submit" name="release" value="1" formnovalidate>
					Release unused reservation
				</button>
			</form>
			<p class="meta">Reserve a slug for a repository whose name collides. The next installation refresh applies it.</p>
			{blocked.length > 0 && (
				<ul class="items">
					{blocked.map((r) => (
						<li>
							{r.owner}/{r.name} (ID {r.id}) needs an available short slug.
						</li>
					))}
				</ul>
			)}
			<Tiles>
				<Tile value={indexed.length} label="indexed" />
				<Tile value={failing} label="failing to read" tone="danger" />
				<Tile value={indexed.filter((r) => r.indexedAt === null).length} label="still indexing" tone="info" />
			</Tiles>
			<ul class="items">
				{indexed.map((r) => (
					<li>
						<span class="flex flex-wrap items-center gap-2">
							<strong>
								{r.owner}/{r.name}
							</strong>
							{r.slug && <span class="text-muted">/{r.slug}</span>}
							{r.error ? (
								<Badge tone="danger">failing</Badge>
							) : r.indexedAt === null ? (
								<Badge tone="info">indexing</Badge>
							) : null}
						</span>
						{r.error && (
							<div class="mt-1 text-sm text-danger-ink">
								<Failure error={r.error} />
							</div>
						)}
					</li>
				))}
			</ul>
			<h3>GitHub REST limit</h3>
			<p class="meta">
				What spent each installation's hourly limit in the last day: the Worker's own requests by caller, and what the
				limit reported used beyond them, which GitHub tokens outside the Worker spend.
			</p>
			<Table>
				<thead>
					<tr>
						<th>Installation</th>
						<th class="text-end">Used</th>
						<th>Window</th>
						<th>Over the day</th>
					</tr>
				</thead>
				<tbody>
					{spent.map((s) => (
						<tr>
							<td class="font-medium">{s.account}</td>
							{s.latest === null ? (
								<td colspan={3} class="text-muted">
									No requests counted yet
								</td>
							) : (
								<>
									<td class="text-end whitespace-nowrap">
										{s.latest.used} of {s.latest.quota}
									</td>
									<td class="whitespace-nowrap">
										{s.latest.reset * 1000 > now ? "resets" : "reset"} {utc(s.latest.reset * 1000)}
									</td>
									<td>
										{[...s.callers.map((x) => `${x.caller} ${x.requests}`), `outside the Worker ${s.outside}`].join(
											", ",
										)}
									</td>
								</>
							)}
						</tr>
					))}
				</tbody>
			</Table>
			<h3>Forge reads</h3>
			<p class="meta">
				Points of GitHub's limits each person's <code>forge</code> reads spent, REST and GraphQL across installations.
				{spend.RESERVE * 100}% of each installation's hourly limit is kept for the Worker's own callers.
			</p>
			{asked.length === 0 ? (
				<p class="text-muted">None in the last day.</p>
			) : (
				<Table>
					<thead>
						<tr>
							<th>Person</th>
							<th class="text-end">This hour</th>
							<th class="text-end">Over the day</th>
						</tr>
					</thead>
					<tbody>
						{asked.map((a) => (
							<tr>
								<td>{a.login}</td>
								<td class="text-end">{a.hour}</td>
								<td class="text-end">{a.day}</td>
							</tr>
						))}
					</tbody>
				</Table>
			)}
		</Page>,
	);
});

/** Where an inbox action returns: the inbox page it was taken from, so a deck moves on to the next item. */
function returnTo(c: Ctx): string {
	return triage.back(c.req.header("Referer"), new URL(c.req.url).origin);
}

app.get("/inbox", timing.timed, member, async (c) => {
	// The inbox shows private repository errors and decisions.
	c.header("Cache-Control", "no-store");
	const me = c.get("person");
	const query = triage.parse(c.req.query());
	if (typeof query === "string") return c.text(query, 400);
	// One repository's items, as the home page's rows open it; an unknown one, or any without an inbox, is not found.
	// Read from that repository's object alone, so another's failing does not fail its view.
	let only: number | null = null;
	if (query.repo !== null) {
		const name = query.repo;
		const repo = await timing.part("repository", () => inbox.repository(c.env, me.githubId, name));
		if (repo === null) return c.notFound();
		query.repo = repo.name;
		only = repo.id;
	}
	const now = Date.now();
	// Every page's header counts the inbox of every repository, which a one-repository page reads beside its own.
	const header = only === null ? null : waiting(c);
	// Only the history tab shows what left the queues; every tab counts what waits in each.
	const history = query.tab === "history";
	const [prompts, problems, ready, skipped, mine] = await Promise.all([
		timing.part("prompts", () => inbox.lists(c.env, me.githubId, history ? inbox.WHICH : ["waiting"], { now, only })),
		timing.part("problems", () => inbox.problems(c.env, me.githubId)),
		timing.part("ready", () => cards.list(c.env, me.githubId, "waiting", { only })),
		history ? timing.part("skipped", () => cards.list(c.env, me.githubId, "skipped", { only })) : [],
		// The repositories a one-repository page can switch to, named from D1 without reading their objects.
		only === null ? [] : timing.part("switch", () => fanout.repositories(c.env, me.githubId, Access.maintain)),
	]);
	const data = {
		waiting: prompts.waiting,
		deferred: prompts.deferred ?? [],
		answered: prompts.answered ?? [],
		recorded: prompts.recorded ?? [],
		returned: prompts.returned ?? [],
		ready,
		skipped,
		problems: problems.filter((p) => query.repo === null || p.repository === query.repo),
		unread: mine.filter((r) => r.id !== only).map((r) => `${r.owner}/${r.name}`),
	};
	return c.html(
		<Page c={c} live waiting={header ?? ready.length + prompts.waiting.length}>
			<Inbox data={data} query={query} />
		</Page>,
	);
});

const sha = (repository: string, commit: string | null) =>
	commit && <a href={`${github.GITHUB}/${repository}/commit/${commit}`}>{commit.slice(0, 7)}</a>;

/** How an entry joined the queue: a person's pick, the control plane's own pull request, or a low change. */
function picked(entry: queues.View["entries"][number]): string {
	switch (entry.source) {
		case "own":
			return entry.picked_by ?? "its own";
		case "class":
			return `merges on its own as low${entry.picked_by === null ? "" : ` under ${entry.picked_by}`}`;
		default:
			return `picked by ${entry.picked_by ?? "unknown"}`;
	}
}

/** What became of an entry, or where it stands. */
function standing(repository: string, entry: queues.View["entries"][number]): Child {
	switch (entry.state) {
		case "waiting":
			return `waiting on ${entry.detail}`;
		case "queued":
			return "queued for the next candidate";
		case "testing":
			return (
				<>
					testing in candidate {entry.candidate} as {sha(repository, entry.commit_sha)}
				</>
			);
		case "landed":
			return <>landed as {sha(repository, entry.commit_sha)}</>;
		case "dropped":
			return `dropped (${entry.reason}): ${entry.detail}`;
	}
}

type Entry = queues.View["entries"][number];

const ENTRY_TONES: Record<Entry["state"], Tone> = {
	waiting: "neutral",
	queued: "info",
	testing: "warning",
	landed: "success",
	dropped: "danger",
};

/** A candidate's required checks as pills, failing first: red failing, amber pending, green passed. */
function CheckPills(props: { checks: NonNullable<NonNullable<queues.View["candidate"]>["checks"]> }) {
	const { checks } = props;
	const all = [
		...checks.failing.map((name) => ({ name, tone: "danger" as const, state: "failing" })),
		...checks.pending.map((name) => ({ name, tone: "warning" as const, state: "pending" })),
		...checks.passed.map((name) => ({ name, tone: "success" as const, state: "passed" })),
	];
	if (all.length === 0) return <span class="text-sm text-muted">No required checks reported yet.</span>;
	return (
		<ul class="my-0 flex list-none flex-wrap gap-1.5 ps-0">
			{all.map((check) => (
				<li class="my-0 min-w-0">
					<Badge tone={check.tone} title={`${check.name}: ${check.state}`}>
						{check.tone === "danger" ? "✕ " : check.tone === "warning" ? "○ " : "✓ "}
						{check.name}
					</Badge>
				</li>
			))}
		</ul>
	);
}

/** One entry of a queue: its pull request, where it stands, and who put it there. */
function QueueEntry(props: { repository: string; entry: Entry; now: number }) {
	const { repository, entry, now } = props;
	return (
		<li class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
			<Badge tone={ENTRY_TONES[entry.state]}>{entry.state}</Badge>
			<a href={entry.url} class="min-w-0 font-medium">
				#{entry.number} {entry.title}
			</a>
			<div class="meta w-full">
				{standing(repository, entry)} · {picked(entry)}
				{(entry.state === "landed" || entry.state === "dropped") && ` · ${dashboard.ago(now, entry.updatedAt)}`}
			</div>
		</li>
	);
}

function QueueCard(props: { view: queues.View; now: number }) {
	const { view, now } = props;
	const active = view.entries.filter((e) => e.state !== "landed" && e.state !== "dropped");
	const done = view.entries.filter((e) => e.state === "landed" || e.state === "dropped");
	const landed = done.filter((e) => e.state === "landed").length;
	return (
		<Card tone={view.error ? "danger" : view.candidate ? "warning" : active.length > 0 ? "info" : undefined}>
			<div class="flex flex-wrap items-center gap-2">
				<h3 class="my-0 text-base">{view.repository}</h3>
				<Badge tone="neutral">{view.base}</Badge>
				{view.elsewhere ? (
					<Badge tone="neutral">another app's queue</Badge>
				) : view.error ? (
					<Badge tone="danger">not running</Badge>
				) : view.candidate ? (
					<Badge tone="warning">testing</Badge>
				) : active.length > 0 ? (
					<Badge tone="info">{active.length} in line</Badge>
				) : (
					<Badge tone="success">idle</Badge>
				)}
			</div>
			{view.elsewhere && <p class="my-2 text-sm text-muted">{view.elsewhere}.</p>}
			{view.error && (
				<Callout tone="danger" title="Not running">
					<Failure error={view.error} />
					{/* A refusal is about the base's rules, so this is where it is fixed; a failed pass retries on its own. */}
					{view.refused && (
						<a
							href={`${github.GITHUB}/${view.repository}/rules?${new URLSearchParams({ ref: `refs/heads/${view.base}` })}`}
						>
							{view.base}'s rules on GitHub
						</a>
					)}
				</Callout>
			)}
			{view.candidate && (
				<div class="my-3 rounded-lg border border-line bg-sunken p-3">
					<p class="my-0 mb-2 text-sm">
						Candidate {view.candidate.n}: {sha(view.repository, view.candidate.sha)} on {view.base} at{" "}
						{sha(view.repository, view.candidate.baseSha)}, {view.candidate.state}
					</p>
					{view.candidate.checks ? (
						<CheckPills checks={view.candidate.checks} />
					) : (
						<span class="text-sm text-muted">Its checks are not read yet.</span>
					)}
				</div>
			)}
			{active.length > 0 ? (
				<ol class="items list-none ps-0">
					{active.map((entry) => (
						<QueueEntry repository={view.repository} entry={entry} now={now} />
					))}
				</ol>
			) : (
				!view.elsewhere && <p class="text-sm text-muted">Nothing in line.</p>
			)}
			{done.length > 0 && (
				<details class="mt-2 text-sm">
					<summary class="text-muted">
						Recently: {landed} landed, {done.length - landed} dropped
					</summary>
					<ul class="items">
						{done.map((entry) => (
							<QueueEntry repository={view.repository} entry={entry} now={now} />
						))}
					</ul>
				</details>
			)}
		</Card>
	);
}

// Each queue's candidate and its checks as they run, its picks in line, and how recent ones left, live as they move:
// those of the repositories the person maintains.
app.get("/queue", timing.timed, member, async (c) => {
	c.header("Cache-Control", "no-store");
	const me = c.get("person");
	if (me.maintains.size === 0) return c.notFound();
	const now = Date.now();
	const header = waiting(c);
	// A broken queue leads, so its error is the first thing read.
	const views = (await timing.part("queues", () => queues.list(c.env, me.githubId))).sort(
		(a, b) => Number(b.error !== null) - Number(a.error !== null),
	);
	const broken = views.filter((v) => v.error !== null).length;
	const elsewhere = views.filter((v) => v.elsewhere !== null).length;
	const inLine = views.reduce(
		(sum, v) => sum + v.entries.filter((e) => e.state !== "landed" && e.state !== "dropped").length,
		0,
	);
	return c.html(
		<Page c={c} live waiting={header}>
			<h2>Queue</h2>
			<Live id="queue-summary">
				{views.length === 0 ? (
					<p>No base requires the {queues.GATE} check.</p>
				) : (
					<Tiles>
						<Tile value={views.length - broken - elsewhere} label="running" tone="success" />
						<Tile value={broken} label="not running" tone="danger" />
						{elsewhere > 0 && <Tile value={elsewhere} label="on another app's queue" tone="neutral" />}
						<Tile value={views.filter((v) => v.candidate).length} label="testing a candidate" tone="warning" />
						<Tile value={inLine} label="pull requests in line" tone="info" />
					</Tiles>
				)}
			</Live>
			{/* One region for every queue, so a base gaining or losing its gate, or a queue breaking, moves cards in place. */}
			<Live id="queues">
				{views.map((view) => (
					<QueueCard view={view} now={now} />
				))}
			</Live>
		</Page>,
	);
});

/**
 * Answers a prompt as the signed-in person, through its repository's object; a draft's needs their token to post
 * the comment. `kept` when an earlier answer GitHub already took was recorded instead, and `gone` when the prompt
 * no longer waits.
 */
async function answer(
	c: Ctx,
	prompt: inbox.Prompt,
	given: inbox.Answer,
	token: string | null,
): Promise<"answered" | "kept" | "gone" | { refused: string }> {
	const me = c.get("person");
	// Bound to the kind it was chosen for, since a decision's answer is no report of an action.
	const asked = { id: prompt.id, person: me.githubId, answer: given, kind: prompt.kind, now: Date.now() };
	const result = await repos.repository(c.env, prompt.repositoryId).answer({ ...asked, token });
	if (result === "signed-out") return auth.rejected(c.env, me.githubId, token ?? "");
	return result;
}

const KEPT = "An earlier answer was already posted on the draft, so it was recorded instead of this one.";

async function token(c: Ctx, prompts: inbox.Prompt[]): Promise<string | null> {
	if (prompts.every((prompt) => prompt.pull === null)) return null;
	return auth.userToken(c.env, c.get("person").githubId, Date.now());
}

// Takes the recommendation of each decision the page's preview showed, with the choice it showed, never one that arrived
// or changed since.
app.post("/inbox/recommended", member, async (c) => {
	const form = await readForm(c);
	if (form.has("id"))
		return c.text("This inbox page is out of date: reload it and take the recommendations again.", 409);
	// Each prompt by its repository and its id there, which another repository's prompt may share.
	const shown = new Map<string, string>();
	for (const value of form.getAll("take")) {
		const [, repo, id, choice] = /^(-?[0-9]+):([0-9]+):(.+)$/s.exec(String(value)) ?? [];
		if (repo === undefined || id === undefined || choice === undefined)
			return c.text(`Not a prompt shown: ${String(value)}`, 400);
		shown.set(`${Number(repo)}:${Number(id)}`, choice);
	}
	// Read from the repositories the page showed alone, so another's failing object does not stop the answers.
	const repositories = new Set([...shown.keys()].map((key) => Number(key.split(":")[0])));
	const listed = await Promise.all(
		[...repositories].map((only) => inbox.list(c.env, c.get("person").githubId, "waiting", { only })),
	);
	const chosen = listed.flat().filter((prompt) => {
		const choice = shown.get(`${prompt.repositoryId}:${prompt.id}`);
		return choice !== undefined && choice === inbox.recommended(prompt)?.choice;
	});
	const user = await token(c, chosen);
	const failed: string[] = [];
	const kept: string[] = [];
	// Each repository's object answers its own in turn; repositories answer at once.
	const byRepository = Map.groupBy(chosen, (prompt) => prompt.repositoryId);
	await Promise.all(
		[...byRepository.values()].map(async (prompts) => {
			for (const prompt of prompts) {
				const given = inbox.recommended(prompt);
				if (!given) continue;
				try {
					const result = await answer(c, prompt, given, user);
					if (result === "kept") kept.push(`${prompt.repository}: ${inbox.question(prompt)}`);
					else if (typeof result === "object")
						failed.push(`${prompt.repository}: ${inbox.question(prompt)}: not recorded, since ${result.refused}`);
				} catch (err) {
					if (err instanceof auth.SignedOut) throw err;
					console.error(err);
					failed.push(
						`${prompt.repository}: ${inbox.question(prompt)}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		}),
	);
	if (failed.length > 0 || kept.length > 0) {
		return c.html(
			<Page c={c}>
				<p>The rest were answered, but these were not:</p>
				<ul>
					{failed.map((line) => (
						<li>{line}</li>
					))}
					{kept.map((line) => (
						<li>
							{line}: {KEPT}
						</li>
					))}
				</ul>
				<p>
					<a href="/inbox">Back to the inbox</a>
				</p>
			</Page>,
			failed.length > 0 ? 502 : 409,
		);
	}
	return c.redirect(returnTo(c));
});

app.post("/inbox/:repo{[1-9][0-9]*}/:id{[0-9]+}", member, async (c) => {
	const [repo, id] = [Number(c.req.param("repo")), Number(c.req.param("id"))];
	const prompt = (await inbox.list(c.env, c.get("person").githubId, "waiting", { only: repo })).find(
		(p) => p.id === id,
	);
	if (!prompt)
		return c.text("That prompt no longer waits on you: it was answered, deferred, or its item was removed.", 404);
	const form = await readForm(c);
	const given = inbox.parseAnswer(prompt.options, form.get("choice"), form.get("text"));
	if (typeof given === "string") return c.text(given, 400);
	try {
		const result = await answer(c, prompt, given, await token(c, [prompt]));
		if (result === "kept") return c.text(KEPT, 409);
		if (typeof result === "object") return c.text(`Not recorded, since ${result.refused}`, 409);
		if (result === "gone") {
			return c.text("That prompt no longer waits on you: it was answered, or its item was removed.", 409);
		}
	} catch (err) {
		if (err instanceof auth.SignedOut) throw err;
		console.error(err);
		return c.text(`Not answered: ${err instanceof Error ? err.message : String(err)}`, 502);
	}
	return c.redirect(returnTo(c));
});

const MOVED = "That card changed: its pull request has a new head, or was merged, skipped, or closed. Look again.";

/** The pull request a card's tap names, when the person maintains its repository and so may act on its cards. */
function tapped(c: Ctx): { repositoryId: number; number: number } | null {
	const repositoryId = Number(c.req.param("repo"));
	if (!c.get("person").maintains.has(repositoryId)) return null;
	return { repositoryId, number: Number(c.req.param("number")) };
}

/** A tap's failure that is not GitHub refusing the person, as the page says it. */
function failed(c: Ctx, what: string, err: unknown): Response {
	if (err instanceof auth.SignedOut) throw err;
	console.error(err);
	return c.text(`${what}: ${err instanceof Error ? err.message : String(err)}`, 502);
}

// Merge: lands or picks the card as the person, or pushes its follow-up answers for a second tap on an ungated base.
app.post("/inbox/pulls/:repo{[1-9][0-9]*}/:number{[0-9]+}/merge", member, async (c) => {
	const at = tapped(c);
	if (!at) return c.notFound();
	const me = c.get("person");
	const form = await readForm(c);
	const card = await cards.find(c.env, fanout.index(c.env, at.repositoryId), at.repositoryId, at.number, "waiting");
	if (!card || card.head !== form.get("head") || card.base !== form.get("base")) return c.text(MOVED, 409);
	// A card with no Merge, as a fork's whose decisions offer no inputs, is refused before its answers are read.
	const refused = cards.blocked(card);
	if (refused !== null) return c.text(`Not merged, since ${refused}`, 409);
	const answered = cards.parseMerge(card, form);
	if (typeof answered === "string") return c.text(answered, 400);
	const now = Date.now();
	const tap = {
		number: at.number,
		person: me.githubId,
		head: card.head,
		base: card.base,
		shown: cards.shown(card),
		answered,
	};
	const token = await auth.userToken(c.env, me.githubId, now);
	try {
		const result = await repos.repository(c.env, at.repositoryId).merge(tap, token, now);
		if (result === "signed-out") return auth.rejected(c.env, me.githubId, token);
		if (result === "gone") return c.text(MOVED, 409);
		if (typeof result === "object") return c.text(`Not merged, since ${result.refused}`, 409);
	} catch (err) {
		return failed(c, "Not merged", err);
	}
	return c.redirect(returnTo(c));
});

// Skip: hides the card across new heads until someone lifts it, though only from the head it showed.
app.post("/inbox/pulls/:repo{[1-9][0-9]*}/:number{[0-9]+}/skip", member, async (c) => {
	const at = tapped(c);
	if (!at) return c.notFound();
	const head = (await readForm(c)).get("head");
	if (typeof head !== "string") return c.text("Not a card.", 400);
	const person = c.get("person").githubId;
	const done = await repos.repository(c.env, at.repositoryId).skip(at.number, person, head, Date.now());
	return done ? c.redirect(returnTo(c)) : c.text(MOVED, 409);
});

app.post("/inbox/pulls/:repo{[1-9][0-9]*}/:number{[0-9]+}/lift", member, async (c) => {
	const at = tapped(c);
	if (!at) return c.notFound();
	const person = c.get("person").githubId;
	const lifted = await repos.repository(c.env, at.repositoryId).lift(at.number, person);
	if (!lifted) return c.text("That card is no longer skipped.", 404);
	return c.redirect(returnTo(c));
});

// Delete: its own tap, never implied by another; comments who chose to, then closes the pull request, as the person.
app.post("/inbox/pulls/:repo{[1-9][0-9]*}/:number{[0-9]+}/delete", member, async (c) => {
	const at = tapped(c);
	if (!at) return c.notFound();
	const me = c.get("person");
	const head = (await readForm(c)).get("head");
	if (typeof head !== "string") return c.text("Not a card.", 400);
	const now = Date.now();
	const token = await auth.userToken(c.env, me.githubId, now);
	try {
		const result = await repos.repository(c.env, at.repositoryId).close(at.number, me.githubId, head, token, now);
		if (result === "signed-out") return auth.rejected(c.env, me.githubId, token);
		if (result === "gone") return c.text(MOVED, 409);
	} catch (err) {
		return failed(c, "Not closed", err);
	}
	return c.redirect(returnTo(c));
});

const DAY = 24 * 60 * 60 * 1000;

// Defers a waiting prompt for the signed-in person, for as many days as the form says.
app.post("/inbox/:repo{[1-9][0-9]*}/:id{[0-9]+}/defer", member, async (c) => {
	const form = await readForm(c);
	const days = Number(form.get("days"));
	if (!(inbox.DEFER_DAYS as readonly number[]).includes(days)) return c.text("Not a time to defer for.", 400);
	const kind = inbox.KINDS.find((k) => k === form.get("kind"));
	if (kind === undefined) return c.text("Not a kind of prompt.", 400);
	const asked = {
		person: c.get("person").githubId,
		repo: Number(c.req.param("repo")),
		id: Number(c.req.param("id")),
		kind,
		until: Date.now() + days * DAY,
	};
	if (!(await inbox.defer(c.env, asked)))
		return c.text(
			"That prompt no longer waits on you as shown: it was answered, changed, or removed. Look again.",
			404,
		);
	return c.redirect(returnTo(c));
});

// Brings a deferred prompt back into the signed-in person's inbox.
app.post("/inbox/:repo{[1-9][0-9]*}/:id{[0-9]+}/undefer", member, async (c) => {
	const [repo, id] = [Number(c.req.param("repo")), Number(c.req.param("id"))];
	if (!(await inbox.undefer(c.env, c.get("person").githubId, repo, id)))
		return c.text("That prompt is not deferred.", 404);
	return c.redirect(returnTo(c));
});

// Forgets a quest's answer that was not recorded because its item changed.
app.post("/inbox/:repo{[1-9][0-9]*}/:id{[0-9]+}/dismiss", member, async (c) => {
	const [repo, id] = [Number(c.req.param("repo")), Number(c.req.param("id"))];
	const person = c.get("person").githubId;
	const prompt = (await inbox.list(c.env, person, "returned", { only: repo })).find((p) => p.id === id);
	if (!prompt) return c.text("That answer is no longer in your inbox.", 404);
	const gone = await repos.repository(c.env, prompt.repositoryId).dismiss(id, person);
	if (!gone) return c.text("That answer is no longer in your inbox.", 404);
	return c.redirect(returnTo(c));
});

app.post("/repos/slug", admin, async (c) => {
	const form = await readForm(c);
	const id = numberOf(String(form.get("id") ?? ""));
	if (id === null) return c.text("Enter a numeric GitHub repository ID.", 400);
	if (form.get("release") === "1")
		return (await repos.releaseSlug(c.env, id))
			? c.redirect("/repos", 303)
			: c.text("That repository has no unused reservation.", 400);
	const error = await repos.chooseSlug(c.env, id, String(form.get("slug") ?? ""));
	return error ? c.text(error, 400) : c.redirect("/repos", 303);
});

shortLinks.register(app, signedIn);

app.onError((err, c) => {
	if (err instanceof HTTPException) return err.getResponse();
	// Not a failure of the site: GitHub could not confirm a membership, which `quest` retries on a 503.
	if (err instanceof auth.Unknown)
		return c.json({ error: err.message }, 503, { "Retry-After": String(err.retryAfter) });
	if (err instanceof auth.SignedOut) {
		deleteCookie(c, SESSION, { prefix: "host", secure: true });
		return c.redirect("/");
	}
	const ray = c.req.header("cf-ray");
	console.error(`${c.req.method} ${c.req.path} failed (ray ${ray ?? "none"}):`, err);
	// The route's own pattern, not the middleware every route runs under.
	const route = matchedRoutes(c).findLast((r) => r.path !== "*" && r.path !== "/*")?.path ?? "unmatched";
	alert.reportRequest({ route: `${c.req.method} ${route}`, version: c.env.VERSION.id, ray, error: err });
	return c.json({ error: err instanceof Error ? err.message : String(err), ray: ray ?? null }, 500);
});

export { Pager } from "./alert";

export { Live } from "./live";

export { Queue } from "./queue";
export { Log } from "./raw";
export { Installation } from "./repos";
export { Repository } from "./repository";
export { Runs } from "./runs";
export { Tokens } from "./tokens";

alert.watch();

export default {
	// The Nix cache shares the Worker for its tokens and repository index, but none of the site's routes.
	async fetch(request, env, ctx) {
		if (new URL(request.url).hostname !== nix.HOST) return app.fetch(request, env, ctx);
		let res: Response;
		try {
			res = await nix.serve(request, env, ctx);
		} catch (err) {
			// Paged as the site's routes are, since a broken cache only shows as every host building what it would fetch.
			const ray = request.headers.get("cf-ray") ?? undefined;
			const path = new URL(request.url).pathname;
			console.error(`the Nix cache failed: ${request.method} ${path} (ray ${ray ?? "none"}):`, err);
			alert.reportRequest({ route: `${request.method} nix`, version: env.VERSION.id, ray, error: err, pager: "nix" });
			res = new Response("Something went wrong.\n", { status: 500, headers: { "Cache-Control": "no-store" } });
		}
		res.headers.set(VERSION_HEADER, env.VERSION.id);
		return res;
	},
	async scheduled(_controller, env, ctx) {
		// The posts log, and each alerts log, is replayed for an entry whose derive failed after it was appended.
		const now = Date.now();
		// Read before this sweep's attempt can finish the first backfill.
		const backfilling = records.postIndexSeeded(env).then((seeded) => !seeded);
		const indexed = alert.checked(records.indexPosts(env));
		// When indexing fails, repository replay reads the unindexed tail directly.
		const posts = { indexed: indexed.catch(() => undefined), backfilling };
		const sweeps = [
			indexed,
			alert.checked(records.replayPosts(env)),
			alert.checked(repos.sweep(env, now, posts)),
			alert.checked(incidents.sweep(env)),
		];
		ctx.waitUntil(
			Promise.allSettled(sweeps).then((results) => {
				const failed = results.find((result) => result.status === "rejected");
				if (failed) throw failed.reason;
			}),
		);
	},
} satisfies ExportedHandler<Env>;
