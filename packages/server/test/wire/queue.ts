import type { parse } from "../../src/endpoints/queue";
import { bodies, type Canonical, iso, MINUTE, NOW, REPOSITORY, REPOSITORY_ID, sha } from "./shared";

type Body = ReturnType<typeof parse>;

type Unsent = "commit";

/** A landing, which carries no failing jobs; the queue variants a drop's failures refuse start from it. */
const landing = {
	repositoryId: REPOSITORY_ID,
	events: [
		{
			repository: REPOSITORY,
			base: "main",
			number: 7,
			candidate: sha(1),
			state: "landed",
			at: iso(NOW - MINUTE),
			durationMs: 5000,
			reason: null,
		},
	],
} satisfies Body;

export const canonical = [
	{
		repositoryId: REPOSITORY_ID,
		snapshot: {
			repository: REPOSITORY,
			base: "main",
			at: iso(NOW),
			entries: [{ number: 8, state: "queued", enqueuedAt: iso(NOW - MINUTE) }],
		},
		events: [
			{
				repository: REPOSITORY,
				base: "main",
				number: 6,
				candidate: sha(2),
				state: "dropped",
				at: iso(NOW - MINUTE),
				durationMs: 5000,
				reason: "FAILED_CHECKS",
				failures: [{ workflow: "Queue build", job: "Build", step: "just gate", units: ["test:packages/land"] }],
			},
		],
	},
	landing,
] satisfies Canonical<Body, Unsent>;

export const payloads = bodies<Body, Unsent>(canonical, {
	"snapshot.entries.state": {
		queued: null,
		testing: {
			repositoryId: REPOSITORY_ID,
			events: [],
			snapshot: {
				repository: REPOSITORY,
				base: "main",
				at: iso(NOW),
				entries: [{ number: 8, state: "testing", enqueuedAt: iso(NOW - MINUTE), testingSince: iso(NOW) }],
			},
		},
	},
	"events.state": { dropped: null, landed: landing, queued: landing, testing: landing },
});
