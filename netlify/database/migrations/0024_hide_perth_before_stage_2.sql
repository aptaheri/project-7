-- Takes John's days in Perth before Stage 2 off the map.
--
-- 0023 moved every fix from 20 November up to the moment it ran (23 November).
-- The tracker kept running in Perth after that, and those errands still draw
-- as riding before Stage 2 began. This moves them too, now that he has started.
--
-- The fixes are MOVED to locations_hidden rather than deleted, so they can be
-- put back if this ever turns out to be wrong.
--
-- The cut is found from the fixes, not guessed from a clock. "departed" is his
-- first fix after 20 November more than 60 km from Swanbourne Beach, where
-- Stage 2 starts with a tire dip in the Indian Ocean - that is him riding out
-- of Perth. "started" is his last fix within 1.5 km of the beach before that,
-- the dip itself. Everything from 20 November up to (not including) "started"
-- moves. The dip and the whole ride after it stay. If either moment cannot be
-- found, nothing moves.
--
-- Only real fixes from the phone (source = 'device') move. Backfilled history
-- and the test device are left alone. Clearing trail_cache makes the next poll
-- rebuild every day total and the drawn line from what is left.
do $$
declare
  beach_lat constant double precision := -31.9709363;
  beach_lon constant double precision := 115.7543761;
  from_ts   constant timestamptz := timestamptz '2026-11-20 00:00:00+06';
  departed  timestamptz;
  started   timestamptz;
  moved     integer;
begin
  if to_regclass('public.locations') is null then
    return;
  end if;

  create table if not exists locations_hidden (like locations including defaults);
  alter table locations_hidden add column if not exists hidden_at timestamptz not null default now();
  alter table locations_hidden add column if not exists hidden_reason text;

  select min(tst) into departed
  from locations
  where source = 'device'
    and device not like 'owntracks/alex/%'
    and tst >= from_ts
    and 6371 * sqrt(power(radians(lat - beach_lat), 2)
                  + power(cos(radians(beach_lat)) * radians(lon - beach_lon), 2)) > 60;

  if departed is null then
    raise notice '0024: no fix more than 60 km from Swanbourne since 20 Nov, nothing moved';
    return;
  end if;

  select max(tst) into started
  from locations
  where source = 'device'
    and device not like 'owntracks/alex/%'
    and tst >= from_ts
    and tst < departed
    and 6371 * sqrt(power(radians(lat - beach_lat), 2)
                  + power(cos(radians(beach_lat)) * radians(lon - beach_lon), 2)) < 1.5;

  if started is null then
    raise notice '0024: no fix at Swanbourne Beach before he left Perth, nothing moved';
    return;
  end if;

  insert into locations_hidden
  select l.*, now(), 'tracker left on: Perth before the Stage 2 start at Swanbourne Beach'
  from locations l
  where l.source = 'device'
    and l.device not like 'owntracks/alex/%'
    and l.tst >= from_ts
    and l.tst < started;
  get diagnostics moved = row_count;

  delete from locations
  where source = 'device'
    and device not like 'owntracks/alex/%'
    and tst >= from_ts
    and tst < started;

  if to_regclass('public.trail_cache') is not null then
    delete from trail_cache;
  end if;

  raise notice '0024: started %, departed %, moved % fixes', started, departed, moved;
end $$;
