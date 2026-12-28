-- Written by hand in place of drizzle-kit's table rebuild, as in 0004: SQLite refuses the rebuild's
-- rename, and its DROP TABLE `runs` would delete every run's events, artifacts and comments.
ALTER TABLE `runs` ADD `system_prompt` text CONSTRAINT "runs_system_prompt_json" CHECK(json_valid(`system_prompt`));
