WITH landed AS (
 SELECT repository_id AS id, number, min(landed_at) AS landed_at
 FROM v_landed WHERE repository_id != 0 GROUP BY id, number
), mature AS (
 SELECT l.id AS id, l.number AS number,
  countIf(b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY) > 0 AS escaped
 FROM landed l LEFT JOIN v_breakages b ON b.repository_id=l.id AND b.culprit=l.number
 WHERE l.landed_at <= now64(3) - INTERVAL 7 DAY
 GROUP BY l.id,l.number
)
SELECT toMonday(if(s.session = '', r.named_at, s.start)) AS week, r.seat AS seat, r.model AS model, r.effort AS effort,
 r.score AS score, count() AS rounds,
 uniqExactIf((r.id,r.number),m.id!=0) AS mature_prs,
 uniqExactIf((r.id,r.number),m.escaped) AS escaped_prs_7d
FROM v_review_rounds r LEFT JOIN (SELECT harness, session, start FROM v_sessions) s
 ON s.harness=r.harness AND s.session=r.session
LEFT JOIN mature m ON r.id=m.id AND r.number=m.number
WHERE r.seat!='shadow' AND r.score IS NOT NULL
GROUP BY week,seat,model,effort,score
ORDER BY week,seat,model,effort,score
