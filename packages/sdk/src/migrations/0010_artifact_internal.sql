ALTER TABLE `artifacts` ADD `internal` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `artifacts` SET `internal` = true
WHERE `path` IS NOT NULL AND (`type` IS NULL OR `type` NOT IN ('design', 'plan-page', 'implementation', 'review', 'proof-report'));--> statement-breakpoint
-- The groups the planning and qa skills declare since. SQLite takes a.node_run_id from the row max() picks.
INSERT INTO `artifacts` (`id`, `run_id`, `node_run_id`, `type`, `name`, `path`, `internal`, `created_at`)
SELECT 'a' || lower(hex(randomblob(8))), a.`run_id`, a.`node_run_id`, 'files', f.`name`, f.`path`, true, max(a.`created_at`)
FROM `artifacts` a
JOIN (
	SELECT 'plan' AS `made_with`, 'Phases' AS `name`, 'artifacts/phases/*' AS `path`
	UNION ALL SELECT 'proof-report', 'Screenshots', 'artifacts/verification/screenshots/*'
	UNION ALL SELECT 'proof-report', 'Videos', 'artifacts/verification/*.mp4'
) f ON f.`made_with` = a.`type`
GROUP BY a.`run_id`, f.`path`;
