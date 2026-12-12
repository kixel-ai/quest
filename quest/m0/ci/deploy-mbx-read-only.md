# [XS] Verify read-only mbx key requests on a protected writer

## Goal

Confirm on a real protected `main` run that [the setup-mbx change](https://github.com/kixel-ai/quest/pull/1858)'s `mbx-write: false` gets a read-only mbx key from the deployed cache Worker. The Worker shipped on 2026-12-12 as `kixel-quest-cache` version `b0ef4be9-56ca-4f06-808f-fafc7f821dec`, built from https://github.com/kixel-ai/quest/commit/bb18cf5491a6a2a583801f2843bef0868ad3a615. Before that version, the Worker ignored the request body, and the action refused the write key it returned.

## Waiting

- Maintainer (action): Once a protected `main` push or schedule job uses `auth: oidc` with `mbx-write: false`, check that its setup-mbx step reports read-only access and exports no write key, then delete this quest. An agent can't trigger such a run until a workflow adopts `mbx-write: false`.
