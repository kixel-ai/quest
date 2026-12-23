import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../packages/cli/src/main";
import { upgrade } from "../packages/cli/src/sys/upgrade";

test("upgrade --version belongs to upgrade and never replaces the checkout's Bun", async () => {
	let output = "";
	const write = (line: string) => {
		output += line;
	};
	expect(
		await main(["upgrade", "--version", "v1.2.3"], {
			stdout: write,
			stderr: write,
			entry: [import.meta.filename, process.execPath],
		}),
	).toBe(1);
	expect(output).toContain("checkout");
});

test("managed installations give their own upgrade commands", async () => {
	for (const [path, hint] of [
		["/nix/store/hash-quest/bin/quest", "nix profile upgrade quest"],
		["C:\\Users\\me\\mise\\installs\\quest\\1\\quest.exe", "mise upgrade github:kixel-ai/quest"],
	]) {
		await expect(upgrade({}, { path, compiled: true, current: "1.0.0" })).rejects.toThrow(hint);
	}
});

test("a current Windows install removes only its own previous images", async () => {
	const dir = mkdtempSync(join(tmpdir(), "quest-upgrade-"));
	try {
		const path = join(dir, "custom.exe");
		const suffix = ".quest-upgrade-12345678-abcd-abcd-abcd-123456789abc.old";
		const install = { path, compiled: true, current: "1.2.3", windows: true };
		writeFileSync(path, "current");
		writeFileSync(`${path}.old`, "backup");
		writeFileSync(join(dir, `other.exe${suffix}`), "other");
		const before = readdirSync(dir).sort();
		for (const check of [false, true]) {
			writeFileSync(path + suffix, "previous");
			await upgrade({ version: "v1.2.3", check }, install);
			expect(readdirSync(dir).sort()).toEqual(before);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("release redirect, check, verified replacement and corrupt download", async () => {
	const dir = mkdtempSync(join(tmpdir(), "quest-upgrade-"));
	const path = join(dir, "custom");
	const previous = join(dir, "previous");
	const windows = process.platform === "win32";
	const name = windows ? "quest.exe" : "quest";
	const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
	const target = windows
		? "pc-windows-msvc.zip"
		: process.platform === "darwin"
			? "apple-darwin.tar.gz"
			: "unknown-linux-gnu.tar.gz";
	const asset = `quest-${arch}-${target}`;
	writeFileSync(path, "old");
	linkSync(path, previous);
	writeFileSync(join(dir, name), "new");
	execFileSync("tar", ["-caf", asset, name], { cwd: dir });
	const archive = readFileSync(join(dir, asset));
	const digest = createHash("sha256").update(archive).digest("hex");
	const requests: string[] = [];
	let corrupt = true;
	const server = createServer((req, res) => {
		requests.push(req.url!);
		switch (req.url) {
			case "/releases/latest":
				res.writeHead(302, { location: "/releases/tag/v1.2.3" }).end();
				break;
			case "/releases/download/v1.2.3/SHA256SUMS":
				res.end(`${digest}  ${asset}\n`);
				break;
			case `/releases/download/v1.2.3/${asset}`:
				res.end(corrupt ? "bad" : archive);
				break;
			default:
				res.writeHead(404).end();
		}
	});
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("missing port");
		const install = {
			path,
			compiled: true,
			current: "1.0.0",
			releases: `http://127.0.0.1:${address.port}/releases`,
		};
		const before = readdirSync(dir).sort();
		expect(await upgrade({ check: true }, install)).toBe("Quest v1.0.0 → v1.2.3 available");
		expect(await upgrade({ version: "v1.2.3" }, { ...install, current: "1.2.3" })).toContain("already up to date");
		expect(requests).toEqual(["/releases/latest", "/releases/download/v1.2.3/SHA256SUMS"]);
		expect(await upgrade({ check: true, version: "v1.2.3" }, { ...install, current: "1.10.0" })).toBe(
			"Quest v1.10.0 → v1.2.3 (downgrade)",
		);
		await expect(upgrade({ check: true, version: "v999.0.0" }, install)).rejects.toThrow("HTTP 404");
		expect(readdirSync(dir).sort()).toEqual(before);
		await expect(upgrade({ version: "v1.2.3" }, install)).rejects.toThrow("SHA-256");
		expect(readFileSync(path, "utf8")).toBe("old");
		expect(readdirSync(dir).sort()).toEqual(before);
		corrupt = false;
		await upgrade({}, install);
		expect(readFileSync(path, "utf8")).toBe("new");
		expect(readFileSync(previous, "utf8")).toBe("old");
		expect(readdirSync(dir).sort()).toEqual(before);
	} finally {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
