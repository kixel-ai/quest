import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { expect, test } from "vitest";

test("migrations apply to D1", async () => {
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	const { results } = await env.DB.prepare("SELECT name FROM d1_migrations").all();
	expect(results).toHaveLength(env.TEST_MIGRATIONS.length);
});

test("home page says it is Kixel Quest", async () => {
	const res = await SELF.fetch("https://kixel.quest/");
	expect(res.status).toBe(200);
	expect(await res.text()).toContain("<title>Kixel Quest</title>");
});

test("unknown paths are 404", async () => {
	const res = await SELF.fetch("https://kixel.quest/nope");
	expect(res.status).toBe(404);
});
