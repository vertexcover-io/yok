PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_audit_metrics` (
	`audit_run_id` text NOT NULL,
	`repo` text NOT NULL,
	`metric` text NOT NULL,
	`scope` text NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`value` real,
	`how` text NOT NULL,
	`details` text,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`audit_run_id`, `repo`, `metric`, `scope`),
	FOREIGN KEY (`audit_run_id`) REFERENCES `audit_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "audit_metrics_how_json" CHECK(json_valid("how")),
	CONSTRAINT "audit_metrics_details_json" CHECK(json_valid("details"))
);
--> statement-breakpoint
INSERT INTO `__new_audit_metrics`("audit_run_id", "repo", "metric", "scope", "status", "reason", "value", "how", "updated_at") SELECT "audit_run_id", "repo", "metric", "scope", "status", "reason", "value", "how", "updated_at" FROM `audit_metrics`;--> statement-breakpoint
DROP TABLE `audit_metrics`;--> statement-breakpoint
ALTER TABLE `__new_audit_metrics` RENAME TO `audit_metrics`;--> statement-breakpoint
PRAGMA foreign_keys=ON;