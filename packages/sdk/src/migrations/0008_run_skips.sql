-- Written by hand in place of drizzle-kit's table rebuild: its INSERT copies a `skips` column the
-- old table lacks, and its DROP TABLE `runs` would delete every row that references a run.
ALTER TABLE `runs` ADD `skips` text CONSTRAINT "runs_skips_json" CHECK(json_valid(`skips`));
