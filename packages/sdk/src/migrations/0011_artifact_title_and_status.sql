ALTER TABLE `artifacts` ADD `title` text;--> statement-breakpoint
ALTER TABLE `artifacts` ADD `status` text;--> statement-breakpoint
UPDATE `artifacts` SET `status` = 'final' WHERE `type` IS NOT NULL;--> statement-breakpoint
UPDATE `artifacts` SET `title` = `name` WHERE `type` = 'files';--> statement-breakpoint
UPDATE `artifacts` SET `name` = NULL WHERE `path` IS NOT NULL;--> statement-breakpoint
-- A step that handed one file over under two names has two rows for it: the newest stays, with the comments of both.
UPDATE `comments` SET `artifact_id` = (
	SELECT kept.`id` FROM `artifacts` kept
	JOIN `artifacts` own ON own.`run_id` = kept.`run_id` AND own.`node_run_id` = kept.`node_run_id` AND own.`path` = kept.`path`
	WHERE own.`id` = `comments`.`artifact_id`
	ORDER BY kept.`rowid` DESC LIMIT 1
)
WHERE `artifact_id` IN (SELECT `id` FROM `artifacts` WHERE `node_run_id` IS NOT NULL AND `path` IS NOT NULL);--> statement-breakpoint
DELETE FROM `artifacts` WHERE `node_run_id` IS NOT NULL AND `path` IS NOT NULL AND `rowid` NOT IN (
	SELECT max(`rowid`) FROM `artifacts` GROUP BY `run_id`, `node_run_id`, `path`
);--> statement-breakpoint
CREATE UNIQUE INDEX `artifacts_path_unique` ON `artifacts` (`run_id`,`node_run_id`,`path`);
