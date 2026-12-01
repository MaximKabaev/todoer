-- Seasons now hard-reset: everyone starts each new season at exactly 15 (SCORE.resetScore).
-- Rewrite the frozen "carried" scores of seasons decided under the old soft reset to match.
UPDATE seasons SET carried = (SELECT COALESCE(jsonb_object_agg(key, 15), '{}'::jsonb) FROM jsonb_object_keys(carried) AS key);
