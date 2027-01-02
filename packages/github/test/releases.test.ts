import { expect, test } from "bun:test";
import { GitHubHttpError } from "../src/http";
import { latestRelease, MAX_RELEASE_PAGES } from "../src/releases";

const notFound = () => new GitHubHttpError(404, "Not Found");

test("queries releases/latest first and skips pagination on versioned repositories", async () => {
	const seen: string[] = [];
	const latest = await latestRelease(async (path) => {
		seen.push(path);
		if (path === "releases/latest") return { tag_name: "v1.2.3", id: 42 };
		throw new Error(`unexpected request: ${path}`);
	});
	expect(latest).toBe("v1.2.3 (#42)");
	expect(seen).toEqual(["releases/latest"]);
});

test("rethrows non-404 errors on releases/latest without falling back to listings", async () => {
	const seen: string[] = [];
	await expect(
		latestRelease(async (path) => {
			seen.push(path);
			throw new GitHubHttpError(500, "Server Error");
		}),
	).rejects.toThrow("Server Error");
	expect(seen).toEqual(["releases/latest"]);
});

test("falls back to listing releases on 404 to prove absence, and propagates listing 404s", async () => {
	const seen: string[] = [];
	expect(
		await latestRelease(async (path) => {
			seen.push(path);
			if (path === "releases/latest") throw notFound();
			if (path === "releases?per_page=100&page=1")
				return [
					{ draft: true, prerelease: false },
					{ draft: false, prerelease: true },
				];
			throw new Error(`unexpected request: ${path}`);
		}),
	).toBe("none");
	expect(seen).toEqual(["releases/latest", "releases?per_page=100&page=1"]);

	// An inaccessible repository 404s on the listing too and must not report "none".
	await expect(
		latestRelease(async () => {
			throw notFound();
		}),
	).rejects.toThrow("Not Found");
});

test("re-reads releases/latest if a published release appears during fallback listing", async () => {
	let latestCalls = 0;
	const latest = await latestRelease(async (path) => {
		if (path === "releases/latest") {
			latestCalls++;
			if (latestCalls === 1) throw notFound();
			return { tag_name: "v2.0.0", id: 99 };
		}
		if (path === "releases?per_page=100&page=1") return [{ draft: false, prerelease: false }];
		throw new Error(`unexpected request: ${path}`);
	});
	expect(latest).toBe("v2.0.0 (#99)");
	expect(latestCalls).toBe(2);
});

test("bounds fallback pagination and fails closed when too many drafts or prereleases exist", async () => {
	let pages = 0;
	const fullPage = Array.from({ length: 100 }, () => ({ draft: false, prerelease: true }));
	await expect(
		latestRelease(async (path) => {
			if (path === "releases/latest") throw notFound();
			if (path.startsWith("releases?per_page=100&page=")) {
				pages++;
				return fullPage;
			}
			throw new Error(`unexpected request: ${path}`);
		}),
	).rejects.toThrow(`Exceeded ${MAX_RELEASE_PAGES} pages`);
	expect(pages).toBe(MAX_RELEASE_PAGES);
});

test("rejects malformed releases/latest payloads", async () => {
	for (const payload of [
		null,
		{ tag_name: "", id: 1 },
		{ tag_name: "v1\n2", id: 1 },
		{ tag_name: "v1`2", id: 1 },
		{ tag_name: "v1", id: 1.5 },
	])
		await expect(latestRelease(async () => payload)).rejects.toThrow("Invalid latest release");
});
