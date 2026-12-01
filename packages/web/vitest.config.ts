import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { unstable_readConfig } from "wrangler";
// Two projects: test/unit/ runs in Node, for code that needs no binding, and the rest in workerd against a local D1
// with the real migrations. A test that imports `cloudflare:test` fails to load in test/unit/, so none lands there by
// mistake, and `cloudflare:workers` loads there as test/unit/workers.ts, which fails whatever uses it. Each workerd
// test file costs a workerd start, and each of its tests the file's setup, so a test that needs no binding belongs in
// test/unit/.
export default defineConfig(async () => {
	const config = fileURLToPath(new URL("./wrangler.jsonc", import.meta.url));
	const organization = unstable_readConfig({ config }).vars.GITHUB_ORG;
	if (typeof organization !== "string" || !organization) throw new Error("wrangler.jsonc requires GITHUB_ORG");
	const migrations = await readD1Migrations(fileURLToPath(new URL("./migrations", import.meta.url)));
	return {
		envDir: false,
		test: {
			// Tests fake the clock and never wait on real time, so a wall-clock limit would measure only the host's
			// load: vitest's 5 s default failed tests that take 0.3 s alone. This one only catches a test awaiting what
			// never comes.
			testTimeout: 5 * 60_000,
			hookTimeout: 5 * 60_000,
			projects: [
				// Only our tests: direnv's .direnv/flake-inputs holds other projects' suites.
				{
					extends: true,
					resolve: {
						alias: { "cloudflare:workers": fileURLToPath(new URL("./test/unit/workers.ts", import.meta.url)) },
					},
					test: { name: "unit", include: ["test/unit/**/*.test.ts"], environment: "node" },
				},
				{
					extends: true,
					test: { name: "workers", include: ["test/**/*.test.ts"], exclude: ["test/unit/**"] },
					plugins: [
						// Resolve packages' production builds, as wrangler's bundle does. Their development builds, which
						// Vite picks outside production, cost about a tenth of the suite's CPU: micromark's reads each
						// character code through a module getter and checks its own asserts. Vite appends its default
						// conditions to any given, so the default is replaced once resolved.
						{
							name: "production-conditions",
							configResolved(config) {
								let replaced = false;
								for (const environment of Object.values(config.environments)) {
									const conditions = environment.resolve.conditions as string[];
									const at = conditions.indexOf("development|production");
									if (at >= 0) conditions[at] = "production";
									replaced ||= at >= 0;
								}
								if (!replaced) throw new Error("Vite no longer picks development builds as this config expects");
							},
						},
						cloudflareTest({
							// workerd's verbose log prints every error leaving a Durable Object method as "Uncaught (in
							// promise)", even when its caller handles it. A truly unhandled rejection still fails the run.
							verbose: false,
							wrangler: { configPath: config },
							miniflare: {
								// Every test runs at the same faked instant, and nothing can empty the Cache API between
								// tests, so a report kept under that instant would outlive its test. A test that needs one
								// fakes `caches.default`.
								cache: false,
								// Fixed test bindings override local .env and .dev.vars values.
								bindings: {
									TEST_MIGRATIONS: migrations,
									GITHUB_ORG: organization,
									TOKEN_KEY: btoa("test-key-test-key-test-key-test!"),
									ALERT_WEBHOOK: "https://discord.test/api/webhooks/1/alert",
									// Test-only B2 keys, each naming itself, and Nix signing keys made for these tests.
									...Object.fromEntries(
										["PUBLIC_RELEASE", "PUBLIC_CI", "PRIVATE"].flatMap((bucket) =>
											["READ", "WRITE"].flatMap((access) => [
												[`NIX_B2_${bucket}_${access}_KEY_ID`, `${bucket}_${access}`],
												[`NIX_B2_${bucket}_${access}_KEY`, `${bucket}_${access}_SECRET`],
											]),
										),
									),
									NIX_SIGNING_KEY_PUBLIC:
										"nix.test-1:OIcrHhDzzL2WqsV++6ETgBD4koUkHG5paGeNaCY+VnaLeHp3riERyN3avcSEjvzDzLWHopHaNY3hRM2R1EXThA==",
									NIX_SIGNING_KEY_PRIVATE:
										"nix.test-private-1:w1bEyMF6dB65PsDA66SgVxk82/ts14x0qRBDNipq3/wcskNiQW9rN5Pn6jgahCpp32DfL4LyFq6NLKH3moL4Jw==",
									MBX_B2_KEY_ID: "MINT",
									MBX_B2_KEY: "MINT_SECRET",
									...Object.fromEntries(
										["PUBLIC", "PRIVATE"].flatMap((bucket) =>
											["READ", "WRITE"].flatMap((access) => [
												[`TASKS_B2_${bucket}_${access}_KEY_ID`, `TASKS_${bucket}_${access}`],
												[`TASKS_B2_${bucket}_${access}_KEY`, `TASKS_${bucket}_${access}_SECRET`],
											]),
										),
									),
									// The SHA-256 of "runner-token".
									TASKS_RUNNER_TOKEN_SHA256: "447b7514af61c88a422274f581deb10cf5bae817a7809b3e762412fe01dca462",
								},
							},
						}),
					],
				},
			],
		},
	};
});
