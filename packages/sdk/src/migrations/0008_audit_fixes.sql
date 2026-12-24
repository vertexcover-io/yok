-- Written by hand, as 0006 and 0007 were: drizzle-kit's DROP TABLE `triggers` would delete every
-- fire through trigger_fires' cascade, so the fires are set aside first, in rowid order. No code
-- ever wrote audit_results or audit_result_events, so both are dropped, not copied.
DROP TABLE `audit_result_events`;--> statement-breakpoint
DROP TABLE `audit_results`;--> statement-breakpoint
CREATE TABLE `audit_fixes` (
	`id` text PRIMARY KEY NOT NULL,
	`audit_run_id` text NOT NULL,
	`metric_id` text NOT NULL,
	`repo` text NOT NULL,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`details` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`audit_run_id`) REFERENCES `audit_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "audit_fixes_details_json" CHECK(json_valid("audit_fixes"."details"))
);--> statement-breakpoint
CREATE INDEX `audit_fixes_by_audit_run` ON `audit_fixes` (`audit_run_id`);--> statement-breakpoint
CREATE TABLE `audit_fix_rows` (
	`fix_id` text NOT NULL,
	`row_id` text NOT NULL,
	PRIMARY KEY(`fix_id`, `row_id`),
	FOREIGN KEY (`fix_id`) REFERENCES `audit_fixes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`row_id`) REFERENCES `audit_metrics`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE INDEX `audit_fix_rows_by_row` ON `audit_fix_rows` (`row_id`);--> statement-breakpoint
CREATE TABLE `audit_result_events` (
	`id` text PRIMARY KEY NOT NULL,
	`fix_id` text NOT NULL,
	`type` text NOT NULL,
	`who` text NOT NULL,
	`ts` text NOT NULL,
	`started_run_id` text,
	`payload` text NOT NULL,
	FOREIGN KEY (`fix_id`) REFERENCES `audit_fixes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`started_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "audit_result_events_payload_json" CHECK(json_valid("audit_result_events"."payload"))
);--> statement-breakpoint
CREATE INDEX `audit_result_events_by_fix` ON `audit_result_events` (`fix_id`);--> statement-breakpoint
CREATE TABLE `__fires` AS SELECT * FROM `trigger_fires` ORDER BY rowid;--> statement-breakpoint
DROP TABLE `trigger_fires`;--> statement-breakpoint
CREATE TABLE `__new_triggers` (
	`id` text PRIMARY KEY NOT NULL,
	`project` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`workflow` text,
	`config` text,
	`cron` text,
	`timezone` text,
	`next_fire_at` text,
	`audit` text,
	`workflows` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "triggers_kind_fields" CHECK((`kind` = 'cron' AND `workflow` IS NOT NULL AND `cron` IS NOT NULL AND `timezone` IS NOT NULL AND `next_fire_at` IS NOT NULL) OR (`kind` = 'run-end' AND `audit` IS NOT NULL AND json_valid(`workflows`)) OR (`kind` IN ('audit-cron', 'audit-weekly') AND `audit` IS NOT NULL AND json_valid(`workflows`) AND `cron` IS NOT NULL AND `timezone` IS NOT NULL AND `next_fire_at` IS NOT NULL))
);--> statement-breakpoint
INSERT INTO `__new_triggers`(`id`, `project`, `kind`, `name`, `workflow`, `config`, `cron`, `timezone`, `next_fire_at`, `audit`, `workflows`, `created_at`, `updated_at`) SELECT `id`, `project`, `kind`, `name`, `workflow`, `config`, `cron`, `timezone`, `next_fire_at`, `audit`, `workflows`, `created_at`, `updated_at` FROM `triggers`;--> statement-breakpoint
DROP TABLE `triggers`;--> statement-breakpoint
ALTER TABLE `__new_triggers` RENAME TO `triggers`;--> statement-breakpoint
CREATE UNIQUE INDEX `triggers_project_name_unique` ON `triggers` (`project`,`name`);--> statement-breakpoint
CREATE TABLE `trigger_fires` (
	`trigger_id` text NOT NULL,
	`slot` text NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`run_id` text,
	`run_name` text,
	`for_run` text,
	`at` text NOT NULL,
	FOREIGN KEY (`trigger_id`) REFERENCES `triggers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null
);--> statement-breakpoint
CREATE INDEX `trigger_fires_by_trigger` ON `trigger_fires` (`trigger_id`,`at`);--> statement-breakpoint
CREATE UNIQUE INDEX `trigger_fires_once_per_run` ON `trigger_fires` (`trigger_id`,`for_run`);--> statement-breakpoint
INSERT INTO `trigger_fires`(`trigger_id`, `slot`, `status`, `reason`, `run_id`, `run_name`, `for_run`, `at`) SELECT `trigger_id`, `slot`, `status`, `reason`, `run_id`, `run_name`, `for_run`, `at` FROM `__fires` ORDER BY rowid;--> statement-breakpoint
DROP TABLE `__fires`;
