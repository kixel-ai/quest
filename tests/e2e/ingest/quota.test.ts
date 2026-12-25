import { expect, test } from "bun:test";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { ingestServer, NOW } from "./server";

const { postTwice, select } = ingestServer();

test("quota samples and request counts land", async () => {
	const at = NOW / 1000 - 60;
	const quota = {
		host: "what-the-host-says",
		at,
		samples: [{ resource: "core", limit: 5000, used: 10, reset: at + 600 }],
		requests: 42,
	};
	expect(await postTwice(INGEST.quota.path, quota)).toEqual({ rows: { quota_samples: 1, quota_requests: 1 } });
	expect(await select("SELECT person, host, resource, at, used FROM quota_samples FINAL")).toEqual([
		{ person: "kixelated", host: "laptop", resource: "core", at: "2030-03-04 12:29:00", used: 10 },
	]);
	// The count is the clock hour before the sample's.
	expect(await select("SELECT host, hour, requests, partial FROM quota_requests FINAL")).toEqual([
		{ host: "laptop", hour: "2030-03-04 11:00:00", requests: 42, partial: false },
	]);
});
