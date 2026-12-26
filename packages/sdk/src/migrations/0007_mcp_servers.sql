-- Written by hand in place of drizzle-kit's table rebuild, as in 0004 and 0006: SQLite refuses the
-- rebuild's rename, and its DROP TABLE `runs` would delete every run's events, artifacts and comments.
ALTER TABLE `runs` ADD `mcp_servers` text CONSTRAINT "runs_mcp_servers_json" CHECK(json_valid(`mcp_servers`));
