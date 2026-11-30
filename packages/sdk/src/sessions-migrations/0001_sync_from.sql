CREATE TABLE `sync_from` (
	`id` integer PRIMARY KEY NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT "sync_from_one_row" CHECK("sync_from"."id" = 1)
);
--> statement-breakpoint
INSERT INTO `sync_from` (`id`, `created_at`) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
