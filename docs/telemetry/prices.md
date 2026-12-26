# Prices

Quest carries its own [models.dev](https://models.dev) catalog in
`packages/cli/assets/prices/` and passes it to every `token-max` run as
`--prices-file`, from `$XDG_CACHE_HOME/quest/prices/` (else `~/.cache`). A new model needs only a Quest
change:

- `just prices` refreshes `models.json`. A model the fetch drops keeps its last
  known rates in `retired.json`, marked deprecated. A fetch that drops a provider
  or over a tenth of the models, or zeroes a rate, fails unless `accepted.json`
  names the change, as `{"provider": "ai21", "change": "removed"}` or
  `{"provider": "baseten", "model": "some-model", "change": "zeroed"}`. An entry
  that matches no change fails too, so empty the list before the next refresh.
- `dated.json` holds rates that end on a known date, which replace a model's
  `models.json` rates until then. The date is compared with when Quest prices a
  session, not with each request, so a session priced after the date gets the new
  rates even for earlier requests
  ([kixel-ai/token-max#520](https://github.com/kixel-ai/token-max/issues/520)).
- The written catalog adds a known provider alias for Antigravity's
  `gemini-4-hydrogen-tiered` label, sharing the Google catalog row for
  `gemini-4-hydrogen`. ACP advertises the tiered label while `agy models` names
  the untiered model, so without the alias the same billable run prices to 0 as
  `missing_catalog_rate`. An explicit catalog row is left as written, and
  unknown tiered labels remain unpriced.
