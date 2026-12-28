-- Until 0.0.25 a run started by the yok command or by a pull request comment was saved as "api", and
-- before that with no source. Only the comment's workflow ends a prompt with these two lines.
UPDATE `runs` SET `source` = CASE
	WHEN json_extract(`inputs`, '$.prompt') LIKE '%' || char(10) || 'Pull request: https://%' || char(10) || 'Asked in https://%' THEN 'pr-comment'
	ELSE 'cli'
END
WHERE `source` IS NULL OR `source` = 'api';
