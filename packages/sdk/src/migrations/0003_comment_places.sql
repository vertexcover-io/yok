CREATE TABLE `__new_artifacts` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`node_run_id` text,
	`type` text,
	`name` text,
	`path` text,
	`url` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "artifacts_path_or_url" CHECK((`path` IS NULL) <> (`url` IS NULL))
);
--> statement-breakpoint
INSERT INTO `__new_artifacts` (`id`, `run_id`, `node_run_id`, `type`, `name`, `path`, `url`, `created_at`)
SELECT 'a' || lower(hex(randomblob(8))), `run_id`, `node_run_id`, `type`, `name`, `path`, `url`, `created_at`
FROM `artifacts`
ORDER BY `rowid`;
--> statement-breakpoint
DROP TABLE `artifacts`;
--> statement-breakpoint
ALTER TABLE `__new_artifacts` RENAME TO `artifacts`;
--> statement-breakpoint
CREATE UNIQUE INDEX `artifacts_step_unique` ON `artifacts` (`run_id`,`node_run_id`,`type`,`name`);
--> statement-breakpoint
INSERT INTO `artifacts` (`id`, `run_id`, `path`, `created_at`)
SELECT 'a' || lower(hex(randomblob(8))), `c`.`run_id`, `c`.`file`, min(`c`.`created_at`)
FROM `comments` AS `c`
WHERE NOT EXISTS (
	SELECT 1 FROM `artifacts` AS `a` WHERE `a`.`run_id` = `c`.`run_id` AND `a`.`path` = `c`.`file`
)
GROUP BY `c`.`run_id`, `c`.`file`;
--> statement-breakpoint
CREATE TABLE `__new_comments` (
	`run_id` text NOT NULL,
	`id` text NOT NULL,
	`artifact_id` text,
	`audience` text DEFAULT 'agent' NOT NULL,
	`user_id` text,
	`kind` text NOT NULL,
	`text` text NOT NULL,
	`status` text NOT NULL,
	`delivered_at` text,
	`anchor` text,
	`thread` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`run_id`, `id`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "comments_anchor_json" CHECK(json_valid(`anchor`)),
	CONSTRAINT "comments_thread_json" CHECK(json_valid(`thread`))
);
--> statement-breakpoint
INSERT INTO `__new_comments` (`run_id`, `id`, `artifact_id`, `audience`, `user_id`, `kind`, `text`, `status`, `delivered_at`, `anchor`, `thread`, `created_at`, `updated_at`)
SELECT `c`.`run_id`, `c`.`id`,
	(SELECT `a`.`id` FROM `artifacts` AS `a`
		WHERE `a`.`run_id` = `c`.`run_id` AND `a`.`path` = `c`.`file`
		ORDER BY `a`.`created_at` DESC, `a`.`rowid` DESC
		LIMIT 1),
	'agent', NULL, `c`.`kind`, `c`.`text`, `c`.`status`, `c`.`delivered_at`, `c`.`anchor`, `c`.`thread`, `c`.`created_at`, `c`.`updated_at`
FROM `comments` AS `c`;
--> statement-breakpoint
DROP TABLE `comments`;
--> statement-breakpoint
ALTER TABLE `__new_comments` RENAME TO `comments`;
