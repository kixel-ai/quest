DROP VIEW IF EXISTS v_dispute_win_rates;
DROP VIEW IF EXISTS v_dispute_rulings;
DROP VIEW IF EXISTS v_host_observations;
ALTER TABLE host_observations MODIFY COMMENT 'Retired host observations from host_snapshots';
ALTER TABLE finding_acceptances MODIFY COMMENT 'Retired finding deferrals from status-attested review uploads';
