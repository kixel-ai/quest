import { type ChangedFile, merge, riskFileId } from "@kixel-ai/quest-core/core";
import { type Context, Hono } from "hono";
import { fromBase64, sha256 } from "../src/crypto";
import { EVENTS } from "../src/github";

interface Token {
	userId: number;
	expiresAt: number;
}

/** A user access token's lifetime here: short, so a test crosses a refresh within its hour. */
export const TOKEN_LIFETIME = 60 * 60 * 1000;

/** A pull request as the fake keeps it. */
export interface FakePull {
	number: number;
	title: string;
	body: string | null;
	draft: boolean;
	state: "open" | "closed";
	merged: boolean;
	labels: string[];
	/** The head branch, and the commit it points at. */
	head: string;
	sha: string;
	user: string;
	/** Its author's GitHub id, kept from when it was opened, as a login renamed or taken later does not change it. */
	userId: number | null;
	/**
	 * Submitted reviews, oldest first, each of the head it was submitted on: by an App when `author` ends in `[bot]`,
	 * at `at` when given, else when the PR last changed.
	 */
	reviews: { author: string; state: string; commit: string; at?: string }[];
	/** Its review threads, each opened by a review's comment, oldest first. */
	threads?: FakeThread[];
	/** When auto-merge was enabled on it, picking it; null when not picked. */
	autoMerge: string | null;
	/** The head its auto-merge commit body pins, as `quest merge` writes it; null for none. */
	pinned: string | null;
	/** Who enabled its auto-merge, when not `alice`. */
	pickedBy?: string;
	/** GitHub's review decision: null when the base requires none. */
	reviewDecision: string | null;
	/** GitHub's merge state for a person's pick, `CLEAN` unless set. */
	mergeState?: string;
	/** Who merged it with `mergePullRequest`; unset for a merge any other way. */
	mergedBy?: string;
	/** The repository its head branch is in, as `owner/name`. */
	repository: string;
	/** The branch it merges into, when not the default branch. */
	base?: string;
	/** When it entered the merge queue; null when not queued. */
	queued: string | null;
	/** Comments on it, oldest first, each from a maintainer: `alice` unless another author is named. */
	comments: { body: string; at: string; author?: string }[];
	/** Reactions on its body, oldest first, each by `alice` unless another author is named. */
	reactions?: { content: string; at: string; author?: string }[];
	created: string;
	updated: string;
	/** The commit a merge made on the base; null until it merges. */
	mergeSha: string | null;
	/** Its timeline's pick and queue events, oldest first, as the issue events API lists them. */
	events: { event: string; at: string }[];
	/** The paths it changes, when not what its head changed since the default branch. */
	files?: string[];
}

/** A review thread: the review whose comment opened it, by index into the PR's reviews, and its comments. */
export interface FakeThread {
	review: number;
	path: string;
	line: number;
	start?: number;
	/** Its comments, oldest first; the first opens it, by the review's author. */
	comments: { author: string; body: string; at: string }[];
}

/** One job of a fake Actions run. */
export interface FakeJob {
	name: string;
	runner: string | null;
	started: string | null;
	completed: string | null;
	conclusion: string | null;
	/** Its log, which GitHub serves from storage; none answers 410, as once its retention passed. */
	log?: string;
	/** The messages of its check run's annotations. */
	annotations?: string[];
}

/** An Actions run at its latest attempt; one that only the queue reads needs no more than its id, head, and status. */
export interface FakeRun {
	id: number;
	sha: string;
	suite?: number;
	status: string;
	attempt?: number;
	event?: string;
	branch?: string | null;
	conclusion?: string | null;
	started?: string;
	/** When it was created, if before its latest attempt started, as for a rerun. */
	created?: string;
	/** When it last changed, which moves as it runs and completes; else when it started. */
	updated?: string;
	/** The PRs GitHub links it to. */
	pulls?: number[];
	jobs?: FakeJob[];
	/** The jobs of each attempt before its latest, by attempt from 1; one left out answers 404. */
	earlier?: FakeJob[][];
	/** When each attempt before its latest started, by attempt from 1; else when the latest did. */
	earlierStarted?: string[];
	/** The artifacts its attempts uploaded, which GitHub lists for the run as a whole. */
	artifacts?: FakeArtifact[];
	/** The owner of the fork its head is in, or null once that fork is deleted; none when it is the repository's own. */
	fork?: string | null;
	/** Its workflow's ID, 1 unless named. */
	workflow?: number;
	/** Its run title, `check` unless named; one an App triggered is of the workflow `Pullfrog`, as Pullfrog's are. */
	name?: string;
	/** Who triggered it, when an App did, as `pullfrog[bot]`. */
	actor?: string;
	/** Who started its latest attempt, when a person reran it; else its `actor`. */
	rerunBy?: string;
}

/** An Actions artifact: its zip archive, and when it was created. */
export interface FakeArtifact {
	id: number;
	name: string;
	zip: Uint8Array;
	created: string;
	expired?: boolean;
	/** Its listed size, when not its archive's. */
	size?: number;
}

/** The host GitHub's artifact downloads redirect to, as Azure blob storage. */
export const STORAGE_HOST = "storage.fake";

/** How many runs GitHub lists at most for a search by commit or creation time. */
const RUN_SEARCH_CAP = 1000;

// Some fixtures use alphanumeric commit names in place of hex IDs.
const suiteId = (sha: string) => 1 + Number.parseInt(sha.slice(0, 10), 36);

/** A check run on a commit, with its conclusion once complete. */
export interface FakeCheck {
	name: string;
	conclusion: string | null;
	/** The app that reported it, when not the fixed one tests set checks from. */
	app?: number;
	/** What it shows, as an app reports it. */
	output?: { title: string; summary: string };
}

/** A repository: its default branch's files, its other branches, its pull requests, and checks by commit. */
export interface FakeRepo {
	id: number;
	owner: string;
	name: string;
	defaultBranch: string;
	files: Map<string, string>;
	commit: string;
	branches: Map<string, string>;
	pulls: Map<number, FakePull>;
	checks: Map<string, FakeCheck[]>;
	/** The checks its rulesets require of a PR into the default branch, and into each of `gated`. */
	required: string[];
	/** Other branches its rulesets cover. */
	gated: Set<string>;
	/** Workflow files its rulesets require of a PR into the default branch, each by its repository's id. */
	workflows: { repositoryId: number; path: string }[];
	/** The app a required check must come from, by check name, when its rule names one. */
	requiredApps: Map<string, number>;
	/** Whether the App may bypass the default branch's ruleset, or is exempt from it. */
	bypass: boolean | "exempt";
	/** The merge methods a ruleset allows into the default branch, as GitHub names them; unset for no limit. */
	mergeMethods?: string[];
	/** A ruleset puts the default branch in GitHub's own merge queue. */
	mergeQueue?: boolean;
	/** A ruleset requires the default branch's history be linear. */
	linear?: boolean;
	/** Classic protection puts the default branch in GitHub's own merge queue, which no ruleset shows. */
	classicQueue?: boolean;
	/** The checks classic branch protection requires of the default branch; unset for none. */
	classic?: string[];
	/** Classic branch protection requires the default branch's history be linear. */
	classicLinear?: boolean;
	/** Actions runs, each on a commit, until cancelled or completed. */
	runs: FakeRun[];
	private: boolean;
	/** The users with explicit access to it, by login. */
	readers: Set<string>;
	/** Its settings allow auto-merge, which a pick needs. */
	autoMergeAllowed: boolean;
	/** The users who can push to it, by login; null when every user can. */
	writers: Set<string> | null;
	/** The users with admin permission on it, by login, among those who can push. */
	maintainers: Set<string>;
}

/** What a request for an installation token may carry. */
interface MintBody {
	repository_ids?: number[];
}

export interface FakeInstallation {
	/** The user's or organization's login. */
	account: string;
	repositories: Set<number>;
	suspended: boolean;
	/** When it was installed, when not at the start of 2030. */
	created?: string;
	/** An enterprise's id, when it is on that enterprise, whose slug `account` then is. */
	enterprise?: number;
}

/** One API request the Worker made, and the status the fake answered. */
export interface Logged {
	method: string;
	path: string;
	status: number;
	/** Whose token it carried: an installation's, a person's, or neither, as the App's own JWT. */
	by: "installation" | "person" | null;
}

/**
 * Just enough of github.com and api.github.com for the App manifest, OAuth, grant revocation, the App's
 * installations, git objects on a default branch, claim branches, and pull requests with what `quest status` reads
 * of them and the comments a person posts on them.
 */
export class FakeGitHub {
	readonly users = new Map<string, number>();
	/** Organizations by login, with their ids on GitHub so the migration's allow-list matches them. */
	readonly organizations = new Map([
		["kixel-ai", 355263551],
		["moq-dev", 248218914],
	]);
	readonly conversions = new Map<string, { owner: string; type: string }>();
	readonly clientId = "Iv23fake";
	readonly clientSecret = "fake-client-secret";
	pem = "-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----\n";
	readonly installations = new Map<number, FakeInstallation>();
	readonly repos = new Map<number, FakeRepo>();
	/** Issues by `<repository id>/<number>`, each with the labels it carries. */
	readonly issues = new Map<
		string,
		{ title: string; body: string; state: "OPEN" | "CLOSED"; repositoryId?: number; labels?: string[] }
	>();

	/** The commit run `id` ran on, which its check suite finishing names. */
	runSha(id: number): string {
		for (const repo of this.repos.values()) {
			const run = repo.runs.find((each) => each.id === id);
			if (run) return run.sha;
		}
		throw new Error(`no run ${id}`);
	}

	/** The Actions suite for the fixture runs grouped at a commit. */
	suite(sha: string, repoId?: number) {
		const repos = repoId === undefined ? [...this.repos.values()] : [this.repos.get(repoId)];
		const run = repos.flatMap((repo) => repo?.runs ?? []).find((run) => run.sha === sha);
		return { id: run?.suite ?? suiteId(sha), head_sha: sha, head_branch: run?.branch, app: { slug: "github-actions" } };
	}
	readonly log: Logged[] = [];
	/** Each fetch of an artifact from storage, and whether it carried a token, which must not leave GitHub. */
	readonly storage: { path: string; authorized: boolean }[] = [];
	#publicKey: CryptoKey | null = null;
	#installationTokens = new Map<string, { installationId: number; repositories: Set<number>; expiresAt: number }>();
	#objects = new Map<string, unknown>();
	/** Every commit's files and parents, by its id, and who made it through the API with their own token. */
	readonly commits = new Map<
		string,
		{ files: Map<string, string>; parents: string[]; message: string; author?: string }
	>();
	/** Every tree's files, by its id. */
	#trees = new Map<string, Map<string, string>>();
	readonly webhookSecret = "fake-webhook-secret";
	refreshes = 0;
	/** A repository request whose path contains this fails, as when GitHub has an outage. */
	down: string | null = null;
	/** What a request `down` names answers: a server error, which the client retries, or a refusal it does not. */
	downStatus: 502 | 422 = 502;
	/** Whether storage answers every fetch with a server error, as in an outage of its own. */
	storageDown = false;
	/** Whether listing a user's installations fails. */
	installationsDown = false;
	/** Whether revoking a grant fails, as when GitHub has an outage. */
	revokeDown = false;
	/** Whether renewing a user's token fails, as when GitHub has an outage. */
	refreshDown = false;
	/** Runs once as the next membership lookup is answered, for what happens during a read. */
	whileListing: (() => Promise<void>) | null = null;
	/** Each user's membership lookups, by login. */
	readonly listings = new Map<string, number>();
	/** Each user's membership lookups, by `org/login`. */
	readonly asked = new Map<string, number>();
	/** How many of the next lookups of a user by id fail, as an installation that cannot read them does. */
	nameFailures = 0;
	/** What a membership lookup answers for `org/login` instead of what the repositories say. */
	readonly memberships = new Map<string, "admin" | "member" | "pending" | "none" | "down">();
	/** Commit statuses by commit, newest first, each from the app with that slug. */
	readonly statuses = new Map<string, { context: string; state: string; app: string }[]>();
	/**
	 * The latest `quest review` status by commit, as `quest review` sets it: its state, description, the compare URL
	 * of the diff it binds to, when it was set, and its creator's login.
	 */
	readonly reviewStatuses = new Map<
		string,
		{ state: "SUCCESS" | "FAILURE"; description: string; targetUrl: string; createdAt: string; creator: string }
	>();
	/** Each `quest review` status by commit as its REST list names it, newest first: its id and its creator's id. */
	readonly orders = new Map<string, { id: number; creator: number; context?: string }[]>();
	/** A combined status by commit that differs from the list, as one read before a new status is posted. */
	readonly combined = new Map<string, { context: string; state: string }[]>();
	/** The App's slug as `GET /app` reports it; renaming the App on GitHub changes it. */
	slug = "kixel-quest";
	/** The events the App is subscribed to, as `GET /app` reports them. */
	events = [...EVENTS];
	/** GitHub Apps' IDs by slug. */
	readonly apps = new Map<string, number>();
	/** Each workflow dispatch, oldest first: its repository, workflow, the ref it was dispatched on, and its inputs. */
	readonly dispatches: { repository: number; workflow: number; ref: string; inputs?: Record<string, string> }[] = [];
	/** Each workflow's file, by its ID. */
	readonly workflowFiles = new Map<number, string>([[1, ".github/workflows/check.yml"]]);
	readonly workflowStates = new Map<number, string>();
	/** Whether a workflow may be dispatched; not when its file has no `workflow_dispatch` trigger. */
	dispatchable = true;
	/** A head's diff from its base, by head, so two heads can share one, as after a merge of the base; else its own. */
	readonly diffs = new Map<string, string>();
	/** Heads whose diff from a base GitHub refuses to serve, as one too large. */
	readonly undiffable = new Set<string>();
	/** Files every comparison lists besides its own, as when GitHub's list reaches its cap of 300. */
	compareFiles: ChangedFile[] = [];
	/** Paths committed as symlinks, whose text is the path they point at. */
	readonly symlinks = new Set<string>();
	/** Runs once, given the query, before the next GraphQL query is answered, as a push landing mid-read. */
	beforeGraphql: ((query: string) => void | Promise<void>) | null = null;
	/** GitHub answers each `updateRefs` mutation of `branch` with `error`, such as a rule the App does not bypass. */
	updateRefsError: { branch: string; error: { message: string; type?: string } } | null = null;
	/** Runs once before the next `updateRefs` mutation of `branch` is applied, as a push racing it. */
	beforeUpdateRefs: { branch: string; run: () => void } | null = null;
	/** The next `updateRefs` mutation of this branch is applied but answered 502, as when GitHub's answer is lost. */
	loseUpdateRefs: string | null = null;
	/** The next request matching it is carried out but answered 502, as when GitHub's answer is lost. */
	lose: ((method: string, path: string) => boolean) | null = null;
	/** Requests matching it are answered 429 with an hour's `Retry-After`, as when a rate limit is spent. */
	limit: ((method: string, path: string) => boolean) | null = null;
	/** Answers a request with the error it returns, if any, as a ruleset's refusal or a 403 rate limit. */
	refuse: ((method: string, path: string) => { status: 403 | 404 | 410 | 422; message: string } | null) | null = null;
	/** Runs before each request until it returns true, as something racing the queue's next call. */
	beforeRequest: ((method: string, path: string) => boolean | Promise<boolean>) | null = null;
	#codes = new Map<string, { userId: number; challenge: string; redirectUri: string }>();
	#access = new Map<string, Token>();
	#refresh = new Map<string, Token>();
	#next = 0;
	/** Milliseconds added to each pull request edit, so `updated_at` moves under a frozen clock. */
	#edits = 0;
	readonly app = new Hono();

	constructor() {
		this.app.use(async (c, next) => {
			if (await this.beforeRequest?.(c.req.method, c.req.path)) this.beforeRequest = null;
			const lose = this.lose?.(c.req.method, c.req.path) ?? false;
			if (lose) this.lose = null;
			if (this.limit?.(c.req.method, c.req.path))
				return c.json({ message: "API rate limit exceeded" }, 429, { "Retry-After": "3600" });
			const refused = this.refuse?.(c.req.method, c.req.path);
			if (refused) return c.json({ message: refused.message }, refused.status);
			await next();
			if (lose) c.res = new Response("lost", { status: 502 });
		});
		this.app.post("/app-manifests/:code/conversions", (c) => {
			const owner = this.conversions.get(c.req.param("code"));
			if (!owner) return c.json({ message: "Not Found" }, 404);
			this.conversions.delete(c.req.param("code"));
			return c.json(
				{
					id: 42,
					owner: { login: owner.owner, type: owner.type },
					client_id: this.clientId,
					client_secret: this.clientSecret,
					webhook_secret: this.webhookSecret,
					pem: this.pem,
				},
				201,
			);
		});

		this.app.post("/login/oauth/access_token", async (c) => {
			const body = await c.req.json<Record<string, string>>();
			if (body.client_id !== this.clientId || body.client_secret !== this.clientSecret) {
				return c.json({ error: "incorrect_client_credentials" });
			}
			let userId: number;
			if (body.grant_type === "refresh_token") {
				if (this.refreshDown) return c.json({ message: "Server Error" }, 502);
				const token = this.#refresh.get(body.refresh_token ?? "");
				this.#refresh.delete(body.refresh_token ?? "");
				if (!token || token.expiresAt <= Date.now()) return c.json({ error: "bad_refresh_token" });
				userId = token.userId;
				this.refreshes++;
			} else {
				const code = this.#codes.get(body.code ?? "");
				this.#codes.delete(body.code ?? "");
				if (
					!code ||
					code.redirectUri !== body.redirect_uri ||
					code.challenge !== (await sha256(body.code_verifier ?? ""))
				) {
					return c.json({ error: "bad_verification_code" });
				}
				userId = code.userId;
			}
			const access = `ghu_${++this.#next}`;
			const refresh = `ghr_${this.#next}`;
			this.#access.set(access, { userId, expiresAt: Date.now() + TOKEN_LIFETIME });
			this.#refresh.set(refresh, { userId, expiresAt: Date.now() + 180 * 24 * TOKEN_LIFETIME });
			return c.json({
				access_token: access,
				expires_in: TOKEN_LIFETIME / 1000,
				refresh_token: refresh,
				refresh_token_expires_in: (180 * 24 * TOKEN_LIFETIME) / 1000,
				token_type: "bearer",
				scope: "",
			});
		});

		this.app.get("/user", (c) => {
			const userId = this.#viewer(c.req.header("Authorization"));
			if (userId === null) return c.json({ message: "Bad credentials" }, 401);
			return c.json({ id: userId, login: this.#login(userId) });
		});

		this.app.get("/apps/:slug", (c) => {
			const id = this.apps.get(c.req.param("slug"));
			return id === undefined ? c.json({ message: "Not Found" }, 404) : c.json({ id, slug: c.req.param("slug") });
		});
		// A user by id, as an installation reads one: the login they bear now, whatever they bore when they signed in.
		this.app.get("/user/:id", (c) => {
			if (this.#token(c.req.header("Authorization")) === null) return c.json({ message: "Bad credentials" }, 401);
			if (this.nameFailures > 0) {
				this.nameFailures--;
				return c.json({ message: "Server Error" }, 502);
			}
			if (this.installationsDown) return c.json({ message: "Server Error" }, 502);
			const id = Number(c.req.param("id"));
			const login = [...this.users].find(([, known]) => known === id)?.[0];
			return login === undefined ? c.json({ message: "Not Found" }, 404) : c.json({ id, login });
		});
		this.app.get("/users/:login", (c) => {
			if (this.#viewer(c.req.header("Authorization")) === null) return c.json({ message: "Bad credentials" }, 401);
			// GitHub matches a login in any case, and answers with its own.
			const wanted = c.req.param("login").toLowerCase();
			const found = [...this.users, ...this.organizations].find(([login]) => login.toLowerCase() === wanted);
			if (found === undefined) return c.json({ message: "Not Found" }, 404);
			return c.json({ id: found[1], login: found[0] });
		});

		this.app.post("/app/installations/:id/access_tokens", async (c) => {
			if (!(await this.#app(c.req.header("Authorization")))) return c.json({ message: "Bad JWT" }, 401);
			const id = Number(c.req.param("id"));
			const installation = this.installations.get(id);
			if (!installation) return c.json({ message: "Not Found" }, 404);
			if (installation.suspended) return c.json({ message: "This installation has been suspended" }, 403);
			const body = (await c.req.text()) === "" ? {} : await c.req.json<MintBody>();
			// A token reaches the repositories its installation had when it was minted, or the ones it asks for.
			const asked = body.repository_ids;
			if (asked?.some((repo) => !installation.repositories.has(repo)))
				return c.json({ message: "Validation Failed" }, 422);
			const token = `ghs_${++this.#next}`;
			const expiresAt = Date.now() + TOKEN_LIFETIME;
			this.#installationTokens.set(token, {
				installationId: id,
				repositories: new Set(asked ?? installation.repositories),
				expiresAt,
			});
			return c.json({ token, expires_at: new Date(expiresAt).toISOString() }, 201);
		});

		const installed = (id: number, i: FakeInstallation) => {
			const suspended_at = i.suspended ? new Date().toISOString() : null;
			const created_at = i.created ?? "2030-01-01T00:00:00Z";
			if (i.enterprise !== undefined)
				return {
					id,
					account: { id: i.enterprise, slug: i.account },
					target_type: "Enterprise",
					created_at,
					suspended_at,
				};
			const accountId = this.organizations.get(i.account) ?? this.users.get(i.account);
			if (accountId === undefined)
				throw new Error(`installation ${id} is on ${i.account}, which the fake does not know`);
			return {
				id,
				account: { id: accountId, login: i.account },
				target_type: this.organizations.has(i.account) ? "Organization" : "User",
				created_at,
				suspended_at,
			};
		};
		this.app.get("/repositories/:id", (c) => {
			const repo = this.repos.get(Number(c.req.param("id")));
			const found = repo ? this.#reaches(c, repo) : null;
			if (!found) return c.json({ message: "Not Found" }, 404);
			return c.json({ id: found.id, full_name: `${found.owner}/${found.name}`, private: found.private });
		});
		const permission = (c: Context, repo: FakeRepo, login: string) => {
			if (this.down !== null && c.req.path.includes(this.down)) return this.#outage(c);
			const pushes = repo.writers === null || repo.writers.has(login);
			const permission = pushes && repo.maintainers.has(login) ? "admin" : pushes ? "write" : "read";
			return c.json({ permission, user: { login, id: this.users.get(login) } });
		};
		this.app.get("/repositories/:id/collaborators/:login/permission", (c) => {
			const repo = this.repos.get(Number(c.req.param("id")));
			const found = repo ? this.#reaches(c, repo) : null;
			return found ? permission(c, found, c.req.param("login")) : c.json({ message: "Not Found" }, 404);
		});
		this.app.get("/repositories/:id/commits/:sha/statuses", (c) => {
			const repo = this.repos.get(Number(c.req.param("id")));
			const found = repo ? this.#reaches(c, repo) : null;
			if (!found) return c.json({ message: "Not Found" }, 404);
			if (this.down !== null && c.req.path.includes(this.down)) return this.#outage(c);
			const all = (this.orders.get(c.req.param("sha")) ?? []).map(({ id, creator, context }) => ({
				id,
				context: context ?? "quest review",
				creator: { id: creator },
			}));
			const page = Number(c.req.query("page") ?? 1);
			const size = Number(c.req.query("per_page") ?? 30);
			return c.json(all.slice((page - 1) * size, page * size));
		});
		this.app.get("/app", async (c) => {
			if (!(await this.#app(c.req.header("Authorization")))) return c.json({ message: "Bad JWT" }, 401);
			return c.json({ id: 42, slug: this.slug, events: this.events });
		});
		this.app.get("/app/installations", async (c) => {
			if (!(await this.#app(c.req.header("Authorization")))) return c.json({ message: "Bad JWT" }, 401);
			return c.json([...this.installations].map(([id, i]) => installed(id, i)));
		});
		this.app.get("/app/installations/:id", async (c) => {
			if (!(await this.#app(c.req.header("Authorization")))) return c.json({ message: "Bad JWT" }, 401);
			const id = Number(c.req.param("id"));
			const installation = this.installations.get(id);
			return installation ? c.json(installed(id, installation)) : c.json({ message: "Not Found" }, 404);
		});

		this.app.get("/installation/repositories", (c) => {
			const token = this.#token(c.req.header("Authorization"));
			if (token === null) return c.json({ message: "Bad credentials" }, 401);
			const reached = this.installations.get(token.installationId)?.repositories ?? new Set();
			const repos = [...token.repositories].filter((id) => reached.has(id)).map((id) => this.#info(id));
			return c.json({ total_count: repos.length, repositories: repos });
		});

		// A person comments with their own token, so this is answered before the installation's routes below, which
		// take an installation's token.
		this.app.post("/repos/:owner/:name/issues/:number/comments", async (c, next) => {
			if (this.#token(c.req.header("Authorization")) !== null) return next();
			const userId = this.#viewer(c.req.header("Authorization"));
			if (userId === null) return c.json({ message: "Bad credentials" }, 401);
			if (this.down !== null && c.req.path.includes(this.down)) return this.#outage(c);
			const r = [...this.repos.values()].find(
				(r) => r.owner === c.req.param("owner") && r.name === c.req.param("name"),
			);
			const pull = r?.pulls.get(Number(c.req.param("number")));
			if (!r || !pull) return c.json({ message: "Not Found" }, 404);
			const { body } = await c.req.json<{ body: string }>();
			const at = new Date().toISOString();
			this.setPull(r.id, {
				number: pull.number,
				comments: [...pull.comments, { body, at, author: this.#login(userId) }],
			});
			return c.json({ body, user: { login: this.#login(userId) } }, 201);
		});
		// A person reads a PR's comments with their own token, oldest first; an installation's is answered below.
		this.app.get("/repos/:owner/:name/issues/:number/comments", (c, next) => {
			if (this.#token(c.req.header("Authorization")) !== null) return next();
			if (this.#viewer(c.req.header("Authorization")) === null) return c.json({ message: "Bad credentials" }, 401);
			const r = [...this.repos.values()].find(
				(r) => r.owner === c.req.param("owner") && r.name === c.req.param("name"),
			);
			const pull = r?.pulls.get(Number(c.req.param("number")));
			if (!r || !pull) return c.json({ message: "Not Found" }, 404);
			return c.json(
				this.#page(
					c,
					pull.comments.map((comment) => ({ body: comment.body, user: { login: comment.author ?? "alice" } })),
				),
			);
		});

		// A person's membership in an organization, as an installation with `Members: read` reads it: every user the fake
		// knows is an active member, and an owner where they maintain one of its repositories, unless `memberships` says
		// otherwise. An unknown user is a 404.
		this.app.get("/orgs/:org/memberships/:login", async (c) => {
			if (this.#token(c.req.header("Authorization")) === null) return c.json({ message: "Bad credentials" }, 401);
			const org = c.req.param("org");
			const login = c.req.param("login");
			this.listings.set(login, (this.listings.get(login) ?? 0) + 1);
			this.asked.set(`${org}/${login}`, (this.asked.get(`${org}/${login}`) ?? 0) + 1);
			const during = this.whileListing;
			this.whileListing = null;
			await during?.();
			if (this.installationsDown) return c.json({ message: "Server Error" }, 502);
			if (!this.users.has(login)) return c.json({ message: "Not Found" }, 404);
			const said = this.memberships.get(`${org}/${login}`);
			if (said === "none") return c.json({ message: "Not Found" }, 404);
			if (said === "down") return c.json({ message: "Server Error" }, 502);
			const admin =
				said === "admin" ||
				(said === undefined && [...this.repos.values()].some((r) => r.owner === org && r.maintainers.has(login)));
			return c.json({
				state: said === "pending" ? "pending" : "active",
				role: admin ? "admin" : "member",
				user: { id: this.users.get(login), login },
			});
		});

		const repo = this.app.basePath("/repos/:owner/:name");
		repo.use(async (c, next) => {
			const found = this.#repo(c);
			if (!found) return c.json({ message: "Not Found" }, 404);
			if (this.down !== null && c.req.path.includes(this.down)) return this.#outage(c);
			await next();
		});
		repo.get("/", (c) => c.json(this.#info((this.#repo(c) as FakeRepo).id)));
		repo.get("/pulls/:number/commits", (c) => {
			const pull = (this.#repo(c) as FakeRepo).pulls.get(Number(c.req.param("number")));
			return pull ? c.json([{ sha: pull.sha }]) : c.json({ message: "Not Found" }, 404);
		});
		repo.get("/git/ref/heads/*", async (c) => {
			const r = this.#repo(c) as FakeRepo;
			const branch = refName(c.req.path, "/git/ref/heads/");
			if (r.commit === "") return c.json({ message: "Git Repository is empty." }, 409);
			const sha = this.#branch(r, branch);
			if (sha === undefined) return c.json({ message: "Not Found" }, 404);
			return this.#conditional(c, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
		});
		repo.get("/collaborators/:login/permission", (c) => permission(c, this.#repo(c) as FakeRepo, c.req.param("login")));
		repo.post("/git/refs", async (c) => {
			const r = this.#repo(c) as FakeRepo;
			const { ref, sha } = await c.req.json<{ ref: string; sha: string }>();
			const branch = ref.replace(/^refs\/heads\//, "");
			if (this.#branch(r, branch) !== undefined) return c.json({ message: "Reference already exists" }, 422);
			this.#updateRef(r, branch, sha);
			return c.json({ ref, object: { sha } }, 201);
		});
		repo.patch("/git/refs/heads/*", async (c) => {
			const r = this.#repo(c) as FakeRepo;
			const branch = refName(c.req.path, "/git/refs/heads/");
			const { sha, force } = await c.req.json<{ sha: string; force?: boolean }>();
			const old = this.#branch(r, branch);
			if (old === undefined) return c.json({ message: "Reference does not exist" }, 422);
			if (!this.commits.has(sha)) return c.json({ message: "Object does not exist" }, 422);
			if (branch === r.defaultBranch && !r.bypass) return c.json({ message: "Repository rule violations found" }, 422);
			if (!force && !this.contains(sha, old)) return c.json({ message: "Update is not a fast forward" }, 422);
			this.#updateRef(r, branch, sha);
			return c.json({ ref: `refs/heads/${branch}`, object: { sha } });
		});
		repo.delete("/git/refs/heads/*", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const branch = refName(c.req.path, "/git/refs/heads/");
			if (branch === r.defaultBranch || !r.branches.delete(branch))
				return c.json({ message: "Reference does not exist" }, 422);
			return c.body(null, 204);
		});
		repo.post("/git/commits", async (c) => {
			const { message, tree, parents } = await c.req.json<{ message: string; tree: string; parents: string[] }>();
			const files = this.#trees.get(tree);
			if (!files || parents.some((p) => !this.commits.has(p))) return c.json({ message: "Object does not exist" }, 422);
			const sha = await this.#write(files, parents, message);
			const userId = this.#viewer(c.req.header("Authorization"));
			const made = this.commits.get(sha);
			if (made && userId !== null) made.author = this.#login(userId);
			return c.json({ sha, tree: { sha: tree }, parents: parents.map((p) => ({ sha: p })) }, 201);
		});
		// Files given by content on a base tree; a null sha deletes one.
		repo.post("/git/trees", async (c) => {
			const { base_tree, tree } = await c.req.json<{
				base_tree?: string;
				tree: { path: string; content?: string; sha?: string | null }[];
			}>();
			const files = new Map(base_tree === undefined ? [] : (this.#trees.get(base_tree) ?? []));
			if (base_tree !== undefined && !this.#trees.has(base_tree)) return c.json({ message: "Not Found" }, 404);
			for (const entry of tree) {
				if (entry.content !== undefined) files.set(entry.path, entry.content);
				else if (entry.sha === null) files.delete(entry.path);
				else return c.json({ message: "Validation Failed" }, 422);
			}
			return c.json({ sha: await this.#writeTree(files) }, 201);
		});
		// A person opens a pull request from a branch of the repository with their own token, or the App with its
		// installation's, as its bot.
		repo.post("/pulls", async (c) => {
			const r = this.#repo(c) as FakeRepo;
			const userId = this.#viewer(c.req.header("Authorization"));
			const user =
				userId !== null ? this.#login(userId) : this.#token(c.req.header("Authorization")) && `${this.slug}[bot]`;
			if (!user) return c.json({ message: "Resource not accessible by integration" }, 403);
			const { title, head, base, body } = await c.req.json<{
				title: string;
				head: string;
				base: string;
				body: string;
			}>();
			const sha = this.#branch(r, head);
			if (sha === undefined || base !== r.defaultBranch) return c.json({ message: "Validation Failed" }, 422);
			if ([...(body ?? "")].length > 65536) return c.json({ message: "Validation Failed: body is too long" }, 422);
			if ([...r.pulls.values()].some((p) => p.state === "open" && p.head === head))
				return c.json({ message: "A pull request already exists" }, 422);
			const number = Math.max(0, ...r.pulls.keys()) + 1;
			const pull = this.setPull(r.id, { number, title, head, sha, body, user });
			return c.json(this.#pull(r, pull), 201);
		});
		// A three-way merge: a file both sides changed merges by lines, and a delete against an edit conflicts.
		repo.post("/merges", async (c) => {
			const r = this.#repo(c) as FakeRepo;
			const { base, head, commit_message } = await c.req.json<{ base: string; head: string; commit_message: string }>();
			const ours = this.#branch(r, base);
			const theirs = this.#branch(r, head) ?? head;
			if (ours === undefined || !this.commits.has(theirs)) return c.json({ message: "Not Found" }, 404);
			if (this.contains(ours, theirs)) return c.body(null, 204);
			const merged = this.#threeWay(ours, theirs);
			if (merged === null) return c.json({ message: "Merge conflict" }, 409);
			const sha = await this.#write(merged, [ours, theirs], commit_message);
			this.#updateRef(r, base, sha);
			const tree = (this.#objects.get(`commits:${sha}`) as { tree: { sha: string } }).tree.sha;
			return c.json({ sha, commit: { tree: { sha: tree } }, parents: [{ sha: ours }, { sha: theirs }] }, 201);
		});
		// A branch's root tree, as GitHub resolves a ref in place of a tree's SHA.
		repo.get("/git/trees/refs/heads/*", (c) => {
			const sha = this.#branch(this.#repo(c) as FakeRepo, refName(c.req.path, "/git/trees/refs/heads/"));
			const commit = sha && (this.#objects.get(`commits:${sha}`) as { tree: { sha: string } } | undefined);
			const tree = commit && this.#objects.get(`trees:${commit.tree.sha}`);
			return tree ? c.json(tree) : c.json({ message: "Not Found" }, 404);
		});
		for (const kind of ["commits", "trees", "blobs"]) {
			repo.get(`/git/${kind}/:sha`, (c) => {
				const object = this.#objects.get(`${kind}:${c.req.param("sha")}`);
				return object ? c.json(object) : c.json({ message: "Not Found" }, 404);
			});
		}
		repo.get("/git/matching-refs/heads/quest/", async (c) => {
			const r = this.#repo(c) as FakeRepo;
			if (r.commit === "") return c.json({ message: "Git Repository is empty." }, 409);
			const refs = [...r.branches]
				.filter(([branch]) => branch.startsWith("quest/"))
				.map(([branch, sha]) => ({ ref: `refs/heads/${branch}`, object: { sha, type: "commit" } }));
			return this.#conditional(c, refs);
		});
		repo.get("/commits/:sha/check-runs", async (c) => {
			const runs = ((this.#repo(c) as FakeRepo).checks.get(c.req.param("sha")) ?? []).map((check, i) => ({
				id: i + 1,
				name: check.name,
				status: check.conclusion === null ? "in_progress" : "completed",
				conclusion: check.conclusion,
				app: { id: check.app ?? 15368 },
				output: check.output ?? { title: null, summary: null },
			}));
			const page = this.#page(c, runs);
			return this.#conditional(c, { total_count: runs.length, check_runs: page });
		});
		// The combined status keeps each context's latest, without who posted it; the list has every one, newest first.
		repo.get("/commits/:sha/status", async (c) => {
			const all = this.statuses.get(c.req.param("sha")) ?? [];
			const latest = all.filter((s, i) => all.findIndex((t) => t.context === s.context) === i);
			const statuses =
				this.combined.get(c.req.param("sha")) ?? latest.map(({ context, state }) => ({ context, state }));
			return this.#conditional(c, { state: "pending", sha: c.req.param("sha"), statuses });
		});
		repo.get("/commits/:sha/statuses", (c) =>
			c.json(
				(this.statuses.get(c.req.param("sha")) ?? []).map(({ context, state, app }) => ({
					context,
					state,
					creator: { login: `${app}[bot]`, type: "Bot" },
				})),
			),
		);
		// Classic branch protection only where a test sets it, on the default branch; a branch it lacks is not found.
		repo.get("/branches/:branch", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const branch = c.req.param("branch");
			if (branch !== r.defaultBranch && !r.branches.has(branch)) return c.json({ message: "Branch not found" }, 404);
			const protected_ = branch === r.defaultBranch && (r.classic !== undefined || r.classicLinear === true);
			return c.json({
				name: branch,
				protection: protected_
					? { enabled: true, required_status_checks: { contexts: r.classic ?? [], checks: [] } }
					: { enabled: false },
			});
		});
		repo.get("/branches/:branch/protection", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const branch = c.req.param("branch");
			if (branch !== r.defaultBranch || (r.classic === undefined && !r.classicLinear))
				return c.json({ message: "Branch not protected" }, 404);
			return c.json({ required_linear_history: { enabled: r.classicLinear === true } });
		});
		repo.get("/rules/branches/:branch", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const branch = c.req.param("branch");
			if (branch !== r.defaultBranch && !r.gated.has(branch)) return c.json([]);
			const required_status_checks = r.required.map((context) => {
				const app = r.requiredApps.get(context);
				return app === undefined ? { context } : { context, integration_id: app };
			});
			const workflows = branch === r.defaultBranch ? r.workflows : [];
			const methods = branch === r.defaultBranch ? r.mergeMethods : undefined;
			return c.json([
				...(branch === r.defaultBranch && r.mergeQueue ? [{ type: "merge_queue", parameters: {}, ruleset_id: 1 }] : []),
				...(methods ? [{ type: "pull_request", parameters: { allowed_merge_methods: methods }, ruleset_id: 1 }] : []),
				...(branch === r.defaultBranch && r.linear ? [{ type: "required_linear_history", ruleset_id: 1 }] : []),
				...(required_status_checks.length > 0
					? [{ type: "required_status_checks", parameters: { required_status_checks }, ruleset_id: 1 }]
					: []),
				...(workflows.length > 0
					? [
							{
								type: "workflows",
								parameters: {
									workflows: workflows.map((w) => ({ repository_id: w.repositoryId, path: w.path })),
								},
								ruleset_id: 1,
							},
						]
					: []),
			]);
		});
		repo.get("/actions/runs", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const sha = c.req.query("head_sha");
			const suite = c.req.query("check_suite_id");
			const range = c.req.query("created");
			const created = range === undefined ? undefined : /^(.+)\.\.(.+)$/.exec(range);
			if (created === null) return c.json({ message: `unsupported created ${range}` }, 422);
			const runs = r.runs
				.filter(
					(run) =>
						(sha === undefined || run.sha === sha) &&
						(suite === undefined || (run.suite ?? suiteId(run.sha)) === Number(suite)) &&
						(created === undefined ||
							(Date.parse(run.created ?? run.started ?? "") >= Date.parse(created[1] ?? "") &&
								Date.parse(run.created ?? run.started ?? "") <= Date.parse(created[2] ?? ""))),
				)
				.sort((a, b) => Date.parse(b.started ?? "") - Date.parse(a.started ?? ""));
			// Newest first, and past the cap GitHub leaves the rest out, however it is paged.
			const page = this.#page(c, runs.slice(0, RUN_SEARCH_CAP));
			return c.json({ total_count: runs.length, workflow_runs: page.map((run) => this.#run(r, run)) });
		});
		repo.get("/actions/runs/:id", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const run = r.runs.find((each) => each.id === Number(c.req.param("id")));
			return run ? c.json(this.#run(r, run)) : c.json({ message: "Not Found" }, 404);
		});
		repo.get("/actions/runs/:id/attempts/:attempt", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const run = this.#attempt(r, c.req.param("id"), c.req.param("attempt"));
			return run ? c.json(this.#run(r, run)) : c.json({ message: "Not Found" }, 404);
		});
		repo.get("/actions/runs/:id/attempts/:attempt/jobs", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const run = this.#attempt(r, c.req.param("id"), c.req.param("attempt"));
			if (!run) return c.json({ message: "Not Found" }, 404);
			const latest = (run.attempt ?? 1) === (r.runs.find((each) => each.id === run.id)?.attempt ?? 1);
			const jobs = (run.jobs ?? []).map((job, i) => ({
				id: this.#jobId(run.id, i, latest ? null : (run.attempt ?? 1)),
				name: job.name,
				status: job.completed === null ? "in_progress" : "completed",
				conclusion: job.conclusion,
				started_at: job.started,
				completed_at: job.completed,
				runner_name: job.runner,
				labels: ["self-hosted"],
			}));
			return c.json({ total_count: jobs.length, jobs: this.#page(c, jobs) });
		});
		repo.get("/actions/runs/:id/artifacts", (c) => {
			const run = (this.#repo(c) as FakeRepo).runs.find((r) => r.id === Number(c.req.param("id")));
			if (!run) return c.json({ message: "Not Found" }, 404);
			const artifacts = (run.artifacts ?? []).map((a) => ({
				id: a.id,
				name: a.name,
				size_in_bytes: a.size ?? a.zip.length,
				expired: a.expired ?? false,
				created_at: a.created,
				workflow_run: { id: run.id, head_sha: run.sha },
			}));
			return c.json({ total_count: artifacts.length, artifacts: this.#page(c, artifacts) });
		});
		// A job's check run shares its id.
		repo.get("/check-runs/:id/annotations", (c) => {
			const job = this.#job(Number(c.req.param("id")));
			if (job === undefined) return c.json({ message: "Not Found" }, 404);
			return c.json(
				this.#page(
					c,
					(job.annotations ?? []).map((message) => ({ message, annotation_level: "failure" })),
				),
			);
		});
		// A job's log, served from storage at a signed URL as an archive is.
		repo.get("/actions/jobs/:id/logs", (c) => {
			const job = this.#job(Number(c.req.param("id")));
			if (job === undefined) return c.json({ message: "Not Found" }, 404);
			if (job.log === undefined) return c.json({ message: "Gone" }, 410);
			return c.redirect(`https://${STORAGE_HOST}/logs/${c.req.param("id")}?sig=signed`, 302);
		});
		// The archive is served from storage at a signed URL, as GitHub's redirect to Azure is.
		repo.get("/actions/artifacts/:id/zip", (c) => {
			const id = Number(c.req.param("id"));
			const found = (this.#repo(c) as FakeRepo).runs.some((r) => r.artifacts?.some((a) => a.id === id && !a.expired));
			if (!found) return c.json({ message: "Not Found" }, 404);
			return c.redirect(`https://${STORAGE_HOST}/artifacts/${id}?sig=signed`, 302);
		});
		repo.post("/actions/runs/:id/cancel", (c) => {
			const run = (this.#repo(c) as FakeRepo).runs.find((r) => r.id === Number(c.req.param("id")));
			if (!run) return c.json({ message: "Not Found" }, 404);
			if (run.status === "completed")
				return c.json({ message: "Cannot cancel a workflow run that is completed." }, 409);
			run.status = "completed";
			return c.json({}, 202);
		});
		repo.get("/rulesets/:id", (c) => {
			const r = this.#repo(c) as FakeRepo;
			return c.json({
				id: 1,
				name: "main",
				current_user_can_bypass: r.bypass === "exempt" ? "exempt" : r.bypass ? "always" : "never",
			});
		});
		// Only the App reports a check run, as a completed one.
		repo.post("/check-runs", async (c) => {
			const body = await c.req.json<{
				name: string;
				head_sha: string;
				status: string;
				conclusion?: string;
				output: { title: string; summary: string };
			}>();
			const done = body.status === "completed";
			if (done ? body.conclusion === undefined : body.status !== "in_progress" || body.conclusion !== undefined)
				return c.json({ message: "Validation Failed" }, 422);
			const r = this.#repo(c) as FakeRepo;
			const runs = r.checks.get(body.head_sha) ?? [];
			runs.push({
				name: body.name,
				conclusion: done ? (body.conclusion as string) : null,
				app: 42,
				output: body.output,
			});
			r.checks.set(body.head_sha, runs);
			return c.json({ id: runs.length, name: body.name }, 201);
		});
		repo.post("/issues/:number/comments", async (c) => {
			const pull = (this.#repo(c) as FakeRepo).pulls.get(Number(c.req.param("number")));
			if (!pull) return c.json({ message: "Not Found" }, 404);
			const { body } = await c.req.json<{ body: string }>();
			pull.comments.push({ body, at: new Date().toISOString() });
			this.#touch(pull);
			return c.json({ body }, 201);
		});
		repo.patch("/pulls/:number", async (c) => {
			const pull = (this.#repo(c) as FakeRepo).pulls.get(Number(c.req.param("number")));
			if (!pull) return c.json({ message: "Not Found" }, 404);
			const { state } = await c.req.json<{ state?: "open" | "closed" }>();
			if (state) pull.state = state;
			if (state === "closed") {
				pull.autoMerge = null;
				pull.pinned = null;
			}
			this.#touch(pull);
			return c.json({ number: pull.number, state: pull.state });
		});
		// A head's diff from the base is its own, so a review of an earlier head never carries.
		// Asked for JSON, it says how the two commits relate, and what `head` changed since their merge base, a file
		// deleted with its text added elsewhere being renamed.
		repo.get("/compare/:spec", (c) => {
			if (c.req.header("Accept")?.includes("diff")) {
				const head = c.req.param("spec").split("...")[1] ?? "";
				if (this.undiffable.has(head)) return c.json({ message: "the diff is too large" }, 406);
				return c.text(this.diffs.get(head) ?? `diff ${c.req.param("spec")}\n`);
			}
			// Either side may name a branch, as GitHub's compare takes one.
			const r = this.#repo(c) as FakeRepo;
			const [base, head] = (c.req.param("spec").split("...") as [string, string]).map(
				(ref) => this.#branch(r, ref) ?? ref,
			) as [string, string];
			const status =
				base === head
					? "identical"
					: this.contains(head, base)
						? "ahead"
						: this.contains(base, head)
							? "behind"
							: "diverged";
			const common = this.#mergeBase(base, head);
			const commit = common === null ? undefined : (this.#objects.get(`commits:${common}`) as { sha: string });
			const files = this.#changes(common, head);
			const merge_base_commit = commit && { sha: commit.sha, commit: this.#objects.get(`commits:${common}`) };
			// The commits `head` holds that `base` does not, oldest first, a page at a time.
			const commits: { sha: string; parents: { sha: string }[] }[] = [];
			for (const sha of this.#ancestry(head)) {
				if (this.contains(base, sha)) continue;
				commits.unshift({ sha, parents: (this.commits.get(sha)?.parents ?? []).map((p) => ({ sha: p })) });
			}
			return c.json({
				status,
				ahead_by: commits.length,
				behind_by: this.#ancestry(base).filter((sha) => !this.contains(head, sha)).length,
				base_commit: { sha: base },
				merge_base_commit,
				files: files.concat(this.compareFiles),
				commits: this.#page(c, commits),
			});
		});
		// A ref's history, newest first, only the commits that changed `path` from their first parent when it is given.
		repo.get("/commits", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const ref = c.req.query("sha") ?? "";
			const path = c.req.query("path");
			const touched = this.#ancestry(this.#branch(r, ref) ?? ref).filter((sha) => {
				if (path === undefined) return true;
				const commit = this.commits.get(sha);
				const parent = commit?.parents[0];
				return (
					commit?.files.get(path) !== (parent === undefined ? undefined : this.commits.get(parent)?.files.get(path))
				);
			});
			return c.json(this.#page(c, touched).map((sha) => ({ sha })));
		});
		// The pull requests that merged a commit into its repository.
		repo.get("/commits/:sha/pulls", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const sha = c.req.param("sha");
			return c.json([...r.pulls.values()].filter((p) => p.mergeSha === sha).map((p) => this.#pull(r, p)));
		});
		repo.get("/actions/workflows/:id", (c) => {
			const id = Number(c.req.param("id"));
			const path = this.workflowFiles.get(id);
			return path === undefined
				? c.json({ message: "Not Found" }, 404)
				: c.json({ id, path, state: this.workflowStates.get(id) ?? "active" });
		});
		repo.post("/actions/workflows/:id/dispatches", async (c) => {
			const r = this.#repo(c) as FakeRepo;
			const { ref, inputs, return_run_details } = await c.req.json<{
				ref: string;
				inputs?: Record<string, string>;
				return_run_details?: boolean;
			}>();
			const workflow = Number(c.req.param("id"));
			if (!this.dispatchable) return c.json({ message: "Workflow does not have 'workflow_dispatch' trigger" }, 422);
			if (this.#branch(r, ref) === undefined) return c.json({ message: `No ref found for: ${ref}` }, 422);
			if (inputs !== undefined && JSON.stringify(inputs).length > 65_535)
				return c.json({ message: "inputs are too large" }, 422);
			this.dispatches.push({ repository: r.id, workflow, ref, inputs });
			// GitHub names the run it dispatched only when asked to.
			if (return_run_details !== true) return c.body(null, 204);
			const run = 7000 + this.dispatches.length;
			const html = `https://github.com/${r.owner}/${r.name}/actions/runs/${run}`;
			return c.json({
				workflow_run_id: run,
				run_url: `https://api.github.com/repos/${r.owner}/${r.name}/actions/runs/${run}`,
				html_url: html,
			});
		});
		// A file at a commit, base64 as GitHub sends it.
		repo.get("/contents/*", (c) => {
			const path = refName(c.req.path, "/contents/");
			const text = this.commits.get(c.req.query("ref") ?? (this.#repo(c) as FakeRepo).commit)?.files.get(path);
			if (text === undefined) return c.json({ message: "Not Found" }, 404);
			const bytes = new TextEncoder().encode(text);
			const content = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")).replace(/.{60}/g, "$&\n");
			return c.json({ type: "file", path, encoding: "base64", content });
		});
		// Each pick's head was pushed a minute before it was picked.
		repo.get("/activity", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const branch = c.req.query("ref");
			const pull = [...r.pulls.values()].find((p) => p.head === branch && p.autoMerge !== null);
			if (!pull?.autoMerge) return c.json([]);
			const timestamp = new Date(Date.parse(pull.autoMerge) - 60_000).toISOString();
			return c.json([{ activity_type: "push", after: pull.sha, ref: `refs/heads/${branch}`, timestamp }]);
		});
		// The open issues and pull requests, as REST's issues listing gives both: a pull request's has `pull_request`.
		repo.get("/issues", (c) => {
			const r = this.#repo(c) as FakeRepo;
			if (c.req.query("state") !== "open") throw new Error("the fake lists only open issues");
			const issues = [...this.issues]
				.filter(([key, issue]) => key.startsWith(`${r.id}/`) && issue.state === "OPEN")
				.map(([key, issue]) => {
					const number = Number(key.slice(`${r.id}/`.length));
					return {
						number,
						title: issue.title,
						html_url: `https://github.com/${r.owner}/${r.name}/issues/${number}`,
						created_at: "2030-01-01T00:00:00Z",
						user: { login: "alice" },
						labels: (issue.labels ?? []).map((name) => ({ name })),
					};
				});
			const pulls = [...r.pulls.values()]
				.filter((p) => p.state === "open")
				.map((p) => {
					const { number, title, html_url, created_at, user, labels } = this.#pull(r, p);
					return { number, title, html_url, created_at, user, labels, pull_request: { url: html_url } };
				});
			return this.#conditional(
				c,
				this.#page(
					c,
					[...issues, ...pulls].sort((a, b) => b.number - a.number),
				),
			);
		});
		// An issue or pull request by number, as REST's issues endpoint gives either: a pull request's has `pull_request`.
		repo.get("/issues/:number", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const number = Number(c.req.param("number"));
			if (r.pulls.has(number))
				return c.json({ number, pull_request: { url: `${c.req.url}`.replace("/issues/", "/pulls/") } });
			const issue = this.issues.get(`${r.id}/${number}`);
			if (!issue) return c.json({ message: "Not Found" }, 404);
			return c.json({ number, title: issue.title, body: issue.body, state: issue.state.toLowerCase() });
		});
		// What `quest wait` reads of a PR's activity: its comments, as the timeline and the comments list give them, its
		// head commit, and no review comments.
		repo.get("/issues/:number/comments", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const pull = r.pulls.get(Number(c.req.param("number")));
			if (!pull) return c.json({ message: "Not Found" }, 404);
			return c.json(
				this.#page(
					c,
					pull.comments.map((comment, i) => this.#comment(r, pull, comment, i)),
				),
			);
		});
		repo.get("/issues/:number/timeline", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const pull = r.pulls.get(Number(c.req.param("number")));
			if (!pull) return c.json({ message: "Not Found" }, 404);
			const committed = {
				event: "committed",
				sha: pull.sha,
				html_url: `https://github.com/${pull.repository}/commit/${pull.sha}`,
				committer: { name: pull.user },
			};
			const commented = pull.comments.map((comment, i) => ({
				event: "commented",
				actor: { login: comment.author ?? "alice" },
				...this.#comment(r, pull, comment, i),
			}));
			return c.json(this.#page(c, [committed, ...commented]));
		});
		repo.get("/pulls/:number/comments", (c) => c.json([]));
		repo.get("/issues/:number/events", (c) => {
			const pull = (this.#repo(c) as FakeRepo).pulls.get(Number(c.req.param("number")));
			return c.json(
				this.#page(
					c,
					(pull?.events ?? []).map((e) => ({ event: e.event, created_at: e.at })),
				),
			);
		});
		// A PR's files, as its diff from where it left the default branch.
		repo.get("/pulls/:number/files", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const pull = r.pulls.get(Number(c.req.param("number")));
			if (!pull) return c.json({ message: "Not Found" }, 404);
			return c.json(this.#page(c, this.#files(r, pull)));
		});
		repo.get("/pulls/:number/reviews", (c) => {
			const pull = (this.#repo(c) as FakeRepo).pulls.get(Number(c.req.param("number")));
			if (!pull) return c.json({ message: "Not Found" }, 404);
			return c.json(
				this.#page(
					c,
					pull.reviews.map((review, i) => ({
						id: pull.number * 100 + i,
						user: { login: review.author, type: review.author.endsWith("[bot]") ? "Bot" : "User" },
						state: review.state,
						submitted_at: review.at ?? pull.updated,
						commit_id: review.commit,
					})),
				),
			);
		});
		repo.get("/pulls", async (c) => {
			const r = this.#repo(c) as FakeRepo;
			const head = c.req.query("head");
			const open = [...r.pulls.values()].filter(
				(p) => p.state === c.req.query("state") && (head === undefined || head === `${r.owner}:${p.head}`),
			);
			return this.#conditional(
				c,
				this.#page(c, open).map((p) => this.#pull(r, p)),
			);
		});
		repo.get("/pulls/:number", (c) => {
			const r = this.#repo(c) as FakeRepo;
			const pull = r.pulls.get(Number(c.req.param("number")));
			if (!pull) return c.json({ message: "Not Found" }, 404);
			return c.json(this.#pull(r, pull));
		});

		this.app.post("/graphql", async (c) => {
			const { query, variables } = await c.req.json<{ query: string; variables: Record<string, unknown> }>();
			const before = this.beforeGraphql;
			this.beforeGraphql = null;
			await before?.(query);
			const viewer = this.#viewer(c.req.header("Authorization"));
			if (viewer !== null) {
				const answer = await this.#personGraphql(this.#login(viewer), query, variables);
				return answer === "lost" ? c.text("lost", 502) : c.json(answer);
			}
			const token = this.#token(c.req.header("Authorization"));
			if (query.includes("updateRefs(")) {
				const r = this.repos.get(Number(/^R_(\d+)$/.exec(String(variables.repositoryId))?.[1]));
				if (!r || !token?.repositories.has(r.id))
					return c.json({ data: null, errors: [{ message: "Could not resolve to a node" }] });
				const answer = this.#updateRefs(r, variables);
				return answer === "lost" ? c.text("lost", 502) : c.json(answer);
			}
			if (query.includes("disablePullRequestAutoMerge")) {
				const [, repoId, number] = /^PR_(\d+)_(\d+)$/.exec(String(variables.id)) ?? [];
				const p = token?.repositories.has(Number(repoId)) && this.repos.get(Number(repoId))?.pulls.get(Number(number));
				if (!p) return c.json({ data: null, errors: [{ message: "Could not resolve to a node" }] });
				p.autoMerge = null;
				p.pinned = null;
				this.#touch(p);
				return c.json({ data: { disablePullRequestAutoMerge: { clientMutationId: null } } });
			}
			const r = [...this.repos.values()].find(
				(r) => r.owner === variables.owner && r.name === (variables.repo ?? variables.name),
			);
			if (!token || !r || !token.repositories.has(r.id)) return c.json({ data: { repository: null } });
			if (query.includes("query ShortQuest(")) {
				const [commit, path] = String(variables.expression).split(/:(.*)/s);
				const text = this.commits.get(commit ?? "")?.files.get(path ?? "");
				return c.json({
					data: { repository: { databaseId: r.id, object: text === undefined ? null : { text, isTruncated: false } } },
				});
			}
			if (query.includes("query ShortItem(")) {
				const number = Number(variables.number);
				const pull = r.pulls.get(number);
				const issue = this.issues.get(`${r.id}/${number}`);
				const item = pull
					? {
							__typename: "PullRequest",
							title: pull.title,
							body: pull.body ?? "",
							state: pull.state === "open" ? "OPEN" : pull.merged ? "MERGED" : "CLOSED",
							isDraft: pull.draft,
							headRefOid: pull.sha,
							repository: { databaseId: r.id },
						}
					: issue
						? { ...issue, __typename: "Issue", repository: { databaseId: issue.repositoryId ?? r.id } }
						: null;
				return c.json({ data: { repository: { issueOrPullRequest: item } } });
			}
			if (query.includes("query QueueRepository(")) return c.json({ data: { repository: { id: `R_${r.id}` } } });
			// Quest's signal reader asks for many PRs at once, by alias.
			const aliased = [...query.matchAll(/p(\d+): pullRequest\(number: \d+\)/g)].map((m) => Number(m[1]));
			if (aliased.length > 0) {
				const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
				const repository = Object.fromEntries(
					aliased.map((number) => {
						const p = r.pulls.get(number);
						return [
							`p${number}`,
							p && {
								headRefOid: p.sha,
								commits: { nodes: [{ commit: { oid: p.sha, committedDate: p.updated } }] },
								reviews: empty,
								reviewThreads: empty,
								comments: {
									...empty,
									nodes: p.comments.map((comment, i) => ({
										author: { __typename: "User", login: "alice" },
										authorAssociation: "OWNER",
										body: comment.body,
										url: `https://github.com/${r.owner}/${r.name}/pull/${number}#issuecomment-${i + 1}`,
										createdAt: comment.at,
									})),
								},
							},
						];
					}),
				);
				return c.json({ data: { repository } });
			}
			// Quest lists every open PR's changed files.
			if (query.includes("files(first: 100)")) {
				const nodes = [...r.pulls.values()]
					.filter((p) => p.state === "open")
					.map((p) => {
						const base = this.#branch(r, p.base ?? r.defaultBranch) ?? r.commit;
						const files = this.commits.has(p.sha) ? this.#changes(this.#mergeBase(base, p.sha), p.sha) : [];
						return {
							number: p.number,
							url: `https://github.com/${r.owner}/${r.name}/pull/${p.number}`,
							headRefOid: p.sha,
							files: {
								pageInfo: { hasNextPage: false, endCursor: null },
								nodes: files.map((f) => ({ path: f.filename, changeType: f.status.toUpperCase() })),
							},
						};
					});
				return c.json({
					data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } },
				});
			}
			if (query.includes("object(expression:")) {
				const repository = Object.fromEntries(
					Object.entries(variables)
						.filter(([key]) => /^e\d+$/.test(key))
						.map(([key, expression]) => {
							const [sha, path] = String(expression).split(/:(.*)/s) as [string, string];
							const text = this.commits.get(sha)?.files.get(path);
							return [`f${key.slice(1)}`, text === undefined ? null : { text }];
						}),
				);
				return c.json({ data: { repository } });
			}
			if (query.includes("query QueuePulls(")) {
				const nodes = [...r.pulls.values()]
					.filter((p) => p.state === "open" && variables.base === (p.base ?? r.defaultBranch))
					.map((p) => ({
						id: `PR_${r.id}_${p.number}`,
						number: p.number,
						title: p.title,
						body: p.body ?? "",
						url: `https://github.com/${r.owner}/${r.name}/pull/${p.number}`,
						isDraft: p.draft,
						headRefName: p.head,
						headRefOid: p.sha,
						reviewDecision: p.reviewDecision,
						author: { login: p.user, databaseId: p.userId ?? 1000 },
						headRepository: { nameWithOwner: p.repository },
						labels: { nodes: p.labels.map((name) => ({ name })) },
						autoMergeRequest: p.autoMerge && {
							enabledAt: p.autoMerge,
							commitBody: p.pinned ? `Quest-Land-Head: ${p.pinned}` : "",
							enabledBy: { login: p.pickedBy ?? "alice" },
						},
					}));
				return c.json({
					data: {
						repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
					},
				});
			}
			// The index reads a closed PR's review threads, each comment by its GraphQL login, an App's without `[bot]`.
			if (query.includes("query ReviewThreads(")) {
				const p = r.pulls.get(Number(variables.number));
				const nodes = (p?.threads ?? []).map((thread, t) => ({
					id: `thread-${t}`,
					path: thread.path,
					originalLine: thread.line,
					originalStartLine: thread.start ?? null,
					comments: {
						pageInfo: { hasNextPage: false, endCursor: null },
						nodes: thread.comments.map((comment, i) => ({
							fullDatabaseId: String((p?.number ?? 0) * 10_000 + t * 100 + i),
							author: { login: comment.author.replace(/\[bot\]$/, "") },
							body: comment.body,
							createdAt: comment.at,
							pullRequestReview: i === 0 ? { fullDatabaseId: String((p?.number ?? 0) * 100 + thread.review) } : null,
						})),
					},
				}));
				return c.json({
					data: {
						repository: {
							pullRequest: p && { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
						},
					},
				});
			}
			// The `quest review` status on the head a body record names, which a body record never sets here: it counts for
			// nothing. Statuses a test attests are served through `ReviewTiers` below.
			if (query.includes("query ReviewStatus(") || query.includes("query ReviewAttested(")) {
				return c.json({ data: { repository: { object: { status: null } } } });
			}
			// The `quest review` statuses on a pull request's commits, all on one page.
			if (query.includes("query ReviewTiers(")) {
				const p = r.pulls.get(Number(variables.number));
				const nodes = (p ? this.#ancestry(p.sha) : []).flatMap((oid) => {
					const set = this.reviewStatuses.get(oid);
					if (set === undefined) return [];
					const { creator, ...context } = set;
					return [
						{ commit: { oid, status: { context: { ...context, creator: { __typename: "User", login: creator } } } } },
					];
				});
				const commits = { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes };
				return c.json({ data: { repository: { pullRequest: p ? { commits } : null } } });
			}
			const pull = r.pulls.get(Number(variables.number));
			// The hold reader asks only for label events, and the fake keeps none.
			const node = pull && this.#node(r, pull, query.includes("query HoldOwnership(") ? [] : pull.comments);
			return c.json({ data: { repository: { pullRequest: node ?? null } } });
		});

		this.app.delete("/applications/:clientId/token", async (c) => {
			if (c.req.header("Authorization") !== `Basic ${btoa(`${this.clientId}:${this.clientSecret}`)}`) {
				return c.json({ message: "Requires authentication" }, 401);
			}
			const { access_token } = await c.req.json<{ access_token: string }>();
			if (!this.#access.delete(access_token)) return c.json({ message: "Not Found" }, 404);
			return c.body(null, 204);
		});
		this.app.delete("/applications/:clientId/grant", async (c) => {
			if (c.req.header("Authorization") !== `Basic ${btoa(`${this.clientId}:${this.clientSecret}`)}`) {
				return c.json({ message: "Requires authentication" }, 401);
			}
			if (this.revokeDown) return c.json({ message: "Server Error" }, 502);
			const { access_token } = await c.req.json<{ access_token: string }>();
			const userId = this.#viewer(`Bearer ${access_token}`);
			if (userId === null) return c.json({ message: "Validation Failed" }, 422);
			this.revokeUser(userId);
			return c.body(null, 204);
		});
	}

	/** What `head` changed since `common`, as REST lists a diff's files: a file deleted with its text added elsewhere is renamed. */
	#changes(common: string | null, head: string): ChangedFile[] {
		const before = (common === null ? undefined : this.commits.get(common)?.files) ?? new Map<string, string>();
		const after = this.commits.get(head)?.files ?? new Map<string, string>();
		const added = [...after].filter(([path]) => !before.has(path));
		// The lines one text holds more copies of than another, blank and repeated ones included, as a line diff counts
		// what one side adds whatever order the lines are in.
		const extra = (from: string, to: string) => {
			const left = new Map<string, number>();
			for (const line of from === "" ? [] : from.split("\n")) left.set(line, (left.get(line) ?? 0) + 1);
			let count = 0;
			for (const line of to === "" ? [] : to.split("\n")) {
				const n = left.get(line) ?? 0;
				if (n > 0) left.set(line, n - 1);
				else count += 1;
			}
			return count;
		};
		const counts = (old: string, now: string) => ({ additions: extra(old, now), deletions: extra(now, old) });
		const files: ChangedFile[] = [];
		for (const [path, text] of before) {
			const moved = added.find(([, t]) => t === text)?.[0];
			if (!after.has(path))
				files.push(
					moved
						? { filename: moved, status: "renamed", additions: 0, deletions: 0, previous_filename: path }
						: { filename: path, status: "removed", ...counts(text, "") },
				);
			else if (after.get(path) !== text)
				files.push({ filename: path, status: "modified", ...counts(text, after.get(path) ?? "") });
		}
		for (const [path, text] of added)
			if (!files.some((f) => f.filename === path)) files.push({ filename: path, status: "added", ...counts("", text) });
		return files;
	}

	/** Gives the App a real RSA key, handed out as GitHub does: a PKCS#1 PEM. */
	async useAppKey(): Promise<void> {
		appKey ??= importAppKey();
		({ publicKey: this.#publicKey, pem: this.pem } = await appKey);
	}

	/** Creates a repository with `files` committed to its default branch, or with no commit at all when null. */
	async createRepo(id: number, owner: string, name: string, files: Record<string, string> | null): Promise<FakeRepo> {
		const repo: FakeRepo = {
			id,
			owner,
			name,
			defaultBranch: "main",
			files: new Map(),
			commit: "",
			branches: new Map(),
			pulls: new Map(),
			checks: new Map(),
			required: [],
			gated: new Set(),
			workflows: [],
			requiredApps: new Map(),
			bypass: true,
			runs: [],
			private: true,
			readers: new Set(this.users.keys()),
			autoMergeAllowed: true,
			writers: null,
			maintainers: new Set(this.users.keys()),
		};
		this.repos.set(id, repo);
		if (files !== null) await this.push(id, files);
		return repo;
	}

	/** Commits to a repository's default branch: each file set to its text, or deleted when null. */
	async push(id: number, files: Record<string, string | null>): Promise<string> {
		const repo = this.#repoById(id);
		const sha = await this.commit(id, repo.commit || null, files, "push");
		this.#moveBase(repo, sha);
		return sha;
	}

	/** An installation token reaching the installation's repositories, for a test that reads GitHub itself. */
	installationToken(installationId: number): string {
		const installation = this.installations.get(installationId);
		if (!installation) throw new Error(`no installation ${installationId}`);
		const token = `ghs_${++this.#next}`;
		this.#installationTokens.set(token, {
			installationId,
			repositories: new Set(installation.repositories),
			expiresAt: Date.now() + TOKEN_LIFETIME,
		});
		return token;
	}

	/** Commits exactly `files` on `parents`, as a merge commits whatever it resolved. */
	async commitTree(id: number, parents: string[], files: Record<string, string>, message = "merge"): Promise<string> {
		this.#repoById(id);
		return this.#write(new Map(Object.entries(files)), parents, message);
	}

	/** Merges `theirs` into `ours` as a clean three-way merge, as GitHub's update-branch does; a conflict throws. */
	async merge(id: number, ours: string, theirs: string): Promise<string> {
		this.#repoById(id);
		const merged = this.#threeWay(ours, theirs);
		if (merged === null) throw new Error(`${theirs} conflicts with ${ours}`);
		return this.#write(merged, [ours, theirs], "merge the base");
	}

	/** Makes a commit on `parent`, or a root commit, with each file set to its text or deleted when null. */
	async commit(
		id: number,
		parent: string | null,
		files: Record<string, string | null>,
		message = "change",
	): Promise<string> {
		this.#repoById(id);
		const next = new Map(parent === null ? [] : (this.commits.get(parent)?.files ?? []));
		for (const [path, text] of Object.entries(files)) {
			if (text === null) next.delete(path);
			else next.set(path, text);
		}
		return this.#write(next, parent === null ? [] : [parent], message);
	}

	/** Stores a tree of `files` and the blobs it names. */
	async #writeTree(files: Map<string, string>): Promise<string> {
		const blobs: { path: string; type: string; sha: string; mode: string }[] = [];
		for (const [path, text] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
			const sha = await sha1(`blob ${text}`);
			this.#objects.set(`blobs:${sha}`, {
				sha,
				content: btoa(Array.from(new TextEncoder().encode(text), (b) => String.fromCharCode(b)).join("")).replace(
					/.{60}/g,
					"$&\n",
				),
				encoding: "base64",
			});
			blobs.push({ path, type: "blob", sha, mode: this.symlinks.has(path) ? "120000" : "100644" });
		}
		const quest = blobs
			.filter((b) => b.path.startsWith("quest/"))
			.map((b) => ({ ...b, path: b.path.slice("quest/".length) }));
		const root: { path: string; type: string; sha: string; mode: string }[] = blobs.filter(
			(b) => !b.path.includes("/"),
		);
		if (quest.length > 0) {
			// A recursive listing names each directory too, as a tree.
			const dirs = new Set(
				quest.flatMap((b) =>
					b.path
						.split("/")
						.slice(0, -1)
						.map((_, i, parts) => parts.slice(0, i + 1).join("/")),
				),
			);
			const listing = [
				...[...dirs].map((path) => ({ path, type: "tree", sha: "0".repeat(40), mode: "040000" })),
				...quest,
			];
			const sha = await sha1(`tree ${JSON.stringify(quest)}`);
			this.#objects.set(`trees:${sha}`, { sha, tree: listing, truncated: false });
			root.push({ path: "quest", type: "tree", sha, mode: "040000" });
		}
		// Every other directory as a tree of its own entries, as a history walk reads one level at a time.
		const nest = async (entries: typeof blobs): Promise<string> => {
			const listing = entries.filter((b) => !b.path.includes("/"));
			const dirs = new Set(entries.filter((b) => b.path.includes("/")).map((b) => b.path.split("/")[0] as string));
			for (const dir of dirs) {
				const inner = entries
					.filter((b) => b.path.startsWith(`${dir}/`))
					.map((b) => ({ ...b, path: b.path.slice(dir.length + 1) }));
				listing.push({ path: dir, type: "tree", sha: await nest(inner), mode: "040000" });
			}
			const sha = await sha1(`tree ${JSON.stringify(entries)}`);
			this.#objects.set(`trees:${sha}`, { sha, tree: listing, truncated: false });
			return sha;
		};
		const others = new Set(
			blobs.filter((b) => b.path.includes("/") && !b.path.startsWith("quest/")).map((b) => b.path.split("/")[0]),
		);
		for (const dir of others) {
			const inner = blobs
				.filter((b) => b.path.startsWith(`${dir}/`))
				.map((b) => ({ ...b, path: b.path.slice(`${dir}/`.length) }));
			root.push({ path: dir as string, type: "tree", sha: await nest(inner), mode: "040000" });
		}
		// Named by every file, so two trees differing anywhere differ.
		const tree = await sha1(`tree ${JSON.stringify(blobs)}`);
		this.#objects.set(`trees:${tree}`, { sha: tree, tree: root, truncated: false });
		this.#trees.set(tree, files);
		return tree;
	}

	/** Stores a commit of `files` and the git objects the API serves for it. */
	async #write(files: Map<string, string>, parents: string[], message: string): Promise<string> {
		const tree = await this.#writeTree(files);
		const sha = await sha1(`commit ${tree} ${parents.join(" ")} ${message}`);
		this.#objects.set(`commits:${sha}`, {
			sha,
			tree: { sha: tree },
			parents: parents.map((p) => ({ sha: p })),
			message,
		});
		this.commits.set(sha, { files, parents, message });
		return sha;
	}

	/** Whether `ancestor` is `sha` or one of its ancestors. */
	contains(sha: string, ancestor: string): boolean {
		const seen = new Set<string>();
		const todo = [sha];
		for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
			if (next === ancestor) return true;
			if (seen.has(next)) continue;
			seen.add(next);
			todo.push(...(this.commits.get(next)?.parents ?? []));
		}
		return false;
	}

	/** `sha` and every commit before it, each once, newest first by the order a walk of first parents reaches them. */
	#ancestry(sha: string): string[] {
		const out: string[] = [];
		const todo = [sha];
		for (let next = todo.shift(); next !== undefined; next = todo.shift()) {
			if (out.includes(next)) continue;
			out.push(next);
			todo.push(...(this.commits.get(next)?.parents ?? []));
		}
		return out;
	}

	/** The nearest common ancestor of two commits. */
	#mergeBase(a: string, b: string): string | null {
		const order = [b];
		for (let i = 0; i < order.length; i++) {
			const next = order[i] as string;
			if (this.contains(a, next)) return next;
			for (const parent of this.commits.get(next)?.parents ?? []) if (!order.includes(parent)) order.push(parent);
		}
		return null;
	}

	/** Moves the default branch, marking merged each open PR whose head it now holds, as GitHub does. */
	#moveBase(repo: FakeRepo, sha: string): void {
		const before = repo.commit;
		repo.commit = sha;
		repo.files = new Map(this.commits.get(sha)?.files ?? []);
		this.#markMerged(repo, before);
	}

	/**
	 * Each merged PR's files as they were when it merged, which GitHub keeps once the base holds its head, by repository
	 * and number, so an edit after the merge, which replaces the PR's object, keeps them.
	 */
	#mergedFiles = new Map<string, ChangedFile[]>();

	/** Whether GitHub marks merged a PR whose head the default branch holds; it sometimes fails to. */
	marksMerged = true;

	/** Marks merged each open PR the default branch now holds, keeping its files as against `before`, the old base. */
	#markMerged(repo: FakeRepo, before = repo.commit): void {
		if (!this.marksMerged) return;
		for (const pull of repo.pulls.values()) {
			if (pull.state === "open" && this.commits.has(pull.sha) && this.contains(repo.commit, pull.sha)) {
				const key = `${repo.id}#${pull.number}`;
				if (!this.#mergedFiles.has(key))
					this.#mergedFiles.set(key, this.#changes(this.#mergeBase(before, pull.sha), pull.sha));
				pull.state = "closed";
				pull.merged = true;
				pull.autoMerge = null;
				pull.pinned = null;
				this.#touch(pull);
			}
		}
	}

	/** Picks a pull request at its head, as `quest merge` does: auto-merge pinned to that head. */
	pick(repoId: number, number: number, at = new Date().toISOString()): FakePull {
		const pull = this.#repoById(repoId).pulls.get(number);
		if (!pull) throw new Error(`no fake pull request ${number}`);
		return this.setPull(repoId, { number, autoMerge: at, pinned: pull.sha });
	}

	/** Opens or updates a pull request, moving its `updated_at` as any edit, review, or comment on GitHub does. */
	/** Moves a pull request's `updated_at`, as any change to it does on GitHub. */
	#touch(pull: FakePull): void {
		pull.updated = new Date(Date.now() + ++this.#edits).toISOString();
	}

	setPull(repoId: number, pull: Partial<FakePull> & { number: number }): FakePull {
		const repo = this.#repoById(repoId);
		const old = repo.pulls.get(pull.number);
		const updated = new Date(Date.now() + ++this.#edits).toISOString();
		const next: FakePull = {
			title: `PR ${pull.number}`,
			body: null,
			draft: false,
			state: "open",
			merged: false,
			labels: [],
			head: `branch-${pull.number}`,
			sha: pull.number.toString(16).padStart(40, "a"),
			user: "alice",
			userId: null,
			reviews: [],
			autoMerge: null,
			pinned: null,
			reviewDecision: null,
			repository: `${repo.owner}/${repo.name}`,
			queued: null,
			comments: [],
			created: updated,
			mergeSha: null,
			events: [],
			...old,
			...pull,
			updated,
		};
		// An author's id is theirs from when they opened it, unless the update names another author.
		if (pull.userId === undefined && (old === undefined || next.user !== old.user)) {
			next.userId = this.users.get(next.user) ?? null;
		}
		repo.pulls.set(pull.number, next);
		// A PR's head branch lives in the repository until it is deleted; a fork's lives in the fork.
		if (next.repository === `${repo.owner}/${repo.name}`) repo.branches.set(next.head, next.sha);
		return next;
	}

	/** The nearest common ancestor of `sha` and pull request `number`'s base branch as it is now, null with none. */
	mergeBaseOf(repoId: number, number: number, sha: string): string | null {
		const repo = this.#repoById(repoId);
		const pull = repo.pulls.get(number);
		if (!pull) throw new Error(`no fake pull request ${number}`);
		const base = this.#branch(repo, pull.base ?? repo.defaultBranch);
		return base === undefined ? null : this.#mergeBase(base, sha);
	}

	/** Sets the check runs on a commit, which moves no pull request's `updated_at`. */
	setChecks(repoId: number, sha: string, checks: FakeCheck[]): void {
		this.#repoById(repoId).checks.set(sha, checks);
	}

	/** Points a branch at a commit, or deletes it when null. */
	setBranch(repoId: number, branch: string, sha: string | null): void {
		const repo = this.#repoById(repoId);
		if (sha === null) repo.branches.delete(branch);
		else repo.branches.set(branch, sha);
	}

	/**
	 * The files of `ours` and `theirs` merged against their merge base, null on a conflict: a file both sides changed
	 * merges by lines, and a delete against an edit conflicts.
	 */
	#threeWay(ours: string, theirs: string): Map<string, string> | null {
		const common = this.#mergeBase(ours, theirs);
		const [o, t, b] = [ours, theirs, common].map((sha) => new Map(sha === null ? [] : this.commits.get(sha)?.files));
		// A file `base` moved unchanged that `head` edited in place takes the edit at its new path, as merge-ort does.
		for (const [path, text] of [...b]) {
			const edit = t.get(path);
			if (o.has(path) || edit === undefined || edit === text) continue;
			const moved = [...o].find(([p, x]) => x === text && !b.has(p))?.[0];
			if (moved === undefined || t.has(moved)) continue;
			for (const side of [b, t]) side.set(moved, side.get(path) as string).delete(path);
		}
		const merged = new Map<string, string>();
		for (const path of new Set([...o.keys(), ...t.keys()])) {
			const [x, y, z] = [o.get(path), t.get(path), b.get(path)];
			let pick = x === y || y === z ? x : x === z ? y : null;
			// A file both sides edited merges by lines, as git does, conflicting where both changed the same lines.
			if (pick === null && x !== undefined && y !== undefined && z !== undefined) {
				const chunks = merge(x, z, y);
				if (chunks.every((chunk) => Array.isArray(chunk))) pick = (chunks as string[][]).flat().join("\n");
			}
			if (pick === null) return null;
			if (pick !== undefined) merged.set(path, pick);
		}
		return merged;
	}

	/** The commit a branch points at: the default branch or another, undefined when there is none. */
	/** The `- Risk file:` line a review record classified against `branch`'s tip, the default branch unless given. */
	riskFileLine(repoId: number, branch?: string): string {
		const repo = this.repos.get(repoId);
		if (!repo) throw new Error("no fake repository");
		const tip = this.#branch(repo, branch ?? repo.defaultBranch) ?? repo.commit;
		return `- Risk file: ${riskFileId(this.#root(tip).find((entry) => entry.path === "RISK.md")?.sha ?? null)}\n`;
	}

	/** The root tree's entries of commit `sha`. */
	#root(sha: string): { path: string; sha: string }[] {
		const commit = this.#objects.get(`commits:${sha}`) as { tree: { sha: string } } | undefined;
		const tree = commit && (this.#objects.get(`trees:${commit.tree.sha}`) as { tree: { path: string; sha: string }[] });
		return tree?.tree ?? [];
	}

	#branch(repo: FakeRepo, branch: string): string | undefined {
		return branch === repo.defaultBranch ? repo.commit : repo.branches.get(branch);
	}

	/** Every ref the App created or moved, in order, as `branch sha`. */
	readonly refUpdates: string[] = [];

	/** Points a branch at a commit through the API, moving a PR whose head it is and marking merged what landed. */
	#updateRef(repo: FakeRepo, branch: string, sha: string): void {
		this.refUpdates.push(`${branch} ${sha}`);
		if (branch === repo.defaultBranch) this.#moveBase(repo, sha);
		else {
			repo.branches.set(branch, sha);
			for (const pull of repo.pulls.values())
				if (pull.state === "open" && pull.head === branch && pull.repository === `${repo.owner}/${repo.name}`) {
					// A head moved to a commit the base holds, as the queue's landed commit, merges with what it changed.
					if (this.commits.has(pull.sha) && this.contains(repo.commit, sha) && !this.contains(repo.commit, pull.sha))
						this.#mergedFiles.set(
							`${repo.id}#${pull.number}`,
							this.#changes(this.#mergeBase(repo.commit, pull.sha), pull.sha),
						);
					pull.sha = sha;
					this.#touch(pull);
				}
			this.#markMerged(repo);
		}
	}

	#repoById(id: number): FakeRepo {
		const repo = this.repos.get(id);
		if (!repo) throw new Error(`no fake repository ${id}`);
		return repo;
	}

	#info(id: number) {
		const r = this.repos.get(id);
		if (!r) throw new Error(`no fake repository ${id}`);
		return { id: r.id, name: r.name, owner: { login: r.owner }, default_branch: r.defaultBranch, private: r.private };
	}

	/** The files a PR changes, as GitHub lists them. */
	#files(r: FakeRepo, pull: FakePull) {
		return (
			pull.files?.map((filename): ChangedFile => ({ filename, status: "modified", additions: 1, deletions: 1 })) ??
			this.#mergedFiles.get(`${r.id}#${pull.number}`) ??
			(this.commits.has(pull.sha)
				? this.#changes(this.#mergeBase(this.#branch(r, pull.base ?? r.defaultBranch) ?? r.commit, pull.sha), pull.sha)
				: [])
		);
	}

	/** When anything was last pushed, as a repository's `pushed_at` says, which every commit made here moves. */
	#pushedAt(): string {
		return new Date(Date.UTC(2030, 0, 1) + this.commits.size * 1000).toISOString();
	}

	#pull(repo: FakeRepo, pull: FakePull) {
		return {
			changed_files: this.#files(repo, pull).length,
			number: pull.number,
			title: pull.title,
			html_url: `https://github.com/${repo.owner}/${repo.name}/pull/${pull.number}`,
			state: pull.state,
			draft: pull.draft,
			body: pull.body,
			created_at: pull.created,
			updated_at: pull.updated,
			closed_at: pull.state === "closed" ? pull.updated : null,
			merged_at: pull.merged ? pull.updated : null,
			merge_commit_sha: pull.mergeSha,
			user: {
				id: pull.userId ?? -1,
				login: pull.user,
				type: pull.user.endsWith("[bot]") ? "Bot" : "User",
			},
			labels: pull.labels.map((name) => ({ name })),
			head: {
				ref: pull.head,
				sha: pull.sha,
				// A fork is another repository, with an id of its own.
				repo: {
					id: pull.repository === `${repo.owner}/${repo.name}` ? repo.id : 9000 + repo.id,
					full_name: pull.repository,
					pushed_at: this.#pushedAt(),
				},
			},
			base: { ref: pull.base ?? repo.defaultBranch, repo: { pushed_at: this.#pushedAt() } },
		};
	}

	/** Every pick a person made or tried, in order, as `login #number head`. */
	readonly picks: string[] = [];

	/** Every direct merge a person tried, in order, as `login #number head method`. */
	readonly merges: string[] = [];

	/** GitHub refuses the next `mergePullRequest` with this message, as for a rule the fake does not model. */
	mergeRefusal: string | null = null;

	/**
	 * The next `mergePullRequest` is carried out but answered 502, as when GitHub's answer is lost, and recorded as by
	 * this login, which another's than the caller's is a merge of theirs that beat it.
	 */
	loseMerge: string | null = null;

	/**
	 * What a person's own token may ask of GraphQL: a pick as `quest merge` makes one, reading the pull request and its
	 * repository's merge settings, then enabling auto-merge pinned to a head, disabling an older request first; and a
	 * card's push, moving a branch it can push to from the head it expects.
	 */
	async #personGraphql(login: string, query: string, variables: Record<string, unknown>): Promise<unknown> {
		const refuse = (message: string) => ({ data: null, errors: [{ type: "UNPROCESSABLE", message }] });
		if (query.includes("query CardRepository(")) {
			const r = [...this.repos.values()].find(
				(r) => r.owner === variables.owner && r.name === variables.name && r.readers.has(login),
			);
			return { data: { repository: r ? { id: `R_${r.id}` } : null } };
		}
		if (query.includes("updateRefs(")) {
			const r = this.repos.get(Number(/^R_(\d+)$/.exec(String(variables.repositoryId))?.[1]));
			if (!r?.readers.has(login)) return refuse("Could not resolve to a node");
			if (r.writers !== null && !r.writers.has(login)) return refuse(`${login} cannot push to ${r.owner}/${r.name}`);
			return this.#updateRefs(r, variables);
		}
		if (query.includes("query CardMerged(")) {
			const r = [...this.repos.values()].find(
				(r) => r.owner === variables.owner && r.name === variables.name && r.readers.has(login),
			);
			const p = r?.pulls.get(Number(variables.number));
			const pullRequest = p && {
				state: p.merged ? "MERGED" : p.state.toUpperCase(),
				headRefOid: p.sha,
				mergedBy: p.mergedBy === undefined ? null : { login: p.mergedBy },
			};
			return { data: { viewer: { login }, repository: r ? { pullRequest } : null } };
		}
		if (query.includes("query CardPick(")) {
			const r = [...this.repos.values()].find(
				(r) => r.owner === variables.owner && r.name === variables.name && r.readers.has(login),
			);
			if (!r) return { data: { repository: null } };
			const p = r.pulls.get(Number(variables.number));
			const pullRequest = p && {
				id: `PR_${r.id}_${p.number}`,
				state: p.merged ? "MERGED" : p.state.toUpperCase(),
				baseRefName: p.base ?? r.defaultBranch,
				headRefOid: p.sha,
				mergeStateStatus: p.mergeState ?? "CLEAN",
				reviewDecision: p.reviewDecision,
				isMergeQueueEnabled:
					(p.base ?? r.defaultBranch) === r.defaultBranch && (r.mergeQueue === true || r.classicQueue === true),
				autoMergeRequest: p.autoMerge && {
					commitBody: p.pinned ? `Quest-Land-Head: ${p.pinned}` : "",
					enabledAt: p.autoMerge,
				},
			};
			const allowed = { squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: true };
			return { data: { repository: { autoMergeAllowed: r.autoMergeAllowed, ...allowed, pullRequest } } };
		}
		const [, repoId, number] = /^PR_(\d+)_(\d+)$/.exec(String(variables.id)) ?? [];
		const r = this.repos.get(Number(repoId));
		const p = r?.readers.has(login) ? r.pulls.get(Number(number)) : undefined;
		if (!r || !p) return refuse("Could not resolve to a node");
		if (query.includes("disablePullRequestAutoMerge")) {
			this.setPull(r.id, { number: p.number, autoMerge: null, pinned: null });
			return { data: { disablePullRequestAutoMerge: { clientMutationId: null } } };
		}
		if (query.includes("mergePullRequest(")) {
			this.merges.push(`${login} #${p.number} ${String(variables.sha)} ${String(variables.method)}`);
			if (r.writers !== null && !r.writers.has(login))
				return {
					data: null,
					errors: [{ type: "FORBIDDEN", message: `${login} cannot merge into ${r.owner}/${r.name}` }],
				};
			const refusal = this.mergeRefusal;
			if (refusal !== null) {
				this.mergeRefusal = null;
				return refuse(refusal);
			}
			if (variables.sha !== p.sha) return refuse("Head branch was modified. Review and try the merge again.");
			if (p.state !== "open") return refuse("Pull request is not open");
			if (!["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(p.mergeState ?? "CLEAN"))
				return refuse("Pull request is not mergeable");
			// A squash: the head merged with its base, as one commit on the base.
			const base = p.base ?? r.defaultBranch;
			const onto = this.#branch(r, base) as string;
			const merged = this.#threeWay(onto, p.sha);
			if (merged === null) return refuse("Pull request is not mergeable");
			const squash = await this.#write(merged, [onto], `${p.title} (#${p.number})`);
			if (base === r.defaultBranch) {
				r.commit = squash;
				r.files = new Map(merged);
			} else r.branches.set(base, squash);
			const by = this.loseMerge ?? login;
			this.setPull(r.id, { number: p.number, state: "closed", merged: true, mergeSha: squash, mergedBy: by });
			if (this.loseMerge !== null) {
				this.loseMerge = null;
				return "lost";
			}
			return { data: { mergePullRequest: { clientMutationId: null } } };
		}
		if (query.includes("enablePullRequestAutoMerge")) {
			this.picks.push(`${login} #${p.number} ${String(variables.sha)}`);
			if (!r.autoMergeAllowed) return refuse("Auto merge is not allowed for this repository");
			if (variables.sha !== p.sha) return refuse("Head sha didn't match expected");
			// GitHub keeps an existing request, and its commit body, when asked to enable it again.
			if (p.autoMerge === null) {
				const pinned = /^Quest-Land-Head: ([0-9a-f]{40})$/m.exec(String(variables.body))?.[1] ?? null;
				this.setPull(r.id, { number: p.number, autoMerge: new Date().toISOString(), pinned, pickedBy: login });
			}
			const enabledAt = r.pulls.get(p.number)?.autoMerge ?? null;
			return {
				data: {
					enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: enabledAt && { enabledAt } } },
				},
			};
		}
		return refuse("not a query the fake answers for a person");
	}

	/**
	 * An `updateRefs` mutation on `r`, as GitHub answers it: every ref must be at its `beforeOid`, and a non-force update
	 * must fast-forward, or none moves; `lost` when the answer is to be lost.
	 */
	#updateRefs(r: FakeRepo, variables: Record<string, unknown>): unknown {
		const updates = (variables.updates as { name: string; beforeOid: string; afterOid: string; force?: boolean }[]).map(
			(update) => ({ ...update, branch: update.name.replace(/^refs\/heads\//, "") }),
		);
		const names = updates.map((update) => update.branch);
		const hook = this.beforeUpdateRefs;
		if (hook && names.includes(hook.branch)) {
			this.beforeUpdateRefs = null;
			hook.run();
		}
		const refused = this.updateRefsError;
		if (refused && names.includes(refused.branch)) return { data: null, errors: [refused.error] };
		const refuse = (message: string) => ({ data: null, errors: [{ type: "UNPROCESSABLE", message }] });
		for (const update of updates) {
			const old = this.#branch(r, update.branch);
			if (old !== update.beforeOid || !this.commits.has(update.afterOid))
				return refuse(`${update.name} is not at ${update.beforeOid}`);
			if (update.branch === r.defaultBranch && !r.bypass) return refuse("Repository rule violations found");
			if (!update.force && !this.contains(update.afterOid, old)) return refuse("Update is not a fast forward");
		}
		for (const update of updates) this.#updateRef(r, update.branch, update.afterOid);
		if (this.loseUpdateRefs !== null && names.includes(this.loseUpdateRefs)) {
			this.loseUpdateRefs = null;
			return "lost";
		}
		return { data: { updateRefs: { clientMutationId: null } } };
	}

	/** Run `id` as it stood at `attempt`, its latest or an earlier one with that attempt's jobs, completed. */
	#attempt(repo: FakeRepo, id: string, attempt: string): FakeRun | undefined {
		const run = repo.runs.find((each) => each.id === Number(id));
		const n = Number(attempt);
		if (!run || n === (run.attempt ?? 1)) return run;
		const jobs = run.earlier?.[n - 1];
		const started = run.earlierStarted?.[n - 1] ?? run.started;
		return jobs && { ...run, attempt: n, status: "completed", conclusion: "failure", jobs, started };
	}

	/** The id GitHub gives job `i` of run `run`'s `attempt`, null for its latest, so each attempt's jobs differ. */
	#jobId(run: number, i: number, attempt: number | null): number {
		return attempt === null ? run * 100 + i : 1e12 + run * 1e4 + attempt * 100 + i;
	}

	/** The job of any repository's run, in any attempt, with id `id`. */
	#job(id: number): FakeJob | undefined {
		for (const r of this.repos.values())
			for (const run of r.runs) {
				const attempts: [FakeJob[] | undefined, number | null][] = [
					[run.jobs, null],
					...(run.earlier ?? []).map((jobs, n): [FakeJob[], number] => [jobs, n + 1]),
				];
				for (const [jobs, attempt] of attempts) {
					const job = jobs?.find((_, i) => this.#jobId(run.id, i, attempt) === id);
					if (job) return job;
				}
			}
		return undefined;
	}

	/** A run as the Actions API returns it. */
	#run(repo: FakeRepo, run: FakeRun) {
		return {
			id: run.id,
			name: run.actor === undefined ? (run.name ?? "check") : "Pullfrog",
			display_title: run.name ?? "check",
			actor: run.actor === undefined ? null : { login: run.actor },
			triggering_actor: (run.rerunBy ?? run.actor) === undefined ? null : { login: run.rerunBy ?? run.actor },
			event: run.event ?? "pull_request",
			status: run.status,
			conclusion: run.status === "completed" ? (run.conclusion ?? "success") : null,
			head_branch: run.branch ?? null,
			head_sha: run.sha,
			run_attempt: run.attempt ?? 1,
			run_started_at: run.started ?? null,
			created_at: run.created ?? run.started ?? new Date().toISOString(),
			updated_at: run.updated ?? run.started ?? run.created ?? new Date().toISOString(),
			pull_requests: (run.pulls ?? []).map((number) => ({ number, base: { repo: { id: repo.id } } })),
			workflow_id: run.workflow ?? 1,
			check_suite_id: run.suite ?? suiteId(run.sha),
			head_repository:
				run.fork === null
					? null
					: run.fork
						? { id: repo.id + 1_000_000, owner: { login: run.fork } }
						: { id: repo.id, owner: { login: repo.owner } },
		};
	}

	/** The `i`th comment on a PR, as the REST API lists it. */
	#comment(repo: FakeRepo, pull: FakePull, comment: FakePull["comments"][number], i: number) {
		return {
			id: pull.number * 1000 + i,
			body: comment.body,
			user: { login: comment.author ?? "alice" },
			created_at: comment.at,
			updated_at: comment.at,
			html_url: `https://github.com/${repo.owner}/${repo.name}/pull/${pull.number}#issuecomment-${i + 1}`,
		};
	}

	/** A pull request as Quest's status and hold queries read it, with `timeline` as its comments. */
	#node(repo: FakeRepo, pull: FakePull, timeline: FakePull["comments"]) {
		const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
		const checks = repo.checks.get(pull.sha) ?? [];
		const statuses: unknown[] = [];
		const base = (pull.base && repo.branches.get(pull.base)) || repo.commit;
		return {
			id: `PR_${pull.number}`,
			url: `https://github.com/${repo.owner}/${repo.name}/pull/${pull.number}`,
			body: pull.body ?? "",
			state: pull.merged ? "MERGED" : pull.state.toUpperCase(),
			author: { __typename: "User", login: pull.user },
			authorAssociation: repo.writers === null ? "OWNER" : "COLLABORATOR",
			isDraft: pull.draft,
			updatedAt: pull.updated,
			baseRefName: pull.base ?? repo.defaultBranch,
			baseRefOid: base,
			// The root tree of the base's tip, where Quest looks for the risk file.
			baseRef: {
				target: { tree: { entries: this.#root(base).map((entry) => ({ name: entry.path, oid: entry.sha })) } },
			},
			headRefName: pull.head,
			headRefOid: pull.sha,
			headRepository: { nameWithOwner: pull.repository },
			mergeable: "MERGEABLE",
			mergeStateStatus: "BLOCKED",
			reviewDecision: null,
			isMergeQueueEnabled: true,
			isInMergeQueue: pull.queued !== null,
			labels: { nodes: pull.labels.map((name) => ({ name })) },
			autoMergeRequest: pull.autoMerge && {
				enabledAt: pull.autoMerge,
				mergeMethod: "SQUASH",
				commitBody: pull.pinned ? `Quest-Land-Head: ${pull.pinned}` : "",
				enabledBy: { login: pull.pickedBy ?? "alice" },
			},
			mergeQueueEntry: pull.queued && { state: "QUEUED", position: 1, enqueuedAt: pull.queued },
			timelineItems: {
				nodes: timeline.map((comment) => ({
					__typename: "IssueComment",
					createdAt: comment.at,
					body: comment.body,
					authorAssociation: "OWNER",
					author: { __typename: "User", login: comment.author ?? "alice" },
				})),
			},
			reactions: {
				nodes: (pull.reactions ?? []).map((reaction, i) => ({
					id: `RE_${pull.number}_${i}`,
					content: reaction.content,
					createdAt: reaction.at,
					user: { login: reaction.author ?? "alice" },
				})),
			},
			commits: {
				nodes: [
					{
						commit: {
							oid: pull.sha,
							statusCheckRollup:
								checks.length + statuses.length === 0
									? null
									: {
											__typename: "StatusCheckRollup",
											contexts: page([
												...statuses,
												...checks.map((check, i) => ({
													__typename: "CheckRun",
													databaseId: i + 1,
													name: check.name,
													status: check.conclusion === null ? "IN_PROGRESS" : "COMPLETED",
													conclusion: check.conclusion?.toUpperCase() ?? null,
													// Long finished, so a wait never reports it.
													completedAt: check.conclusion === null ? null : new Date(0).toISOString(),
													detailsUrl: null,
													isRequired: repo.required.includes(check.name),
													checkSuite: { databaseId: 1, app: { databaseId: 15368 }, workflowRun: null },
												})),
											]),
										},
						},
					},
				],
			},
			reviews: page(
				pull.reviews.map((review, i) => ({
					author: { __typename: "User", login: review.author },
					state: review.state,
					submittedAt: pull.updated,
					url: `https://github.com/${repo.owner}/${repo.name}/pull/${pull.number}#pullrequestreview-${i + 1}`,
					commit: { oid: review.commit },
					reactions: { nodes: [] },
				})),
			),
			reviewThreads: page([]),
		};
	}

	/** The repository a route names, when the installation token reaches it. */
	#outage(c: Context): Response {
		return c.json({ message: this.downStatus === 502 ? "Server Error" : "Unprocessable Entity" }, this.downStatus);
	}

	#repo(c: Context): FakeRepo | null {
		const repo = [...this.repos.values()].find(
			(r) => r.owner === c.req.param("owner") && r.name === c.req.param("name"),
		);
		return repo ? this.#reaches(c, repo) : null;
	}

	/** `repo` when the request's token reaches it, as GitHub answers by name or by id alike. */
	#reaches(c: Context, repo: FakeRepo): FakeRepo | null {
		const token = this.#token(c.req.header("Authorization"));
		if (!token) {
			// A person's token reaches what both they and an installation of the App reach.
			const userId = this.#viewer(c.req.header("Authorization"));
			if (userId === null || !repo.readers.has(this.#login(userId))) return null;
			return [...this.installations.values()].some((i) => i.repositories.has(repo.id) && !i.suspended) ? repo : null;
		}
		// Any installation token reads a public repository, as anyone can.
		if (!repo.private && c.req.method === "GET") return repo;
		if (!token.repositories.has(repo.id)) return null;
		return this.installations.get(token.installationId)?.repositories.has(repo.id) ? repo : null;
	}

	/** The page of `items` a request asks for, linking the next page as GitHub does. */
	#page<T>(c: Context, items: T[]): T[] {
		const size = Number(c.req.query("per_page") ?? 30);
		const page = Number(c.req.query("page") ?? 1);
		if (page * size < items.length) {
			const next = new URL(c.req.url);
			next.searchParams.set("page", String(page + 1));
			c.header("Link", `<https://api.github.com${next.pathname}${next.search}>; rel="next"`);
		}
		return items.slice((page - 1) * size, page * size);
	}

	/**
	 * Answers with `body` and its ETag, or `304 Not Modified` when the request already holds that ETag. As GitHub's, the
	 * ETag covers the token too, so another token's read of the same answer is paid.
	 */
	async #conditional(c: Context, body: unknown): Promise<Response> {
		const etag = `"${await sha1(JSON.stringify([c.req.header("Authorization") ?? null, body]))}"`;
		c.header("ETag", etag);
		if (c.req.header("If-None-Match") === etag) return c.body(null, 304);
		return c.json(body);
	}

	/** Whether a request carries a JWT the App's key signed, unexpired. */
	async #app(authorization: string | undefined): Promise<boolean> {
		const [header, payload, signature] = (authorization?.replace(/^Bearer /, "") ?? "").split(".");
		if (!header || !payload || !signature || !this.#publicKey) return false;
		const signed = await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			this.#publicKey,
			fromBase64(
				signature
					.replaceAll("-", "+")
					.replaceAll("_", "/")
					.padEnd(Math.ceil(signature.length / 4) * 4, "="),
			),
			new TextEncoder().encode(`${header}.${payload}`),
		);
		const claims = JSON.parse(
			new TextDecoder().decode(
				fromBase64(
					payload
						.replaceAll("-", "+")
						.replaceAll("_", "/")
						.padEnd(Math.ceil(payload.length / 4) * 4, "="),
				),
			),
		);
		return signed && claims.iss === 42 && claims.exp * 1000 > Date.now() && claims.exp - claims.iat <= 600;
	}

	#token(authorization: string | undefined): { installationId: number; repositories: Set<number> } | null {
		const token = this.#installationTokens.get(authorization?.replace(/^Bearer /, "") ?? "");
		return token && token.expiresAt > Date.now() ? token : null;
	}

	/** Signs a webhook delivery as GitHub does, with the App's webhook secret unless another is given. */
	async sign(body: string, secret = this.webhookSecret): Promise<string> {
		let key = hmacKeys.get(secret);
		if (!key) {
			key = crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
				"sign",
			]);
			hmacKeys.set(secret, key);
		}
		const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await key, new TextEncoder().encode(body)));
		return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
	}

	/** The person approves the App on GitHub's consent page; returns the callback URL GitHub redirects to. */
	authorize(authorizeUrl: string, login: string): string {
		const url = new URL(authorizeUrl);
		const userId = this.users.get(login);
		if (userId === undefined) throw new Error(`no fake user ${login}`);
		if (url.searchParams.get("client_id") !== this.clientId) throw new Error("wrong client_id");
		if (url.searchParams.get("code_challenge_method") !== "S256") throw new Error("no PKCE");
		const code = `code_${++this.#next}`;
		const redirectUri = url.searchParams.get("redirect_uri") ?? "";
		this.#codes.set(code, { userId, challenge: url.searchParams.get("code_challenge") ?? "", redirectUri });
		return `${redirectUri}?code=${code}&state=${url.searchParams.get("state")}`;
	}

	/** Whether any token GitHub issued this person still works. */
	hasGrant(login: string): boolean {
		const userId = this.users.get(login);
		return [...this.#access.values(), ...this.#refresh.values()].some((t) => t.userId === userId);
	}

	/** Every token minted for the installation stops working, as when one is revoked before it expires. */
	revokeInstallation(installationId: number) {
		for (const [token, t] of this.#installationTokens)
			if (t.installationId === installationId) this.#installationTokens.delete(token);
	}

	/** Every token the person holds stops working, as when they revoke the App in their settings. */
	revokeUser(userId: number) {
		for (const map of [this.#access, this.#refresh]) {
			for (const [token, t] of map) if (t.userId === userId) map.delete(token);
		}
	}

	#viewer(authorization: string | undefined): number | null {
		const token = this.#access.get(authorization?.replace(/^Bearer /, "") ?? "");
		return token && token.expiresAt > Date.now() ? token.userId : null;
	}

	#login(userId: number): string {
		for (const [login, id] of this.users) if (id === userId) return login;
		throw new Error(`no fake user ${userId}`);
	}

	/** Answers a Worker's fetch to github.com or api.github.com. */
	fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const req = new Request(input, init);
		const url = new URL(req.url);
		if (url.host === STORAGE_HOST) {
			this.storage.push({ path: url.pathname, authorized: req.headers.has("Authorization") });
			if (this.storageDown) return Promise.resolve(new Response("Unavailable", { status: 503 }));
			const id = Number(url.pathname.split("/").pop());
			if (url.pathname.startsWith("/logs/")) {
				const log = this.#job(id)?.log;
				return Promise.resolve(log === undefined ? new Response("gone", { status: 404 }) : new Response(log));
			}
			const artifact = [...this.repos.values()]
				.flatMap((r) => r.runs.flatMap((run) => run.artifacts ?? []))
				.find((a) => a.id === id);
			return Promise.resolve(artifact ? new Response(artifact.zip) : new Response("gone", { status: 404 }));
		}
		if (url.host !== "github.com" && url.host !== "api.github.com") {
			throw new Error(`unexpected fetch to ${url.host}`);
		}
		return Promise.resolve(this.app.fetch(new Request(`http://fake${url.pathname}${url.search}`, req))).then(
			async (res) => {
				// As GitHub does, every GET answer carries an ETag of its body and the token that read it, and one the request
				// already holds is a 304.
				if (req.method === "GET" && res.status === 200 && !res.headers.has("ETag")) {
					const body = await res.arrayBuffer();
					const token = new TextEncoder().encode(`${req.headers.get("Authorization") ?? ""}\n`);
					const keyed = new Uint8Array(token.byteLength + body.byteLength);
					keyed.set(token);
					keyed.set(new Uint8Array(body), token.byteLength);
					const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", keyed));
					const headers = new Headers(res.headers);
					headers.set("ETag", `"${[...digest].map((b) => b.toString(16).padStart(2, "0")).join("")}"`);
					const held = req.headers.get("If-None-Match") === headers.get("ETag");
					res = new Response(held ? null : body, { status: held ? 304 : 200, headers });
				}
				const authorization = req.headers.get("Authorization") ?? undefined;
				const by = this.#token(authorization) ? "installation" : this.#viewer(authorization) !== null ? "person" : null;
				this.log.push({ method: req.method, path: `${url.pathname}${url.search}`, status: res.status, by });
				return res;
			},
		);
	}
}

/** The branch a ref route names after `prefix`, decoded. */
function refName(path: string, prefix: string): string {
	return decodeURIComponent(path.slice(path.indexOf(prefix) + prefix.length));
}

/** A git-style object id. */
async function sha1(text: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text)));
	return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The App's RSA key, fixed rather than made for each test file, which costs about 40 ms of CPU apiece; it signs only
 * the fake's own tokens, so it guards nothing.
 */
const APP_KEY: JsonWebKey = {
	kty: "RSA",
	n: "ieJHtSRe9OPWAph2PCmh8JBijOsyu64tIin8QwWNCX3g55BdgXOIXOM1iWxSotvzQYvYUxMvu3qlKWCcuj-6-zxqfhEs9ipKHa9haIlLruZw5VBTi-BNe2swO-DTMcG5JnZAH4z-7XHTKjICfX4J8nLty3C4YXeqb0kf70OgBVi_80z7HPIhv7tHtZhZ-765TsXk4ieYP0XiMwlAq13W-wjpOGoqktD4K-oqOTvR7_S-nu7vDdBKc03dTGyVm0ET2FJQU5M813Dkr5NUsTfFYcnQ1tr0D6j2h4-bwdql0YeKoiPCuT9NYm7uDoJ-IG7cw3qTtstOJuTKlug9KkuyTw",
	e: "AQAB",
	d: "CYrcw99BzM-BfbMQ6Ei2d2Kf1kJCernPmPb5dxTR-qidZeSqjR-pWUoPnuIdkNAbxq1eifuXhDp-QbAdkcfuemdCtJ36QZw2x3m5nH6b-4-8m5a7s8AQ84wYhJxZWEEy9GhVyb3FSsys2B6XVdBOzDX5a-jNl5k-9RKy6YST4vPh16SieO2YxWWB2kOu2S2exqspCvqMeqFu5d_pr-wOt4ewFjk47IHOIz1Sr6Ge6oZ1k_LbvB7YjhA2XKe__np0MNGNd0PEYn1r8wlXGYLKYpssz2ScmIR0gYAMaiAj1-MDpcTJngVuxkeyrsM5l0VRFRZsyC5OWbF79yZyhWn7KQ",
	p: "wnl-xcTxE6sYB74ZKRrVA8G4JJeg7tkIw5MzKQX8-4aAD6yje4J4GS9SuaOJRTms97WWs_jsM_ffUo4Myp5PbMD1XhaqFF9E2wdeoAiOosqXmTnNoukqDeCn_H2-TpLZJ5nIo5c2RUqzgAqbO8V6H50sisn7CBR46gKkUqDwJ60",
	q: "tYGAz5HpE2UJZ7tCI0JvhXYsfxeIbQktfteB79Ko6idSgD4TzOvT76zR700ediBvnqcjDB9ZNWr605YfzHFT5-mWHV7YCRCP6qLV5f-IQEHQqSTo9_B8OPCzWEiWNeCr-mA6lKxyNkmBC78lLExsVlIHAUmHImBB1rCoKS3_MWs",
	dp: "DIyUfqSPveorecxtiTZ_CmgEvu-95cvBggVMptgJFB4Aw4IrZnvrzgw8tVf1Mq9fFvjzyZdFfrD_Cy-5aZW_oE_vRWwG-5uOMOgP1hnXQm_6SlvthhavrQeTL3rZve5B7wlAZjYKvXvti1Sj4b6De-jDiA0ykrnnd4pGGkLiXF0",
	dq: "foRgt08ruhspbSb4OP-sIMl4xrYuoGJPViT-K58Zou358e5Tevm_Z0d9pmKJIyoE4__4zBBl7Hg_kpEIZUdxhywpORvNVrQ2vQT4ODPgU3oM6noR8hGtZTtSp-0g1zleZ04AR3XUvsaJrxhz3ub-dUUEIP-RtIKIIhBNhzbKtTU",
	qi: "onRuPl7ItRTv9bXWsgXmk0hJdk1lhHj9XKtyfx5j2QRmBoYYIFfAkdlyegJntyBDWbsNlLtLfLr_xQgcxdW_YFFxKFRgim59fzok9eJoZo5rNgHQ4eWP-f0oDNQ7TKhnAHKvfnsAlMf9FO3UUgc1YBWSzXkKC86XLDM9j01oN5U",
};

/** Each webhook secret's HMAC key, imported once per test file rather than for every delivery it signs. */
const hmacKeys = new Map<string, Promise<CryptoKey>>();

/** The App's key pair, its private half as a PKCS#1 PEM, as GitHub hands out an App's: imported once per test file. */
let appKey: Promise<{ publicKey: CryptoKey; pem: string }> | undefined;

async function importAppKey(): Promise<{ publicKey: CryptoKey; pem: string }> {
	const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
	const { kty, n, e } = APP_KEY;
	const [publicKey, privateKey] = await Promise.all([
		crypto.subtle.importKey("jwk", { kty, n, e }, algorithm, false, ["verify"]),
		crypto.subtle.importKey("jwk", APP_KEY, algorithm, true, ["sign"]),
	]);
	const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", privateKey)) as ArrayBuffer);
	// PrivateKeyInfo is SEQUENCE { version, algorithm, OCTET STRING { the PKCS#1 key } }.
	const info = der(pkcs8, 0);
	const version = der(pkcs8, info.start);
	const keyAlgorithm = der(pkcs8, version.end);
	const key = der(pkcs8, keyAlgorithm.end);
	const base64 = btoa(String.fromCharCode(...pkcs8.subarray(key.start, key.end)));
	const pem = `-----BEGIN RSA PRIVATE KEY-----\n${base64.match(/.{1,64}/g)?.join("\n")}\n-----END RSA PRIVATE KEY-----\n`;
	return { publicKey, pem };
}

/** The DER element at `offset`: where its contents start and where it ends. */
function der(bytes: Uint8Array, offset: number): { start: number; end: number } {
	let length = bytes[offset + 1] ?? 0;
	let start = offset + 2;
	if (length & 0x80) {
		const count = length & 0x7f;
		length = 0;
		for (let i = 0; i < count; i++) length = (length << 8) | (bytes[start + i] ?? 0);
		start += count;
	}
	return { start, end: start + length };
}
