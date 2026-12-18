import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { expect, test } from "bun:test";
import { main } from "../packages/cli/src/main";
import { upgrade } from "../packages/cli/src/upgrade";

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
			case "/releases/download/v1.2.3/" + asset:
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
		expect(await upgrade({ check: true }, install)).toContain("v1.2.3");
		expect(await upgrade({ version: "v1.2.3" }, { ...install, current: "1.2.3" })).toContain("already up to date");
		expect(requests).toEqual(["/releases/latest", "/releases/download/v1.2.3/SHA256SUMS"]);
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
