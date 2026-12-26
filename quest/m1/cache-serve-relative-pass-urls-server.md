# [XS] Emit relative pass download URLs from quest cache serve

## Goal

Switch `quest cache serve` (`packages/cli/src/ci/cache-serve.ts:251`) to return root-relative `/tasks/pass/${visibility}/${id}` hit URLs instead of `${url.origin}/tasks/pass/...` and update `docs/caching.md`, so a single `quest cache serve` instance works cleanly behind HTTPS reverse proxies (such as `tailscale serve --https`) and direct loopback/tailnet HTTP clients simultaneously with zero server URL configuration.

Non-goals: relaxing the protocol schema or client resolver (shipped first in [cache-serve-relative-pass-urls-client.md](/quest/m1/cache-serve-relative-pass-urls-client.md)), adding a `--public-url` flag, refusing anonymous public reads under `--read-token-file` (owned by [cache-serve-require-token-on-read-file.md](/quest/m1/cache-serve-require-token-on-read-file.md)), or changing the hosted Cloudflare Worker (`packages/cache`).

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ two-step rollout to relative pass URLs — switch `quest cache serve` to emit relative `/tasks/pass/<visibility>/<id>` URLs only after Step 1's client relaxation is released and rolled out across fleet hosts so older CLIs do not break (works with zero server config and supports mixed `http://127.0.0.1` + `https://...` origins on one `cache serve` instance; rejected: `--public-url` only, which breaks mixed local/remote origins, or shipping both).

Implementation:

- **Emit relative pass URLs (`packages/cli/src/ci/cache-serve.ts:43-49,216,251`)**:
  - Change lookup hit construction at `packages/cli/src/ci/cache-serve.ts:251` from `url: `${url.origin}/tasks/pass/${visibility}/${id}`` to `url: `/tasks/pass/${visibility}/${id}``.
  - Keep `CacheOptions` (`packages/cli/src/ci/cache-serve.ts:43-49`) and `GET /tasks/pass/(public|private)/<id>` handling (`:216-226`) unchanged with no new CLI flags.
- **Documentation (`docs/caching.md`)**:
  - Document in the `quest cache serve` section of `docs/caching.md` that hit responses return relative `/tasks/pass/...` URLs resolved against each client's `QUEST_TASK_CACHE_URL`, enabling standard HTTPS reverse proxies (such as `tailscale serve --https`) and mixed local loopback + remote HTTPS clients against one listener without `Host`-header or scheme shims.
- **Tests (`packages/cli/test/cache-serve.test.ts`, `packages/cli/test/test-remote.test.ts`)**:
  - Update `packages/cli/test/cache-serve.test.ts` to assert lookup hits return exact relative `/tasks/pass/(private|public)/[a-f0-9]{64}` paths (resolving against `base` when fetching directly in the test) and verify `quest test` against a live `cache serve` works both directly over loopback and behind a scheme/host/prefix-rewriting HTTP proxy.
  - Ensure `packages/cli/test/test-remote.test.ts` covers relative hit URLs from host cache servers cleanly.
  - Run `just check` and `just test`.

## Waiting

- kixel-ai/quest: [Accept and resolve relative pass download URLs in task cache client](/quest/m1/cache-serve-relative-pass-urls-client.md) is merged, cut in a `quest` release, and rolled out across fleet hosts so older CLIs that reject relative URLs do not break (verify the release tag containing Step 1 and `quest --version` on fleet hosts)

## Closes

- [#2737](https://github.com/kixel-ai/quest/issues/2737)

## Related

- [Accept and resolve relative pass download URLs in task cache client](/quest/m1/cache-serve-relative-pass-urls-client.md) - Step 1 protocol and client rollout prerequisite
- [Refuse anonymous public reads in quest cache serve when --read-token-file is set](/quest/m1/cache-serve-require-token-on-read-file.md) - companion `cache serve` HTTPS-proxy hardening (#2680)
