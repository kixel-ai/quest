# [S] Verify cold Nix cache publishes after the B2 retry repair

## Goal

A protected private build can publish and substitute an uncached closure through the shared Nix publisher.

## Plan

Diagnosed 2026-12-03 from Workers Logs (the legacy `kixel-quest` Worker then served `nix.kixel.quest`; `packages/cache` took over later that day). Each of the five failed runs was `/push/narinfo`'s NAR check, where B2 answered `403` to `HEAD nar/…`. Signing and the existing-narinfo reads did not fail: 253 such errors hit `moq-dev/moq.pro` between 05:03 and 06:56 UTC on December 2, plus one `500` to a narinfo `PUT` that a resend absorbed. Each failing NAR appears exactly once and a later request for the same batch passes, so the `403` is transient. The client resends a `500` twice (after 1 s and 5 s); a batch fails the run only when three attempts in a row hit one. It is not private-specific: `kixel-ai/rust2`'s cold `nix-public-ci` publishes logged 45 more between 22:00 December 2 and 03:00 December 3, and `kixel-ai/quest` logged some on December 1. Because the write keys hold `listFiles`, a missing NAR would answer `404`, so the `403` is not a missing object. A `HEAD` has no body, so B2's error code is lost, and this host holds no key that can read the Nix buckets to reproduce it.

The cache Worker now follows a refused NAR `HEAD` with a one-byte ranged `GET` and logs its status and B2's `Code: Message`, and names B2's code on every other failed push read or write. After a partial narinfo write, resending the batch stores the rest and leaves the stored ones unchanged (`packages/cache/test/cache.test.ts`). `quest cache push` keeps dependency order: it starts a new batch before any path that references one already in the batch, and stops at a failed batch (`narinfos` in `packages/cli/src/cache-push.ts`, covered by `test/cache-push.test.ts`).

Checked 2026-12-05 (agent): cold publishes through `kixel-quest-cache` still fail transiently. Of `kixel-ai/rust2`'s `Publish Nix cache` runs since the cutover, six failed (for example [47469648163](https://github.com/kixel-ai/rust2/actions/runs/47469648163) and [47440319020](https://github.com/kixel-ai/rust2/actions/runs/47440319020)), each on `500 to POST /push/missing`, and the rest succeeded. Between December 4 00:00 and December 5 08:00 UTC, Workers Logs holds at least 100 `Nix cache push failed` entries (the query's cap) from `kixel-ai/rust2`, `moq-dev/moq.pro`, and `kixel-ai/quest`. They come from every B2 call a push makes: `/push/missing`'s narinfo and NAR `GET`s (most), `/push/narinfo`'s NAR `HEAD` (the `403` path that also runs the ranged `GET`), and `/push/refresh`'s copy. They cluster in bursts, such as 24 between 15:17 and 15:25 on December 4. Reads from the same buckets in the same bursts logged `503`s (23 `Nix cache read unavailable … answered 503`, for example at 22:44:19 December 4, 27 s before [47440319020](https://github.com/kixel-ai/rust2/actions/runs/47440319020) failed). B2's reason is still unknown: Workers Logs keeps a logged `Error`'s stack frames but drops its message, so no entry reads `to a ranged GET`, and the read path logged only the status. The Worker now writes each error's message into the logged line and names B2's code when a read answers `429` or `5xx` (`logError` in `packages/cache/src/response.ts`).

Checked 2026-12-07 (/quest-run): the logging fix was not deployed until now. `kixel-quest-cache` kept running code uploaded from [3692464e](https://github.com/kixel-ai/quest/commit/3692464e9dcf8541da898df107ad2bafc78455d3), predating [#1409](https://github.com/kixel-ai/quest/pull/1409), through secret-only versions `b428b5c1` and `1380f091`, so every `Nix cache push failed` entry stayed the label plus stack with no `: <message>`. It was released from [7f60a508](https://github.com/kixel-ai/quest/commit/7f60a508588786c0d0a757095479d8877f681f80) as version `aa55b11b-48a1-4390-8d6a-28c2825b54b3` at 21:54 UTC. Five `kixel-ai/rust2` `Publish Nix cache` runs failed between December 6 and the release, and none logged a B2 code:

- [47713941402](https://github.com/kixel-ai/rust2/actions/runs/47713941402), [47728945849](https://github.com/kixel-ai/rust2/actions/runs/47728945849), and [47854614356](https://github.com/kixel-ai/rust2/actions/runs/47854614356) failed only on the `ubuntu-24.04-arm` job, while the x86 job pushed `nix-public-ci` concurrently and passed. Two failed on `/push/refresh` self-copies, at about 2 min per attempt against about 65 s for x86's whole refresh. One failed on `/push/missing` `GET`s.
- [47914708012](https://github.com/kixel-ai/rust2/actions/runs/47914708012) failed on both jobs, on `/push/missing` `GET`s between 20:47 and 20:48 UTC, during a burst of `503` narinfo reads.
- [47916885670](https://github.com/kixel-ai/rust2/actions/runs/47916885670) failed only on the arm job, on a `/push/refresh` `GET` at 21:02.

The first codes came from [47927601909](https://github.com/kixel-ai/rust2/actions/runs/47927601909), which passed once the client resent the failed batches. Its two logged errors were `nix-public-ci answered 500 (InternalError: incident id …) to GET nar/…` on `/push/missing` and `nix-public-ci answered 524 to copying nar/… onto itself` on `/push/refresh`.

Checked 2026-12-08 (maintainer, /quest-run): Workers Logs from `kixel-quest-cache` version `aa55b11b` for `kixel-ai/rust2` runs [47989006066](https://github.com/kixel-ai/rust2/actions/runs/47989006066) and [47989967602](https://github.com/kixel-ai/rust2/actions/runs/47989967602) (04:44-05:02 UTC) show B2-side bursts of `503 ServiceUnavailable` and `500 InternalError (incident id …)` answering the Worker's narinfo and NAR `GET`s during `POST /push/missing`, also hitting `kixel-ai/quest` and `moq-dev/moq.pro`, with no `429` or `403`. One failed `GET` fails the whole request, and the client's two whole-batch resends land in the same burst.

Repaired in [#1701](https://github.com/kixel-ai/quest/pull/1701): every B2 call a `/push/*` request makes goes through `retrying` (`packages/cache/src/b2.ts`), which resends a `429`, `500`, or `503` up to 3 tries in all with jittered exponential backoff from about 250 ms, then returns B2's last answer, which fails the request naming B2's code as before. A `524` self-copy ([#1626](https://github.com/kixel-ai/quest/issues/1626)) and Nix substitution reads bypass this policy. `packages/cache/test/cache.test.ts` covers recovery within the tries, failure after the last, and both exclusions.

Remaining: verify an uncached private publish and its substitution against `kixel-quest-cache` version `f4b7ebc8` or later, and check Workers Logs and failed `Publish Nix cache` runs over the week after its 2026-12-10 release for `Nix cache push failed` entries during B2 bursts—explicitly recording the count of any post-2026-12-10 `/push/refresh` `524` errors in the PR (and in [cache-refresh-524.md](/quest/m1/cache-refresh-524.md)) before Workers Logs' ~7-day retention drops the start of the window. If bursts still outlast the retries (375 to 1125 ms of waits plus three round-trips) and fail runs, reopen the rejected lower `/push/missing` fan-out or longer backoff as a maintainer decision.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan diagnosis of the cold publisher independently of the hostname move. Five protected builds failed, and the publisher survives cutover. Identify the failing operation before choosing a repair. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)

Decided 2026-12-03 (maintainer, /quest-run): ✅ Land the B2 diagnostics first and keep this quest open; the repair follows once the deployed cache Worker logs B2's reason. (Rejected: grant a B2 read key first; repair blind by trusting a `206` ranged `GET`.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1327#issuecomment-7382195729)

Decided 2026-12-05 (maintainer, /quest-run): ✅ Land the logging fix without retries and keep this quest open; choose the repair from B2's error codes once they appear in Workers Logs. (Rejected: add Worker retries for B2 `429`/`5xx` now; delete the quest.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1409#issuecomment-7439894514)

Decided 2026-12-08 (maintainer, /quest-run): ✅ retry B2 `429`/`500`/`503` per call inside the Worker (about 3 tries, short exponential backoff with jitter, then fail loudly), superseding the 2026-12-05 deferral of Worker retries (rejected: retries plus lower `/push/missing` fan-out; lower fan-out only).

Decided 2026-12-10 (maintainer, /quest-run): agent took the wait; released `kixel-quest-cache` from `main` at [39c55b5a](https://github.com/kixel-ai/quest/commit/39c55b5a5221115f526dc44d750ea9c9b87ba92f), which carries [#1701](https://github.com/kixel-ai/quest/pull/1701), as version `f4b7ebc8-5047-472f-a67d-56fda9da4259` (tagged `39c55b5a5221`, 100% at 16:45 UTC) through `wrangler versions upload` and `wrangler versions deploy`, which skip the route sync that `cloudflare-admin-token` cannot do. Before the release, the package's tests passed on that commit, `wrangler.jsonc` was unchanged since `aa55b11b`, and `wrangler secret list` held its 38 required secrets. Afterwards, `curl -sI https://nix.kixel.quest/nix-cache-info` answers 200 with `X-Cache-Worker-Version: f4b7ebc8-…`, and the routes answered as after the previous release: a narinfo miss 404, `/private/nix-cache-info` and unauthenticated `/push/missing` 401, `/tasks/lookup` 400, and `/mbx/credentials` 401. Workers Logs stay enabled and persisted.

## Scheduled

- 2026-12-17 - one week after the 2026-12-10 `f4b7ebc8` cache Worker release

## Closes

- [#1261](https://github.com/kixel-ai/quest/issues/1261)

## Related

- [Nix cache migration](/quest/m2/nix-cache.md) - tracks the hostname transfer.
- [Give each organization its own private Nix cache bucket](/quest/m0/nix-private-per-org.md) - coordinates live per-account private publish and substitution verification
- [#1626](https://github.com/kixel-ai/quest/issues/1626) - the `524` self-copy timeout on `/push/refresh`, tracked separately.
