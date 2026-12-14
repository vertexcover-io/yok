-- Written by hand in place of drizzle-kit's table rebuild: its DROP TABLE `artifacts` runs inside
-- the migration's transaction with foreign keys on, and would delete every comment on a row.
ALTER TABLE `artifacts` ADD `metadata` text CONSTRAINT "artifacts_metadata_json" CHECK(json_valid(`metadata`));
