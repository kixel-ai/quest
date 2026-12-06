import { describe, expect, test } from "bun:test";
import {
	QUOTA_AGE,
	type QuotaUpload,
	parseQuota,
} from "../packages/core/src/core";

const NOW = Date.parse("2030-03-04T12:00:00Z");
const AT = NOW / 1000;
const RESET = AT + 1800;

const sample = (
	resource: string,
	used: number,
	extra: Record<string, unknown> = {},
) => ({
	resource,
	limit: 5000,
	used,
	reset: RESET,
	...extra,
});
const upload = (extra: Record<string, unknown> = {}) => ({
	host: "fedora",
	at: AT,
	samples: [sample("core", 1)],
	...extra,
});

describe("parseQuota", () => {
	test("keeps an upload exactly, trimming the host", () => {
		const sent: QuotaUpload = {
			host: "fedora",
			at: AT - 3600,
			samples: [
				{ resource: "core", limit: 5000, used: 5000, reset: AT - 3600 },
				{ resource: "graphql", limit: 5000, used: 0, reset: AT },
			],
		};
		expect(parseQuota(JSON.parse(JSON.stringify(sent)), NOW)).toEqual(sent);
		expect(parseQuota(upload({ host: "  fedora " }), NOW).host).toBe("fedora");
		expect(parseQuota(upload({ requests: 0 }), NOW).requests).toBe(0);
		expect(
			parseQuota(upload({ samples: [], requests: 419 }), NOW).requests,
		).toBe(419);
		expect(
			parseQuota(upload({ samples: [], requests: 1, partial: true }), NOW)
				.partial,
		).toBe(true);
		expect(parseQuota(upload(), NOW)).not.toHaveProperty("requests");
		// The oldest and newest times a sample may claim, and the widest reset around it.
		const oldest = Math.ceil((NOW - QUOTA_AGE) / 1000);
		expect(
			parseQuota(
				upload({
					at: oldest,
					samples: [sample("core", 1, { reset: oldest - 300 })],
				}),
				NOW,
			).at,
		).toBe(oldest);
		expect(
			parseQuota(
				upload({
					at: AT + 300,
					samples: [sample("core", 1, { reset: AT + 300 + 3900 })],
				}),
				NOW,
			).at,
		).toBe(AT + 300);
	});

	test.each([
		["a non-object", [], "not an object"],
		["an unknown field", upload({ extra: 1 }), "unknown field extra"],
		["a negative request count", upload({ requests: -1 }), "requests"],
		["a fractional request count", upload({ requests: 0.5 }), "requests"],
		["an oversized request count", upload({ requests: 2 ** 32 }), "requests"],
		["a textual request count", upload({ requests: "9" }), "requests"],
		["partial coverage without a count", upload({ partial: true }), "partial"],
		[
			"partial coverage that claims zero",
			upload({ requests: 0, partial: true }),
			"partial",
		],
		[
			"neither samples nor a count",
			upload({ samples: [] }),
			"no samples or requests",
		],
		[
			"too many samples",
			upload({
				samples: [sample("core", 1), sample("graphql", 1), sample("core", 2)],
			}),
			"at most 2",
		],
		[
			"a resource sampled twice",
			upload({ samples: [sample("core", 1), sample("core", 2)] }),
			"sampled twice",
		],
		[
			"an unknown resource",
			upload({ samples: [sample("search", 1)] }),
			"neither core nor graphql",
		],
		[
			"a sample past its limit",
			upload({ samples: [sample("core", 5001)] }),
			"more than its limit",
		],
		[
			"a zero limit",
			upload({ samples: [sample("core", 0, { limit: 0 })] }),
			"more than its limit",
		],
		["a negative use", upload({ samples: [sample("core", -1)] }), "used"],
		["a fractional use", upload({ samples: [sample("core", 1.5)] }), "used"],
		[
			"a token in a sample",
			upload({ samples: [sample("core", 1, { token: "ghp_x" })] }),
			"unknown field token",
		],
		[
			"a reset too late",
			upload({ samples: [sample("core", 1, { reset: AT + 3600 + 301 })] }),
			"within an hour",
		],
		[
			"a reset before at",
			upload({ samples: [sample("core", 1, { reset: AT - 301 })] }),
			"within an hour",
		],
		["a host spanning lines", upload({ host: "fedora\nlaptop" }), "one line"],
		["a blank host", upload({ host: "  " }), "one line"],
		["a long host", upload({ host: "x".repeat(101) }), "at most 100"],
		["no at", upload({ at: undefined }), "last week"],
		["a textual at", upload({ at: "now" }), "last week"],
		["an at ahead of the clock", upload({ at: AT + 301 }), "last week"],
		[
			"an at over a week old",
			upload({ at: Math.floor((NOW - QUOTA_AGE) / 1000) - 1 }),
			"last week",
		],
		[
			"one bad sample of two",
			upload({ samples: [sample("core", 1), sample("graphql", 9999)] }),
			"more than",
		],
	])("refuses %s", (_, value, message) => {
		expect(() => parseQuota(value, NOW)).toThrow(message);
	});
});
