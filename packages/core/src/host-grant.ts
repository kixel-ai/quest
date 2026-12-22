import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { parser } from "@kixel-ai/quest-protocol/parse";

const p = parser("host grant");

/** Read an owner-only relay credential. */
export function hostCredential(path: string) {
	const fd = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));

	try {
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			stat.size > 65536 ||
			(process.platform !== "win32" &&
				(stat.uid !== process.getuid?.() || ![0o400, 0o600].includes(stat.mode & 0o7777)))
		)
			throw new Error("expected an owner-only 0400 or 0600 grant file");
		return readFileSync(fd, "utf8").trim();
	} finally {
		closeSync(fd);
	}
}

/** The paths a claim names. Signers spell the prefix `foo` as `foo/**`, which grants the same subtree. */
export function claimPaths(claim: unknown): string[] {
	if (!Array.isArray(claim)) return [];
	return claim.map((path) => p.text(path, "path").replace(/\/\*\*$/, ""));
}

/** Read a private relay credential. The relay verifies its signature, each caller checks its own scopes. */
export function hostGrant(path: string, project: string) {
	const token = hostCredential(path);
	try {
		if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error();
		const claims: unknown = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
		if (!p.isObject(claims) || claims.root !== project || "put" in claims) throw new Error();
		const expires = p.ordinal(claims.exp, "exp") * 1000;
		if (!Number.isSafeInteger(expires) || ("nbf" in claims && p.whole(claims.nbf, "nbf") * 1000 > Date.now()))
			throw new Error();
		return { token, expires, claims };
	} catch {
		throw new Error("expected a project JWT with exp");
	}
}
