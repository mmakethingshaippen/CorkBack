-- One-row data fix: move the misplaced Richmond posting pin.
--
-- Context (CorkBack issue 2): one posting is pinned in the hills east of
-- Berkeley near Claremont Ave. Its stored lat/lng is wrong; it should sit at
-- 1 Isabel St, Richmond, CA 94804. Postings store the confirmed pin as lat/lng
-- (there is no separate address column), so this is a data fix, not a code
-- change. Run it in the Supabase SQL editor AFTER confirming the target row.
--
-- Geocode of "1 Isabel St, Richmond, CA" (OpenStreetMap / Nominatim):
--   lat 37.8990467, lng -122.3240168
-- Verify the coordinates independently before running; a wrong pin is public.

-- 1) IDENTIFY the row first. Do NOT update blind. Inspect candidates near the
--    Berkeley hills (roughly lat 37.86-37.89, lng -122.25 to -122.22) or by
--    title/place_label, and copy the exact id.
select id, title, place_label, lat, lng, created_at
from public.postings
where deleted_at is null
  and lat between 37.85 and 37.90
  and lng between -122.26 and -122.21
order by created_at desc;

-- 2) UPDATE exactly one row by its id. Replace <POSTING_ID> with the id from (1).
--    Keeping it id-scoped (not a bounding-box UPDATE) avoids moving any pin you
--    did not mean to. precision stays 'exact' (a confirmed street address).
-- update public.postings
--    set lat = 37.8990467,
--        lng = -122.3240168
--  where id = '<POSTING_ID>'
--    and deleted_at is null;

-- 3) VERIFY the one row now reads the Richmond coordinates.
-- select id, title, place_label, lat, lng
-- from public.postings
-- where id = '<POSTING_ID>';
