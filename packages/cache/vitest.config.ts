import { createHash, generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { unstable_readConfig } from "wrangler";

const { d1_databases, durable_objects, r2_buckets, ratelimits, routes, triggers } = unstable_readConfig({
	config: "wrangler.jsonc",
});
const quota = ratelimits.find(({ name }) => name === "ANONYMOUS_LOOKUPS")?.simple;
if (quota?.limit !== 60 || quota.period !== 60) {
	throw new Error("Anonymous task lookups and their events must be limited to 60 per minute");
}
if (
	d1_databases.length ||
	durable_objects.bindings.length ||
	triggers.crons?.length ||
	r2_buckets.length !== 2 ||
	!["public", "private"].every((v) =>
		r2_buckets.some((b) => b.binding === `CI_LOGS_${v.toUpperCase()}` && b.bucket_name === `ci-logs-${v}`),
	) ||
	!routes?.some((r) => typeof r === "object" && r.pattern === "kixel.quest/ci/logs/*")
) {
	throw new Error("The cache Worker must run without database, non-log object storage, or cron bindings");
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateOwners = ["KIXEL_AI", "KIXELATED", "MOQ_DEV"];

const signingKeys = Object.fromEntries(
	privateOwners.map((owner) => {
		const { d, x } = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
		if (d === undefined || x === undefined) throw new Error("Incomplete test signing key");
		const bytes = Buffer.concat([Buffer.from(d, "base64url"), Buffer.from(x, "base64url")]);
		return [
			`NIX_SIGNING_KEY_PRIVATE_${owner}`,
			`nix.test-${owner.toLowerCase().replaceAll("_", "-")}-1:${bytes.toString("base64")}`,
		];
	}),
);

export default defineConfig({
	envDir: false,
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "wrangler.jsonc" },
			miniflare: {
				bindings: {
					CI_LOGS_WRITER_TOKEN_SHA256: hash("ci-log-writer"),
					CF_ACCESS_TEAM: "example",
					CF_ACCESS_AUD: "logs",
					GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
					ORG_READ_TOKEN_SHA256: JSON.stringify({
						"moq-dev": [hash("moq-reader"), hash("both-reader")],
						"kixel-ai": [hash("kixel-reader"), hash("both-reader")],
					}),
					TASKS_RUNNER_TOKEN_SHA256: `${hash("runner")}\n`,
					TASK_CACHE_EVENTS_TOKEN: "cache-test-token",
					MBX_R2_PARENT_KEY_ID: "MBX",
					MBX_R2_API_TOKEN: "test-mbx-token",
					NIX_SIGNING_KEY_PUBLIC:
						"nix.test-1:OIcrHhDzzL2WqsV++6ETgBD4koUkHG5paGeNaCY+VnaLeHp3riERyN3avcSEjvzDzLWHopHaNY3hRM2R1EXThA==",
					...signingKeys,
					NIX_R2_ENDPOINT: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/",
					...Object.fromEntries(
						[
							"NIX_R2_PUBLIC_RELEASE",
							"NIX_R2_PUBLIC_CI",
							...privateOwners.map((owner) => `NIX_R2_PRIVATE_${owner}`),
							"TASKS_B2_PUBLIC",
							"TASKS_B2_PRIVATE",
						].flatMap((bucket) =>
							["READ", "WRITE"].flatMap((access) => [
								[`${bucket}_${access}_KEY_ID`, `${bucket}_${access}`],
								[`${bucket}_${access}_KEY`, "test-s3-key"],
							]),
						),
					),
				},
			},
		}),
	],
	test: { include: ["test/**/*.test.ts"] },
});
