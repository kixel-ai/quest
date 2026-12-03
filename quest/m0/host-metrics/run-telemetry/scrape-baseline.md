# [XS] Preserve the cache counter baseline across a non-metrics response

## Goal

A configured cache metrics endpoint returning unrelated content leaves the last usable baseline intact.

## Plan

`cache-metrics.ts` currently saves empty parsed counters after a successful HTTP response. Distinguish an unusable scrape from a genuine reset of a known counter. Feed a valid baseline, a fallback HTML page returning 200 and a later valid sample through the scraper. Verify the reported delta spans the gap while a real counter reset still starts a fresh interval.
