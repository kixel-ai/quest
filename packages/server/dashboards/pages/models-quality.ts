import { projectNames, today, trends } from "./shared";

export const modelsQuality = {
	pulse: trends(false),
	escapesByRepo: `WITH bugs AS (
      SELECT repository AS r,
        countIf(toDate(found_at) >= ${today}-7) AS e7,
        countIf(toDate(found_at) < ${today}-7) AS e_prior,
        countIf(toDate(found_at) >= ${today}-7 AND found='person') AS people,
        countIf(toDate(found_at) >= ${today}-7 AND found='check') AS checks,
        countIf(toDate(found_at) >= ${today}-7 AND found='reviewer') AS reviewers
      FROM ui_bugs
      WHERE days=30 AND toDate(found_at) >= ${today}-14 AND toDate(found_at) < ${today}
      GROUP BY r
    ), merges AS (
      SELECT repository AS r,
        sumIf(merged, day >= ${today}-7) AS m7,
        sumIf(merged, day < ${today}-7) AS m_prior
      FROM ui_merges
      WHERE days=30 AND day >= ${today}-14 AND day < ${today}
      GROUP BY r
    )
    SELECT coalesce(b.r, m.r) AS r,
      coalesce(b.e7, 0) AS e7, coalesce(m.m7, 0) AS m7,
      coalesce(b.e_prior, 0) AS e_prior, coalesce(m.m_prior, 0) AS m_prior,
      coalesce(b.people, 0) AS people, coalesce(b.checks, 0) AS checks, coalesce(b.reviewers, 0) AS reviewers
    FROM bugs b FULL OUTER JOIN merges m ON b.r = m.r
    WHERE coalesce(b.e7, 0) > 0 OR coalesce(b.e_prior, 0) > 0
    ORDER BY e7 DESC, m7 DESC`,
	escapesTrend: `SELECT x, sum(people) AS people, sum(checks) AS checks, sum(reviewers) AS reviewers, sum(other) AS other FROM (
      SELECT ${today}-toIntervalDay(number+1) AS x, toUInt64(0) AS people, toUInt64(0) AS checks, toUInt64(0) AS reviewers, toUInt64(0) AS other FROM numbers(30)
      UNION ALL
      SELECT toDate(found_at) AS x,
        toUInt64(found='person'), toUInt64(found='check'), toUInt64(found='reviewer'),
        toUInt64(found NOT IN ('person','check','reviewer'))
      FROM ui_bugs
      WHERE days=30 AND toDate(found_at) >= ${today}-30 AND toDate(found_at) < ${today}
    ) GROUP BY x ORDER BY x`,
	repositories: projectNames,
};
