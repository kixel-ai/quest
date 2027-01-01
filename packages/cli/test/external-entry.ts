// The `quest` of the external-user test (external-compat.test.ts): the executable itself, on a host whose load never
// holds it. GitHub's API answers from the local fake, and any other request is recorded and refused, so none leaves the
// machine.

import { appendFileSync } from "node:fs";
import { thisHost } from "../src/ci/gate";

const { EXTERNAL_GITHUB, EXTERNAL_ESCAPES } = process.env;
if (!EXTERNAL_GITHUB || !EXTERNAL_ESCAPES)
	throw new Error("the external-user test sets its fake GitHub and escape log");

const real = globalThis.fetch;
globalThis.fetch = (async (input, init) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	if (url.origin !== "https://api.github.com") {
		appendFileSync(EXTERNAL_ESCAPES, `${request.method} ${url.origin}${url.pathname}\n`);
		throw new TypeError(`the external-user test refuses ${url.origin}`);
	}
	return real(`${EXTERNAL_GITHUB}${url.pathname}${url.search}`, {
		method: request.method,
		headers: request.headers,
		...(request.body === null ? {} : { body: await request.text() }),
	});
}) as typeof fetch;

thisHost.memory = () => ({ total: Infinity, available: Infinity });
thisHost.pressure = () => null;
thisHost.memoryPressure = () => null;

await import("../src/bin");
