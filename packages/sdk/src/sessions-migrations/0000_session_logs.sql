CREATE TABLE `session_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`log_id` text NOT NULL,
	`line_uuid` text NOT NULL,
	`sub_index` integer NOT NULL,
	`track_id` text NOT NULL,
	`line_number` integer NOT NULL,
	`timestamp` text,
	`msg_type` text NOT NULL,
	`sub_type` text,
	`role` text,
	`parent_uuid` text,
	`agent_id` text,
	`model` text,
	`content` text,
	`details` text,
	`source_schema_version` integer NOT NULL,
	FOREIGN KEY (`log_id`) REFERENCES `session_logs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "session_entries_type" CHECK("session_entries"."msg_type" in ('message', 'toolCall', 'toolResult', 'progress', 'hookCall', 'queueOperation', 'turnEvent', 'compaction', 'localCommand', 'fileEvent', 'usage', 'systemEvent', 'custom')),
	CONSTRAINT "session_entries_role" CHECK("session_entries"."role" is null or "session_entries"."role" in ('user', 'assistant', 'system', 'developer', 'unknown')),
	CONSTRAINT "session_entries_content_json" CHECK(json_valid("session_entries"."content")),
	CONSTRAINT "session_entries_details_json" CHECK(json_valid("session_entries"."details"))
);
--> statement-breakpoint
CREATE INDEX `session_entries_line` ON `session_entries` (`log_id`,`track_id`,`line_number`);--> statement-breakpoint
CREATE INDEX `session_entries_agent` ON `session_entries` (`log_id`,`agent_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_entries_log_id_line_uuid_sub_index_unique` ON `session_entries` (`log_id`,`line_uuid`,`sub_index`);--> statement-breakpoint
CREATE TABLE `session_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`agent` text NOT NULL,
	`source` text,
	`status` text DEFAULT 'live' NOT NULL,
	`cursor` text,
	`model` text,
	`cwd` text,
	`git_branch` text,
	`start_commit` text,
	`started_at` text,
	`last_message_at` text,
	`title` text,
	`cost` text,
	`created_at` text NOT NULL,
	CONSTRAINT "session_logs_agent" CHECK("session_logs"."agent" in ('claude', 'codex')),
	CONSTRAINT "session_logs_status" CHECK("session_logs"."status" in ('live', 'ended')),
	CONSTRAINT "session_logs_cost_json" CHECK(json_valid("session_logs"."cost"))
);
--> statement-breakpoint
CREATE INDEX `session_logs_run` ON `session_logs` (`run_id`);--> statement-breakpoint
CREATE TABLE `session_raw` (
	`log_id` text NOT NULL,
	`track_id` text NOT NULL,
	`line_number` integer NOT NULL,
	`byte_offset` integer,
	`size` integer NOT NULL,
	`data` blob NOT NULL,
	PRIMARY KEY(`log_id`, `track_id`, `line_number`),
	FOREIGN KEY (`log_id`) REFERENCES `session_logs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `subagents` (
	`log_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`agent_type` text,
	`description` text,
	`spawn_tool_use_id` text,
	`parent_agent_id` text,
	`spawn_depth` integer,
	`source_path` text,
	PRIMARY KEY(`log_id`, `agent_id`),
	FOREIGN KEY (`log_id`) REFERENCES `session_logs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `subagents_parent` ON `subagents` (`parent_agent_id`);--> statement-breakpoint
CREATE TABLE `token_usage` (
	`entry_id` text PRIMARY KEY NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`thinking_tokens` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`entry_id`) REFERENCES `session_entries`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "token_usage_nonnegative" CHECK("token_usage"."input_tokens" >= 0 and "token_usage"."output_tokens" >= 0 and "token_usage"."cache_read_tokens" >= 0 and "token_usage"."cache_write_tokens" >= 0 and "token_usage"."thinking_tokens" >= 0)
);
--> statement-breakpoint
CREATE TABLE `tool_calls` (
	`tool_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`tool_name` text NOT NULL,
	`tool_input` text,
	`metadata` text,
	PRIMARY KEY(`tool_id`, `entry_id`),
	FOREIGN KEY (`entry_id`) REFERENCES `session_entries`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "tool_calls_input_json" CHECK(json_valid("tool_calls"."tool_input")),
	CONSTRAINT "tool_calls_metadata_json" CHECK(json_valid("tool_calls"."metadata"))
);
--> statement-breakpoint
CREATE INDEX `tool_calls_entry` ON `tool_calls` (`entry_id`);--> statement-breakpoint
CREATE INDEX `tool_calls_tool` ON `tool_calls` (`tool_id`);--> statement-breakpoint
CREATE TABLE `tool_results` (
	`tool_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`result` text,
	`status` text NOT NULL,
	PRIMARY KEY(`tool_id`, `entry_id`),
	FOREIGN KEY (`entry_id`) REFERENCES `session_entries`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "tool_results_status" CHECK("tool_results"."status" in ('success', 'failure', 'cancelled', 'unknown')),
	CONSTRAINT "tool_results_result_json" CHECK(json_valid("tool_results"."result"))
);
--> statement-breakpoint
CREATE INDEX `tool_results_entry` ON `tool_results` (`entry_id`);--> statement-breakpoint
CREATE INDEX `tool_results_tool` ON `tool_results` (`tool_id`);