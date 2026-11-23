-- Takes John's flight from Osh to Perth, and his days in Perth before Stage 2,
-- off the map.
--
-- He finished Stage 1A in Osh, Kyrgyzstan on 19 November 2026 and flew to
-- Perth via Dubai with the tracker still running. The live map drew the flight
-- as a ride (Tashkent, Kabul, the Gulf of Oman) and the Perth airport run and
-- errands as riding before Stage 2 had begun, and the totals counted all of it.
--
-- The fixes are MOVED to locations_hidden rather than deleted, so they can be
-- put back if this ever turns out to be wrong.
--
-- The cut is found from the fixes, not guessed from a clock. "arrived" is his
-- first fix within 8 km of Osh on or after 19 November, Bishkek time. "departed"
-- is the first fix after that more than 50 km from Osh, which is the plane. The
-- cut falls at whichever comes first, departure or the end of 19 November in
-- Osh, so the finish ride itself always stays and a night in town does not
-- leave a stray "day" behind. If either moment cannot be found, nothing moves.
--
-- Everything from the cut to the moment this runs goes. Fixes that arrive
-- after it are not touched.
--
-- Only real fixes from the phone (source = 'device') move. Backfilled history
-- and the test device are left alone. Clearing trail_cache makes the next poll
-- rebuild every day total and the drawn line from what is left, and that
-- rebuild drops any day that no longer has fixes.
do $$
declare
  osh_lat constant double precision := 40.5283;
  osh_lon constant double precision := 72.7985;
  arrived  timestamptz;
  departed timestamptz;
  cut      timestamptz;
  moved    integer;
begin
  if to_regclass('public.locations') is null then
    return;
  end if;

  create table if not exists locations_hidden (like locations including defaults);
  alter table locations_hidden add column if not exists hidden_at timestamptz not null default now();
  alter table locations_hidden add column if not exists hidden_reason text;

  select min(tst) into arrived
  from locations
  where source = 'device'
    and device not like 'owntracks/alex/%'
    and tst >= timestamptz '2026-11-19 00:00:00+06'
    and 6371 * sqrt(power(radians(lat - osh_lat), 2)
                  + power(cos(radians(osh_lat)) * radians(lon - osh_lon), 2)) < 8;

  if arrived is null then
    raise notice '0023: no fix near Osh on or after 19 Nov, nothing moved';
    return;
  end if;

  select min(tst) into departed
  from locations
  where source = 'device'
    and device not like 'owntracks/alex/%'
    and tst > arrived
    and 6371 * sqrt(power(radians(lat - osh_lat), 2)
                  + power(cos(radians(osh_lat)) * radians(lon - osh_lon), 2)) > 50;

  if departed is null then
    raise notice '0023: no fix more than 50 km from Osh after arriving, nothing moved';
    return;
  end if;

  cut := least(departed, timestamptz '2026-11-20 00:00:00+06');

  insert into locations_hidden
  select l.*, now(), 'tracker left on: Osh to Perth flight and Perth before Stage 2'
  from locations l
  where l.source = 'device'
    and l.device not like 'owntracks/alex/%'
    and l.tst >= cut;
  get diagnostics moved = row_count;

  delete from locations
  where source = 'device'
    and device not like 'owntracks/alex/%'
    and tst >= cut;

  if to_regclass('public.trail_cache') is not null then
    delete from trail_cache;
  end if;

  raise notice '0023: arrived %, departed %, cut %, moved % fixes', arrived, departed, cut, moved;
end $$;
