// Sender requests, independent of the server's route table. The body fixtures determine which POSTs are in use.
import { INGEST, INGEST_PRICES, INGEST_REPOSITORIES, REVIEW_DECISIONS } from "@kixel-ai/quest-protocol/ingest";
import {
	GITHUB_READ_TOKEN,
	GITHUB_READ_TOKEN_EXHAUSTED,
	GITHUB_READ_TOKEN_REJECTED,
	parseGitHubReadToken,
} from "@kixel-ai/quest-protocol/ingest/github-token";
import { PR_STATE, parsePrStateRequest, parsePrStateResponse } from "@kixel-ai/quest-protocol/pr-state";
import { TASK_CACHE_EVENTS_PATH } from "@kixel-ai/quest-protocol/task-cache";

import type { Probe } from "../../scripts/http-skew";

export function* requests(payloads: Record<string, unknown[]>): Generator<Probe> {
	for (const writer of [true, false]) {
		yield {
			path: INGEST_REPOSITORIES,
			token: "ingest",
			writer,
			status: 200,
			read(value) {
				const { repositories, incomplete } = value as { repositories: unknown; incomplete?: unknown };
				if (
					!Array.isArray(repositories) ||
					repositories.length !== Number(writer) ||
					(writer && repositories[0] !== "kixel-ai/quest") ||
					(incomplete !== undefined && typeof incomplete !== "boolean")
				)
					throw new Error("unexpected repository list");
			},
		};
		const params = new URLSearchParams({
			repository: "kixel-ai/quest",
			[GITHUB_READ_TOKEN_REJECTED]: "a".repeat(64),
			[GITHUB_READ_TOKEN_EXHAUSTED]: "b".repeat(64),
		});
		yield {
			path: `${GITHUB_READ_TOKEN}?${params}`,
			token: "broker",
			writer,
			status: writer ? 200 : 404,
			read: parseGitHubReadToken,
		};
		yield {
			path: `${REVIEW_DECISIONS}?repositoryId=7&number=7&statuses=SC_1&unrecorded=1`,
			token: "ingest",
			writer,
			status: writer ? 200 : 403,
			read(value) {
				if (
					!Array.isArray(value) ||
					value[0]?.status !== "SC_1" ||
					!Array.isArray(value[0]?.coveredStatuses) ||
					!Array.isArray(value[0]?.decisions)
				)
					throw new Error("unexpected review decisions");
			},
		};
	}
	yield {
		path: INGEST_PRICES,
		token: "ingest",
		status: 200,
		read(value) {
			const catalog = value as Record<string, { models?: unknown } | null>;
			for (const provider of ["anthropic", "openai", "google"])
				if (typeof catalog[provider]?.models !== "object") throw new Error(`unexpected price catalog: no ${provider}`);
		},
	};
	yield {
		path: "/api/runaways",
		token: "query",
		status: 200,
		read(value) {
			const { count, sessions } = value as { count: unknown; sessions: unknown };
			if (!Array.isArray(sessions) || count !== sessions.length) throw new Error("unexpected runaway sessions");
		},
	};
	const host = new Set<string>([
		INGEST.heartbeats.path,
		INGEST["host-metrics"].path,
		INGEST.quota.path,
		INGEST["subscription-quota"].path,
	]);
	for (const [path, bodies] of Object.entries(payloads)) {
		if (!bodies.length) continue;
		const body = bodies[0];
		const post = { path, body, token: "ingest", status: 200 };
		if (path === TASK_CACHE_EVENTS_PATH) {
			yield { ...post, token: "cache", status: 204 };
		} else if (path === PR_STATE.path) {
			for (const body of bodies) {
				const asked = parsePrStateRequest(body);
				yield {
					...post,
					body,
					read(value) {
						parsePrStateResponse(value, asked);
					},
				};
			}
			yield { ...post, writer: false, status: 403 };
		} else if (path === INGEST.queue.path) {
			yield { ...post, trusted: true, writer: false };
			yield { ...post, status: 403 };
		} else {
			yield { ...post, writer: !host.has(path) };
			if (!host.has(path)) yield { ...post, writer: false, status: 422 };
			if (path === INGEST.ci.path) yield { ...post, token: "job.test.signature", writer: false };
		}
	}
}
