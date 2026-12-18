DELETE FROM `audit_result_events`;--> statement-breakpoint
DELETE FROM `audit_results`;--> statement-breakpoint
DELETE FROM `audit_metrics`;--> statement-breakpoint
DELETE FROM `audit_runs`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_audit_metrics` (
	`id` text PRIMARY KEY NOT NULL,
	`audit_run_id` text NOT NULL,
	`repo` text NOT NULL,
	`metric` text NOT NULL,
	`workflow` text NOT NULL,
	`stage` text NOT NULL,
	`value` real,
	`status` text NOT NULL,
	`reason` text,
	`details` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`audit_run_id`) REFERENCES `audit_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "audit_metrics_details_json" CHECK(json_valid("details"))
);
--> statement-breakpoint
INSERT INTO `__new_audit_metrics`("id", "audit_run_id", "repo", "metric", "workflow", "stage", "value", "status", "reason", "details", "created_at") SELECT "id", "audit_run_id", "repo", "metric", "workflow", "stage", "value", "status", "reason", "details", "created_at" FROM `audit_metrics`;--> statement-breakpoint
DROP TABLE `audit_metrics`;--> statement-breakpoint
ALTER TABLE `__new_audit_metrics` RENAME TO `audit_metrics`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `audit_metrics_audit_run_id_repo_metric_workflow_stage_unique` ON `audit_metrics` (`audit_run_id`,`repo`,`metric`,`workflow`,`stage`);--> statement-breakpoint
CREATE TABLE `__new_audit_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`project` text NOT NULL,
	`audit` text NOT NULL,
	`for_run` text NOT NULL,
	`period_start` text NOT NULL,
	`period_end` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project`) REFERENCES `projects`(`name`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
INSERT INTO `__new_audit_runs`("id", "run_id", "project", "audit", "for_run", "period_start", "period_end", "status", "created_at", "updated_at") SELECT "id", "run_id", "project", "audit", "for_run", "period_start", "period_end", "status", "created_at", "updated_at" FROM `audit_runs`;--> statement-breakpoint
DROP TABLE `audit_runs`;--> statement-breakpoint
ALTER TABLE `__new_audit_runs` RENAME TO `audit_runs`;--> statement-breakpoint
CREATE UNIQUE INDEX `audit_runs_run_id_unique` ON `audit_runs` (`run_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `audit_runs_project_audit_period_start_period_end_for_run_unique` ON `audit_runs` (`project`,`audit`,`period_start`,`period_end`,`for_run`);