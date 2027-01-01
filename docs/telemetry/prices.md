# Prices

Quest keeps its own [models.dev](https://models.dev) catalog in
`packages/server/assets/prices/`, which the server serves at
[`GET /ingest/prices`](ingest.md). Each `quest records flush` that prices sessions
fetches it with the ingest token, caches it in `$XDG_CACHE_HOME/quest/prices/` (else
`~/.cache`), and passes that file to `token-max` as `--prices-file`. A cached
catalog is revalidated by `ETag`, so it is downloaded again only once it changes.
When the server does not answer, or answers a 5xx or 429, the flush logs a warning
and prices with the cached catalog. Without one, or when the server refuses the
request, the records stay queued and the flush fails. A new model needs only a
server deploy:

- `just prices` refreshes `models.json`. A model the fetch drops keeps its last known rates in `retired.json`, marked deprecated. A fetch that drops a provider
  or over a tenth of the models, or zeroes a rate, fails unless `accepted.json`
  names the change, as `{"provider": "ai21", "change": "removed"}` or
  `{"provider": "baseten", "model": "some-model", "change": "zeroed"}`. An entry
  that matches no change fails too, so empty the list before the next refresh.
- `dated.json` holds rates that end on a known date, which replace a model's
  `models.json` rates until then. The date is compared with when the server
  answers, not with each model request, so a session priced
  after the date gets the new rates even for earlier requests
  ([kixel-ai/token-max#520](https://github.com/kixel-ai/token-max/issues/520)).
- The served catalog adds a known provider alias for Antigravity's
  `gemini-4-hydrogen-tiered` label, sharing the Google catalog row for
  `gemini-4-hydrogen`. ACP advertises the tiered label while `agy models` names
  the untiered model, so without the alias the same billable run prices to 0 as
  `missing_catalog_rate`. An explicit catalog row is left as written, and
  unknown tiered labels remain unpriced.
- As of 2027-01-01, [models.dev](https://models.dev/api.json) lists neither
  Grok 5 ID. [The server](../../packages/server/src/prices.ts) fills in
  `xai/grok-5` at [xAI list prices](https://docs.grok.com/developers/pricing)
  and aliases `xai/grok-5-beta` to it. The beta discount has no published end
  time. Each upstream row takes precedence when present. Once a refresh adds
  both IDs, verify that long-context pricing starts at 256,000 prompt tokens
  inclusive, then remove the local rate and alias.
