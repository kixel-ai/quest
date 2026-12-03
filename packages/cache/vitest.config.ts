import { createHash, generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { unstable_readConfig } from "wrangler";

const { d1_databases, durable_objects, r2_buckets, triggers } = unstable_readConfig({ config: "wrangler.jsonc" });
if (d1_databases.length || durable_objects.bindings.length || r2_buckets.length || triggers.crons?.length) {
	throw new Error("The cache Worker must run without database, object storage, or cron bindings");
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

export default defineConfig({
	envDir: false,
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "wrangler.jsonc" },
			miniflare: {
				cache: false,
				bindings: {
					GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
					ORG_READ_TOKEN_SHA256: JSON.stringify({
						"moq-dev": [hash("moq-reader")],
						"kixel-ai": [hash("kixel-reader")],
					}),
					TASKS_RUNNER_TOKEN_SHA256: `${hash("runner")}\n`,
					TASK_CACHE_EVENTS_TOKEN: "cache-test-token",
					MBX_B2_KEY_ID: "MBX",
					MBX_B2_KEY: "test-mbx-key",
					NIX_SIGNING_KEY_PUBLIC:
						"nix.test-1:OIcrHhDzzL2WqsV++6ETgBD4koUkHG5paGeNaCY+VnaLeHp3riERyN3avcSEjvzDzLWHopHaNY3hRM2R1EXThA==",
					NIX_SIGNING_KEY_PRIVATE:
						"nix.test-private-1:w1bEyMF6dB65PsDA66SgVxk82/ts14x0qRBDNipq3/wcskNiQW9rN5Pn6jgahCpp32DfL4LyFq6NLKH3moL4Jw==",
					...Object.fromEntries(
						[
							"NIX_B2_PUBLIC_RELEASE",
							"NIX_B2_PUBLIC_CI",
							"NIX_B2_PRIVATE",
							"TASKS_B2_PUBLIC",
							"TASKS_B2_PRIVATE",
						].flatMap((bucket) =>
							["READ", "WRITE"].flatMap((access) => [
								[`${bucket}_${access}_KEY_ID`, `${bucket}_${access}`],
								[`${bucket}_${access}_KEY`, "test-b2-key"],
							]),
						),
					),
				},
			},
		}),
	],
	test: { include: ["test/**/*.test.ts"] },
});
