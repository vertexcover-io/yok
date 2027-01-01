ALTER TABLE `artifacts` ADD `status` text;--> statement-breakpoint
UPDATE `artifacts` SET `status` = 'final' WHERE `type` IS NOT NULL;
