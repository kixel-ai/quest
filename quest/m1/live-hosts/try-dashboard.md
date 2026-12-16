# [XS] Try the redesigned kixel.quest dashboard and live host views

## Goal

Verify the deployed `kixel.quest` dashboard against live production data on desktop and mobile — both the [live host broadcast views](https://github.com/kixel-ai/quest/pull/2058) behind the deployed Access policy and the [four-tab dashboard redesign](https://github.com/kixel-ai/quest/pull/2134) once `kixel-ai/dotfiles` deploys `v0.39.18+` — and decide whether to share it more widely.

## Plan

Decided 2026-12-16 (maintainer, `/quest-import` of [#2135](https://github.com/kixel-ai/quest/issues/2135)): ✅ fold live validation of PR [#2134](https://github.com/kixel-ai/quest/pull/2134)'s four-tab dashboard redesign into this quest (rejected: creating a separate quest outside `live-hosts/`, or closing into `kixel-ai/dotfiles`).

Live verification checklist once `kixel-ai/dotfiles` deploys `v0.39.18+` (which ships `#2134`):

- Confirm the deployed revision includes `#2134` and serves matching UI/API assets (the eleven retired legacy aggregate routes intentionally return 404).
- Live host broadcast (`#2058`): with an authorized account and a permitted host, check Attention and System → Fleet, compare live readings against a second subscriber, and promote the setup guide without exposing host inventory or measurements.
- Four-tab redesign (`#2134`) on desktop and a narrow mobile viewport: follow a real decision from Attention → Projects, compare model costs on Models & Spend and verify the pricing-basis toggle survives navigation, open host details from Coverage, and check the System tabs (including System → Fleet) against live data. Distinguish stale or missing telemetry from broken views, flag any confusing labels, missing links, or clipped tables (using redacted examples only), and decide whether to share `kixel.quest` more widely.

## Waiting

- kixel-ai/dotfiles: deploy `kixel-ai/quest` `v0.39.18+` (including PR [#2134](https://github.com/kixel-ai/quest/pull/2134)) to `kixel.quest` and confirm the live server serves matching UI/API assets (retired legacy aggregate routes return 404).
- Maintainer (action): After `kixel-ai/dotfiles` deploys `v0.39.18+`, try `https://kixel.quest/` on desktop and mobile with an authorized account: verify live host readings on Attention and System → Fleet against a second subscriber, test Attention → Projects, Models & Spend pricing toggle across navigation, Coverage → host details, and System tabs against live data, then decide whether to share the dashboard and setup guide more widely without exposing host inventory or measurements.

## Closes

- [#2135](https://github.com/kixel-ai/quest/issues/2135)
