-- Reconstructs the morning of 6 December 2026, out of Caiguna toward Madura.
--
-- NOT MEASURED DATA. OwnTracks was in quiet mode until about 1:50 PM local,
-- and quiet mode records nothing, so the phone has no fixes to replay. There
-- is one road east of Caiguna, the Eyre Highway, and he was on it at both
-- ends of the gap. These points follow that road as the route editor stored it
-- for the day, from his last fix at Caiguna to his first fix that afternoon.
-- Timestamps are spread evenly at 20 km/h, ending at that first fix - not
-- observed.
--
-- Stored with source = 'backfill' under their own device name, so they stay
-- distinguishable from real fixes and can be removed in one statement.
-- Without them the day counted the gap as one straight line.
--
-- Nothing is written unless the gap is the one seen on 6 December (the first
-- fix of the afternoon between 04:30 and 05:30 UTC, the last before it more
-- than three hours earlier) and a stored road passes within 3 km of both ends.
do $$
declare
  dev       constant text := 'backfill/john/gap-2026-12-06';
  speed_ms  constant double precision := 20 / 3.6;
  first_t   timestamptz;
  first_lat double precision;
  first_lon double precision;
  last_t    timestamptz;
  last_lat  double precision;
  last_lon  double precision;
  road      jsonb;
  i_start   int;
  i_end     int;
  d_start   double precision;
  d_end     double precision;
  best      double precision := 1e12;
  total_m   double precision := 0;
  span_s    double precision;
  inserted  int;
  r         record;
begin
  if to_regclass('public.locations') is null or to_regclass('public.route_days') is null then
    return;
  end if;

  delete from locations where device = dev;

  select tst, lat, lon into first_t, first_lat, first_lon
  from locations
  where source = 'device' and device not like 'owntracks/alex/%'
    and tst >= '2026-12-05 14:00+00'
  order by tst asc limit 1;

  if first_t is null or first_t < '2026-12-06 04:30+00' or first_t > '2026-12-06 05:30+00' then
    raise notice '0025: first fix after the gap is %, not the 6 December one, nothing written', first_t;
    return;
  end if;

  select tst, lat, lon into last_t, last_lat, last_lon
  from locations
  where source = 'device' and device not like 'owntracks/alex/%'
    and tst < first_t
  order by tst desc limit 1;

  if last_t is null or first_t - last_t < interval '3 hours' then
    raise notice '0025: no gap of three hours before %, nothing written', first_t;
    return;
  end if;

  -- The stored road, of the days around it, that passes closest to both ends.
  for r in
    select route_coords as coords from route_days
    where date between '2026-12-05' and '2026-12-07'
      and route_coords is not null and jsonb_array_length(route_coords) > 1
  loop
    select n - 1, 6371000 * sqrt(power(radians((p->>1)::float8 - last_lat), 2)
             + power(cos(radians(last_lat)) * radians((p->>0)::float8 - last_lon), 2))
      into i_start, d_start
    from jsonb_array_elements(r.coords) with ordinality as e(p, n)
    order by 2 limit 1;

    select n - 1, 6371000 * sqrt(power(radians((p->>1)::float8 - first_lat), 2)
             + power(cos(radians(first_lat)) * radians((p->>0)::float8 - first_lon), 2))
      into i_end, d_end
    from jsonb_array_elements(r.coords) with ordinality as e(p, n)
    order by 2 limit 1;

    if d_start < 3000 and d_end < 3000 and i_end > i_start and d_start + d_end < best then
      best := d_start + d_end;
      road := (
        select jsonb_agg(p order by n)
        from jsonb_array_elements(r.coords) with ordinality as e(p, n)
        where n - 1 > i_start and n - 1 < i_end
      );
    end if;
  end loop;

  if road is null or jsonb_array_length(road) = 0 then
    raise notice '0025: no stored road passes within 3 km of both % and %, nothing written', last_t, first_t;
    return;
  end if;

  -- The road between the two fixes, with cumulative distance from the last
  -- Caiguna fix, so the times can be laid out at a steady pace.
  create temp table gap_points on commit drop as
  with pts as (
    select n, (p->>1)::float8 as lat, (p->>0)::float8 as lon
    from jsonb_array_elements(road) with ordinality as e(p, n)
  ),
  chain as (
    select n, lat, lon,
      coalesce(lag(lat) over (order by n), last_lat) as plat,
      coalesce(lag(lon) over (order by n), last_lon) as plon
    from pts
  )
  select n, lat, lon,
    sum(2 * 6371000 * asin(least(1, sqrt(
      power(sin(radians(lat - plat) / 2), 2) +
      cos(radians(plat)) * cos(radians(lat)) * power(sin(radians(lon - plon) / 2), 2)
    )))) over (order by n) as along_m
  from chain;

  select max(along_m) into total_m from gap_points;
  -- Last stretch to the first real fix, so the ride reaches it.
  total_m := total_m + coalesce((
    select 6371000 * sqrt(power(radians(first_lat - lat), 2)
             + power(cos(radians(lat)) * radians(first_lon - lon), 2))
    from gap_points order by n desc limit 1), 0);

  -- He rode it at a steady pace ending at the first fix, but never earlier
  -- than his last fix at Caiguna.
  span_s := least(total_m / speed_ms, extract(epoch from (first_t - last_t)) - 120);

  insert into locations (device, tst, lat, lon, source, raw)
  select dev,
         first_t - make_interval(secs => span_s * (1 - along_m / total_m)) - interval '30 seconds',
         lat, lon, 'backfill',
         jsonb_build_object('backfill', true, 'reason', 'OwnTracks in quiet mode, morning of 6 Dec')
  from gap_points
  on conflict (device, tst) do nothing;
  get diagnostics inserted = row_count;

  if to_regclass('public.trail_cache') is not null then
    delete from trail_cache;
  end if;

  raise notice '0025: % points over % km between % and %', inserted, round((total_m / 1000)::numeric, 1), last_t, first_t;
end $$;
