// The GitHub backend of the forge reads: each read as GitHub answers it, live.
import type {
	Answer,
	ClaimSources,
	Forge,
	Holdings,
	OpenPull,
	PullFiles,
	PullRequest,
	PullView,
	Repository,
	Status,
	Watch,
	WatchOptions,
} from "@kixel-ai/quest-core";
import { held, openPullRequests } from "./claims";
import { type GitHubReadDependencies, GitHubReader, object, string } from "./client";
import { openPullFiles } from "./files";
import { pullRequestStatus, pullRequestStatuses } from "./status";
import { pullView } from "./view";
import { watchLanding, watchPull } from "./wait";

/** Reads from GitHub with the dependencies' token. */
export class GitHubForge implements Forge {
	readonly name = "GitHub";
	#viewer: Promise<string> | undefined;
	readonly #resolveViewer: (() => Promise<string>) | undefined;

	/** `viewer` names (or resolves) the person reading when the token is not theirs, such as an App installation's. */
	constructor(
		private readonly deps: GitHubReadDependencies,
		viewer?: string | (() => Promise<string>),
	) {
		if (typeof viewer === "string") this.#viewer = Promise.resolve(viewer);
		else if (viewer !== undefined) this.#resolveViewer = viewer;
	}

	viewer(): Promise<string> {
		return this.#viewerOn(new GitHubReader(this.deps));
	}

	/** The viewer, read on `github`, whose deadline then bounds the read; kept once read, and read again after a failure. */
	#viewerOn(github: GitHubReader): Promise<string> {
		this.#viewer ??= this.#resolveViewer
			? this.#resolveViewer()
			: github.graphql("query { viewer { login } }", {}).then((data) => string(object(data.viewer).login));
		const read = this.#viewer;
		read.catch(() => {
			if (this.#viewer === read) this.#viewer = undefined;
		});
		return read;
	}

	async status(pull: PullRequest): Promise<Answer<Status>> {
		return live(await pullRequestStatus(pull, this.deps));
	}

	async statuses(pulls: PullRequest[]): Promise<Answer<Status>[]> {
		return (await pullRequestStatuses(pulls, this.deps)).map(live);
	}

	async pulls(repository: Repository): Promise<Answer<OpenPull[]>> {
		return live(await openPullRequests(new GitHubReader(this.deps), repository));
	}

	async files(repository: Repository): Promise<Answer<PullFiles[]>> {
		return live(await openPullFiles(new GitHubReader(this.deps), repository, this.deps.holdEnds));
	}

	async held(sources: ClaimSources, branches: string[]): Promise<Answer<Holdings>> {
		return live(await held(new GitHubReader(this.deps), sources, branches));
	}

	watch(pull: PullRequest, options: WatchOptions): Watch {
		const github = new GitHubReader(this.deps, options.deadline);
		return watchPull(github, this.deps, pull, options.since, { viewer: () => this.#viewerOn(github) });
	}

	watchLanding(pulls: PullRequest[], options: { deadline: number }): Watch {
		const github = new GitHubReader(this.deps, options.deadline);
		return watchLanding(github, this.deps, pulls);
	}

	async view(pull: PullRequest): Promise<Answer<PullView>> {
		return live(await pullView(new GitHubReader(this.deps), pull));
	}
}

const live = <T>(value: T): Answer<T> => ({ value, asOf: null });
