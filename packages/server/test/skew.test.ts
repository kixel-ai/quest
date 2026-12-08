import { describe, expect, test } from "bun:test";

import { type Wire, skew } from "../scripts/skew";
import { PARSERS } from "../src/wire";
import { NOW, PAYLOADS } from "./wire";

const head: Wire = { parsers: PARSERS, payloads: PAYLOADS, now: NOW };

/** `wire` with `endpoint`'s payloads replaced. */
const sending = (wire: Wire, endpoint: string, payloads: unknown[]): Wire => ({
	...wire,
	payloads: { ...wire.payloads, [endpoint]: payloads },
});

/** `wire` with `endpoint`'s parser replaced, or removed for undefined. */
const parsing = (wire: Wire, endpoint: string, parse?: Wire["parsers"][string]): Wire => {
	const parsers = { ...wire.parsers };
	if (parse === undefined) delete parsers[endpoint];
	else parsers[endpoint] = parse;
	return { ...wire, parsers };
};

const [queue] = PAYLOADS.queue;
const [event] = queue.events;
/** The queue payload with its event carrying `fields`. */
const queueWith = (fields: Record<string, unknown>) => ({ ...queue, events: [{ ...event, ...fields }] });

describe("payloads", () => {
	test.each(Object.keys(PAYLOADS) as (keyof typeof PAYLOADS)[])(
		"%s parse whole under this tree's parser",
		(endpoint) => {
			for (const payload of PAYLOADS[endpoint]) {
				const parse = PARSERS[endpoint] as (body: unknown, now: number) => unknown;
				expect(parse(JSON.parse(JSON.stringify(payload)), NOW)).toEqual(payload);
			}
		},
	);
});

describe("skew", () => {
	test("finds nothing between a tree and itself", () => {
		expect(skew(head, head)).toEqual([]);
	});

	test("flags a field a new sender adds before the old server accepts it", () => {
		const added = sending(head, "queue", [queueWith({ priority: 1 })]);
		expect(skew(head, added)).toEqual([
			"the old server refuses the new sender's queue payload 1: malformed queue post: an event has an unknown field priority",
		]);
		// Once the base server takes it, the same sender passes.
		expect(
			skew(parsing(head, "queue", tolerantOf("priority")), sending(added, "queue", [queueWith({ priority: 1 })])),
		).toEqual([]);
	});

	test("flags a new server tightening a parser an old sender's payload breaks", () => {
		const tightened = parsing(head, "queue", (body) => {
			const parsed = PARSERS.queue(body);
			if (parsed.events.some((e) => e.reason === null)) throw new Error("a reason is required");
			return parsed;
		});
		expect(skew(head, tightened)).toEqual([
			"the new server refuses the old sender's queue payload 1: a reason is required",
		]);
	});

	test("passes a server dropping a field only once the old sender no longer posts it", () => {
		const base = parsing(head, "queue", tolerantOf("legacy"));
		// The base's senders already stopped posting `legacy`, so the contracted parser breaks nothing.
		expect(skew(base, head)).toEqual([]);
		const stillSent = sending(base, "queue", [queueWith({ legacy: true })]);
		expect(skew(stillSent, head)).toEqual([
			"the new server refuses the old sender's queue payload 1: malformed queue post: an event has an unknown field legacy",
		]);
	});

	test("flags an endpoint one side posts and the other does not serve", () => {
		expect(skew(parsing(head, "task-cache"), head)).toEqual([
			"the new sender posts task-cache, an endpoint the old server does not serve",
		]);
		expect(skew(head, parsing(head, "task-cache"))).toEqual([
			"the old sender posts task-cache, an endpoint the new server does not serve",
		]);
	});
});

/** A queue parser that takes `field` on each event, as a server that expanded to it, or has yet to contract it, does. */
function tolerantOf(field: string): Wire["parsers"][string] {
	return (body) => {
		const { events, ...rest } = body as typeof queue;
		return PARSERS.queue({
			...rest,
			events: events.map((e: Record<string, unknown>) =>
				Object.fromEntries(Object.entries(e).filter(([k]) => k !== field)),
			),
		});
	};
}
