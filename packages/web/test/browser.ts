import { env, SELF } from "cloudflare:test";
import { expect } from "vitest";
import { forget } from "../src/installation";
import * as repos from "../src/repos";
import type { FakeGitHub } from "./fake-github";

export const ORIGIN = "https://kixel.quest";

/** One browser: a cookie jar, and no automatic redirects. */
export class Browser {
	#cookies = new Map<string, string>();

	async fetch(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		if (this.#cookies.size) headers.set("Cookie", [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; "));
		const res = await SELF.fetch(new URL(path, ORIGIN), { ...init, headers, redirect: "manual" });
		for (const cookie of res.headers.getSetCookie()) {
			const [pair, ...attrs] = cookie.split(";");
			const [name, value] = (pair ?? "").split("=");
			if (!name) continue;
			if (value && !attrs.some((a) => a.trim().toLowerCase() === "max-age=0")) this.#cookies.set(name, value);
			else this.#cookies.delete(name);
		}
		return res;
	}

	post(path: string, form: Record<string, string> = {}): Promise<Response> {
		return this.fetch(path, { method: "POST", body: new URLSearchParams(form), headers: { Origin: ORIGIN } });
	}

	/** The page at `path`, which must load: a redirect or an error's body would pass a check that something is absent. */
	async page(path = "/"): Promise<string> {
		const res = await this.fetch(path);
		expect(res.status, path).toBe(200);
		return res.text();
	}

	/** Runs the sign-in redirect through GitHub's consent page as the given account. */
	async signIn(github: FakeGitHub, login: string): Promise<Response> {
		const start = await this.fetch("/sign-in?go=1");
		expect(start.status).toBe(302);
		return this.fetch(github.authorize(start.headers.get("Location") ?? "", login));
	}
}

/** The installation `createApp` makes on the organization, which no test's own installations share. */
const BOOTSTRAP = 900_001;

/** An owner of the organization creates the App from the manifest form; returns their browser, signed in. */
export async function createApp(github: FakeGitHub, login = "alice", owner = "kixel-ai"): Promise<Browser> {
	// A real key, since the organization's installation is asked for a token to read its members.
	await github.useAppKey();
	const browser = new Browser();
	const html = await browser.page();
	const state = html.match(/settings\/apps\/new\?state=([\w-]+)/)?.[1];
	expect(state).toBeDefined();
	github.conversions.set("conversion", { owner, type: "Organization" });
	const res = await browser.fetch(`/setup/callback?code=conversion&state=${state}`);
	if (res.status !== 302) return browser;
	expect(res.headers.get("Location")).toBe("/sign-in");
	// The organization's installation, where its members' membership is read: the App is installed right after it is made.
	github.installations.set(BOOTSTRAP, { account: owner, repositories: new Set(), suspended: false });
	github.memberships.set(`${owner}/${login}`, "admin");
	// As its `installation` webhook does, so a token an earlier test's GitHub minted is not used.
	await forget(env, BOOTSTRAP);
	await repos.installation(env, BOOTSTRAP).refresh(BOOTSTRAP, Date.now());
	const signed = await browser.signIn(github, login);
	if (signed.status !== 302) throw new Error(`sign-in ${signed.status}: ${await signed.text()}`);
	expect(signed.headers.get("Location")).toBe("/");
	return browser;
}

/** A page's own content, without the header every page shares. */
export function main(html: string): string {
	return html.slice(html.indexOf("<main"), html.indexOf("</main>"));
}
