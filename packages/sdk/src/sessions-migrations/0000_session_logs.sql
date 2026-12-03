CREATE TABLE `agent_responses` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`native_id` text,
	`model` text,
	`started_at` text,
	`ended_at` text,
	`input_tokens` integer,
	`output_tokens` integer,
	`cache_read_tokens` integer,
	`cache_write_tokens` integer,
	`thinking_tokens` integer,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agent_responses_nonnegative" CHECK(coalesce("agent_responses"."input_tokens", 0) >= 0 and coalesce("agent_responses"."output_tokens", 0) >= 0 and coalesce("agent_responses"."cache_read_tokens", 0) >= 0 and coalesce("agent_responses"."cache_write_tokens", 0) >= 0 and coalesce("agent_responses"."thinking_tokens", 0) >= 0)
);
--> statement-breakpoint
CREATE INDEX `agent_responses_session` ON `agent_responses` (`session_id`,`agent_id`);--> statement-breakpoint
CREATE INDEX `agent_responses_native` ON `agent_responses` (`session_id`,`native_id`);--> statement-breakpoint
CREATE TABLE `session_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`line_uuid` text NOT NULL,
	`sub_index` integer NOT NULL,
	`agent_id` text NOT NULL,
	`line_number` integer NOT NULL,
	`timestamp` text,
	`msg_type` text NOT NULL,
	`sub_type` text,
	`role` text NOT NULL,
	`response_id` text,
	`parent_uuid` text,
	`model` text,
	`content` text,
	`details` text,
	`source_schema_version` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`response_id`) REFERENCES `agent_responses`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "session_entries_type" CHECK("session_entries"."msg_type" in ('message', 'toolCall', 'toolResult', 'progress', 'hookCall', 'queueOperation', 'turnEvent', 'compaction', 'localCommand', 'fileEvent', 'usage', 'systemEvent', 'custom')),
	CONSTRAINT "session_entries_role" CHECK("session_entries"."role" in ('user', 'agent', 'tool', 'harness')),
	CONSTRAINT "session_entries_content_json" CHECK(json_valid("session_entries"."content")),
	CONSTRAINT "session_entries_details_json" CHECK(json_valid("session_entries"."details"))
);
--> statement-breakpoint
CREATE INDEX `session_entries_order` ON `session_entries` (`session_id`,`agent_id`,`line_number`);--> statement-breakpoint
CREATE INDEX `session_entries_response` ON `session_entries` (`response_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `session_entries_session_id_line_uuid_sub_index_unique` ON `session_entries` (`session_id`,`line_uuid`,`sub_index`);--> statement-breakpoint
CREATE TABLE `session_raw` (
	`session_id` text NOT NULL,
	`line_uuid` text NOT NULL,
	`data` blob NOT NULL,
	PRIMARY KEY(`session_id`, `line_uuid`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`session_id` text PRIMARY KEY NOT NULL,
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
	`tokens_unavailable` text,
	`created_at` text NOT NULL,
	CONSTRAINT "sessions_agent" CHECK("sessions"."agent" in ('claude', 'codex')),
	CONSTRAINT "sessions_status" CHECK("sessions"."status" in ('live', 'ended')),
	CONSTRAINT "sessions_cost_json" CHECK(json_valid("sessions"."cost"))
);
--> statement-breakpoint
CREATE INDEX `sessions_run` ON `sessions` (`run_id`);--> statement-breakpoint
CREATE TABLE `subagents` (
	`session_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`agent_type` text,
	`description` text,
	`spawn_tool_use_id` text,
	`parent_agent_id` text,
	`spawn_depth` integer,
	`source_path` text,
	PRIMARY KEY(`session_id`, `agent_id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `subagents_parent` ON `subagents` (`parent_agent_id`);--> statement-breakpoint
CREATE TABLE `sync_from` (
	`id` integer PRIMARY KEY NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT "sync_from_one_row" CHECK("sync_from"."id" = 1)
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
CREATE INDEX `tool_results_tool` ON `tool_results` (`tool_id`);--> statement-breakpoint
INSERT INTO `sync_from` (`id`, `created_at`) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
