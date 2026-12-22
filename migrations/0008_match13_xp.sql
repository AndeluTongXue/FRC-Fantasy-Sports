-- Draft pricing now comes from Match13 xP instead of Statbotics EPA.
--
-- The cached rating column is renamed to match what it holds, and the old rows are dropped:
-- an EPA number read as xP would be a different scale and silently wrong. Admins re-price
-- from the Teams page (or POST /api/admin/price-teams) after migrating.

ALTER TABLE team_prices RENAME COLUMN epa TO xp;

DELETE FROM team_prices WHERE source = 'statbotics';
