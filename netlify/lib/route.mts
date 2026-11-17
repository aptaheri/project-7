import plan from '../../src/data/itinerary.json'
import { db, ensureSchema } from './db.mts'
import { simplify } from './rollups.mts'

/**
 * The route as it now stands, which is not the same thing as the route he set
 * out with.
 *
 * `src/data/itinerary.json` is the plan: 467 days written before he left, still
 * the thing "one day behind schedule" is measured against. It does not change
 * when he changes his mind, because a schedule that moves to match reality can
 * never report drift.
 *
 * This table is what actually happened and what he intends next. He edits it
 * himself from the road — the night he stopped twelve miles short of Mende, the
 * only record was a text message that sat in a phone in another timezone until
 * after the morning's email had already gone out saying otherwise.
 *
 * Everything downstream reads the merge: a day the database knows about wins,
 * and every other day is the plan.
 */

export type DayKind = 'ride' | 'rest' | 'travel' | 'other'

/**
 * Which router draws a day's road.
 *
 * Cycling keeps a bike off main roads, which is right in France and wrong in
 * the Kyzylkum: there the only road is the A380, and the cycling router sent
 * Sarymay to Gazli along farm tracks on the Turkmen border, 141 miles for a
 * day John rode in about a hundred. He picks driving for days like that.
 */
export type Profile = 'cycling' | 'driving'

export interface RouteDay {
  day: number
  date: string
  stage: string
  kind: DayKind
  from: string | null
  to: string | null
  miles: number | null
  note: string
  fromCoords: [number, number] | null
  toCoords: [number, number] | null
  needsReview: boolean
  /** What Mapbox makes of riding it, for reference. His own number wins. */
  cyclingMiles?: number | null
  /** The road's line, for the map and the email. */
  routeCoords?: [number, number][] | null
  /** Which router drew it. Cycling unless he chose otherwise. */
  profile?: Profile
  /** True when this day has been changed from the plan. */
  edited?: boolean
  editedBy?: string | null
  editedAt?: string | null
}

/** The plan he set out with. Never written to at runtime. */
export const PLAN = plan.days as RouteDay[]

interface Row {
  date: string
  kind: DayKind
  from_place: string | null
  to_place: string | null
  miles: number | null
  note: string | null
  from_lon: number | null
  from_lat: number | null
  to_lon: number | null
  to_lat: number | null
  cycling_miles: number | null
  route_coords: [number, number][] | null
  profile: Profile | null
  needs_review: boolean
  updated_by: string | null
  updated_at: string
}

function merge(day: RouteDay, row: Row): RouteDay {
  return {
    ...day,
    kind: row.kind,
    from: row.from_place,
    to: row.to_place,
    miles: row.miles,
    note: row.note ?? '',
    fromCoords: row.from_lon !== null && row.from_lat !== null ? [row.from_lon, row.from_lat] : null,
    toCoords: row.to_lon !== null && row.to_lat !== null ? [row.to_lon, row.to_lat] : null,
    needsReview: row.needs_review,
    cyclingMiles: row.cycling_miles,
    routeCoords: row.route_coords,
    profile: row.profile ?? 'cycling',
    edited: true,
    editedBy: row.updated_by,
    editedAt: row.updated_at,
  }
}

/**
 * The plan with his changes laid over it.
 *
 * Reads every edit rather than a window of them: there are 467 days and he has
 * changed a handful, so this is a small table and one query, and the callers
 * all want to scan for a date anyway.
 */
export async function loadRoute(): Promise<RouteDay[]> {
  try {
    await ensureSchema()
    const rows = (await db()`
      select
        to_char(date, 'YYYY-MM-DD') as date, kind, from_place, to_place, miles, note,
        from_lon, from_lat, to_lon, to_lat, cycling_miles, route_coords, profile, needs_review,
        updated_by, updated_at::text as updated_at
      from route_days
    `) as unknown as Row[]

    if (rows.length === 0) return PLAN

    const edits = new Map(rows.map((row) => [row.date, row]))
    return PLAN.map((day) => {
      const row = edits.get(day.date)
      return row ? merge(day, row) : day
    })
  } catch (error) {
    // The plan is a fine answer when the database is unreachable, and much
    // better than no route at all: it is what every one of these days said
    // until somebody changed it.
    console.error('route: falling back to the plan', error)
    return PLAN
  }
}

/** Points kept in the line drawn in the email, where the URL has a length limit. */
const EMAIL_LINE_POINTS = 60

/** How far the drawn line may stray from the ridden one, in metres. */
const LINE_TOLERANCE_M = 60

/** How much longer than the straight line a road may plausibly be. */
const IMPLAUSIBLE_DETOUR = 3

const EARTH_KM = 6371

/** Straight-line distance, for judging whether a road is a road. */
export function haversineKm(a: [number, number], b: [number, number]): number {
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b[1] - a[1])
  const dLon = rad(b[0] - a[0])
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)))
}

export interface CyclingRoute {
  miles: number
  coords: [number, number][]
}

/**
 * What it is to ride between two points, according to Mapbox.
 *
 * Used to fill in a distance so he does not have to estimate one at the end of a
 * day's climbing, and to draw the day's actual roads rather than a straight line
 * across the countryside. His own number still wins when he gives one: for
 * Chanac to Aubenas this returns 71 miles and he rode 78, because he does not
 * ride the route an API would choose.
 */
export async function cyclingRoute(
  from: [number, number],
  to: [number, number],
  profile: Profile = 'cycling',
): Promise<CyclingRoute | null> {
  const direct = await directions(from, to, profile)
  if (direct) return direct

  // No road, or only an absurd one: perhaps a border crossing Mapbox will not
  // route through. Each side of it routes fine on its own, so ride to the near
  // post and on from the far one. Only crossings roughly on the way are tried,
  // so an ordinary failure costs nothing extra.
  const straight = haversineKm(from, to)
  for (const crossing of CROSSINGS) {
    const [near, far] =
      haversineKm(from, crossing.sides[0]) <= haversineKm(from, crossing.sides[1])
        ? crossing.sides
        : [crossing.sides[1], crossing.sides[0]]
    const via = haversineKm(from, near) + haversineKm(far, to)
    if (via > straight * 1.5 + 5) continue

    const [before, after] = await Promise.all([
      directions(from, near, profile),
      directions(far, to, profile),
    ])
    if (!before || !after) continue
    console.log(`route: routed through the ${crossing.name} crossing`)
    return {
      miles: before.miles + after.miles + haversineKm(near, far) / 1.609344,
      coords: [...before.coords, ...after.coords],
    }
  }
  return null
}

/**
 * Border crossings Mapbox treats as closed, as the last point it will route to
 * on each side. The gap between the two is the crossing itself.
 *
 * Lagodekhi to Balakan is fifteen kilometres; asked directly, Mapbox goes round
 * by 470 km and the plausibility check throws it away, so the day between Kaspi
 * and Balakan was drawn as a straight line across Kakheti. Found by routing to
 * points either side until one came back short.
 */
const CROSSINGS: { name: string; sides: [[number, number], [number, number]] }[] = [
  { name: 'Lagodekhi–Mazımçay', sides: [[46.3012, 41.7866], [46.3130, 41.787]] },
]

/** One request to the cycling router, plausibility-checked. */
async function directions(
  from: [number, number],
  to: [number, number],
  profile: Profile,
): Promise<CyclingRoute | null> {
  const token = process.env.VITE_MAPBOX_TOKEN ?? process.env.MAPBOX_TOKEN
  if (!token) {
    console.warn('route: no Mapbox token, skipping directions')
    return null
  }

  const coords = `${from[0]},${from[1]};${to[0]},${to[1]}`
  // No ferries. The cycling profile takes them by default and will happily
  // put a bicycle on one: Cesarica to Split came back as 697 km via Ancona and
  // back across the Adriatic, against 140 km as the crow flies and 218 km by
  // road. The same thing drew lines out into the Aegean between Thessaloniki
  // and Tekirdağ. He is riding to the seven continents, not sailing between
  // them, and a leg that genuinely needs a boat is better drawn as nothing.
  const url =
    `https://api.mapbox.com/directions/v5/mapbox/${profile}/${coords}` +
    `?geometries=geojson&overview=full&exclude=ferry&access_token=${token}`

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) })
    if (!response.ok) {
      console.warn(`route: directions returned ${response.status}`)
      return null
    }
    const body = (await response.json()) as {
      code?: string
      routes?: { distance: number; geometry: { coordinates: [number, number][] } }[]
    }
    // No cycling route between two points is an ordinary answer — a ferry
    // crossing, a closed pass, the wrong side of an ocean — not an error.
    if (body.code !== 'Ok' || !body.routes?.[0]) return null

    const route = body.routes[0]

    // A road is longer than the line it follows, but not by much: a valley
    // climb into the Pyrenees is half as long again, a mountain day with
    // switchbacks perhaps double. Anything past three times is not a detour,
    // it is the router solving a different problem — going round a sea, or
    // taking a boat we have just told it not to take and finding another.
    // Belt and braces behind exclude=ferry, because the next bad answer will
    // not look like the last one.
    const straight = haversineKm(from, to)
    const road = route.distance / 1000
    if (straight > 1 && road > straight * IMPLAUSIBLE_DETOUR) {
      console.warn(
        `route: discarding an implausible ${Math.round(road)} km road for a ` +
          `${Math.round(straight)} km leg`,
      )
      return null
    }

    return { miles: route.distance / 1609.344, coords: route.geometry.coordinates }
  } catch (error) {
    console.warn('route: directions failed', error)
    return null
  }
}

/** Points kept in the line sent to the live map, which every poll carries. */
const MAP_LINE_POINTS = 120

/**
 * A day's line, thinned to a budget.
 *
 * Shape-aware rather than every-nth-point, for the same reason the trail is:
 * dropping points evenly straightens exactly the hairpins that make a mountain
 * day look like a mountain day. A full day of French back roads comes back from
 * Mapbox as a thousand points and seventeen kilobytes, which is more than the
 * entire live payload.
 */
export function thinLine(coords: [number, number][], budget: number): [number, number][] {
  if (coords.length <= budget) return coords
  let tolerance = LINE_TOLERANCE_M
  let line = simplify(coords, tolerance)
  while (line.length > budget && tolerance < 20_000) {
    tolerance *= 1.8
    line = simplify(coords, tolerance)
  }
  return line
}

/** The line as the email draws it, where the whole thing must fit in a URL. */
export function lineForEmail(coords: [number, number][]): [number, number][] {
  return thinLine(coords, EMAIL_LINE_POINTS)
}

/** The line as the live map draws it, carried by every poll. */
export function lineForMap(coords: [number, number][]): [number, number][] {
  return thinLine(coords, MAP_LINE_POINTS)
}

/**
 * Points allowed to the next couple of days he has re-routed.
 *
 * A hundred and twenty is plenty for a leg three weeks out, and far too few for
 * tomorrow: over a pass it is one point every kilometre, which cuts the corners
 * off the road in exactly the places the road is interesting. The near days are
 * what people look at, and there are only ever two or three of them.
 */
const NEAR_LINE_POINTS = 700

/** How many riding days count as near enough to deserve the detail. */
const NEAR_DAYS = 3

export interface SaveDay {
  date: string
  kind: DayKind
  from: string | null
  fromCoords: [number, number] | null
  to: string | null
  toCoords: [number, number] | null
  /** Null asks for the road's distance to be used. */
  miles: number | null
  note: string
  needsReview: boolean
  /** Absent keeps cycling, which is what every caller before this meant. */
  profile?: Profile
}

/**
 * Records a change to one day, and works out the road between its ends.
 *
 * The directions call happens here rather than in the browser so that the
 * distance and the line are written down once, by the thing that owns them,
 * instead of being recomputed by every reader afterwards.
 */
export async function saveDay(input: SaveDay, editor: string): Promise<RouteDay> {
  await ensureSchema()
  const sql = db()

  let cycling: CyclingRoute | null = null
  if (input.kind !== 'rest' && input.fromCoords && input.toCoords) {
    cycling = await cyclingRoute(input.fromCoords, input.toCoords, input.profile ?? 'cycling')
  }

  // His number if he gave one, the road's if he did not, and nothing rather
  // than a guess if neither exists.
  const miles = input.miles ?? (cycling ? Math.round(cycling.miles) : null)

  await sql`
    insert into route_days (
      date, kind, from_place, to_place, miles, note,
      from_lon, from_lat, to_lon, to_lat,
      cycling_miles, route_coords, profile, needs_review, updated_by, updated_at
    ) values (
      ${input.date}::date, ${input.kind}, ${input.from}, ${input.to}, ${miles}, ${input.note},
      ${input.fromCoords?.[0] ?? null}, ${input.fromCoords?.[1] ?? null},
      ${input.toCoords?.[0] ?? null}, ${input.toCoords?.[1] ?? null},
      ${cycling?.miles ?? null}, ${JSON.stringify(cycling?.coords ?? null)}::jsonb,
      ${input.profile === 'driving' ? 'driving' : null},
      ${input.needsReview}, ${editor}, now()
    )
    on conflict (date) do update set
      kind = excluded.kind,
      from_place = excluded.from_place, to_place = excluded.to_place,
      miles = excluded.miles, note = excluded.note,
      from_lon = excluded.from_lon, from_lat = excluded.from_lat,
      to_lon = excluded.to_lon, to_lat = excluded.to_lat,
      cycling_miles = excluded.cycling_miles, route_coords = excluded.route_coords,
      profile = excluded.profile,
      needs_review = excluded.needs_review,
      updated_by = excluded.updated_by, updated_at = now()
  `

  const days = await loadRoute()
  return days.find((d) => d.date === input.date) as RouteDay
}

/**
 * How far ahead the map draws. Everything left, in practice.
 *
 * The whole remaining route is cheap as long as most of it is hops: a day with
 * a fetched road carries about a hundred points, a day without carries two. So
 * the near fortnight is heavy and detailed, the rest is a thin thread of towns,
 * and the payload stays a fraction of what the trail behind him already is.
 */
export const DRAWN_DAYS = 500


export interface UpcomingDay {
  date: string
  kind: DayKind
  from: string | null
  to: string
  miles: number | null
  /** Where the day starts. Null on a rest day, which starts nowhere. */
  origin: [number, number] | null
  destination: [number, number]
  /**
   * The cycling road, where it is known. Null means nobody has fetched it yet
   * and the map draws a straight hop instead — which is honest about being a
   * guess rather than pretending to be a route.
   */
  line: [number, number][] | null
  /**
   * True when he has changed this day. An edited day with no line must not be
   * drawn as a slice of the plan's road: he is not riding it. Through Georgia
   * that drew him through Marneuli and Rustavi, which he had replanned away from.
   */
  edited: boolean
}

/**
 * The road ahead, as it now stands.
 *
 * Reads the merge, so a reroute he entered last night is what people see this
 * morning rather than the plan he left with. Rest days carry a destination but
 * no line, because there is no riding to draw.
 *
 * The line is only ever his own edit, routed by saveDay when he saved it. The
 * road for every other day comes from the stage files the site already ships,
 * which are the whole route drawn by Mapbox once, long before any of this.
 */
export async function upcomingRoute(today: string, days = DRAWN_DAYS): Promise<UpcomingDay[]> {
  const last = new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10)

  const route = await loadRoute()
  const ahead = route.filter((d) => d.date >= today && d.date <= last && d.to && d.toCoords)
  if (ahead.length === 0) return []

  let ridesSoFar = 0
  return ahead.map((day) => {
    // Only a day he has edited carries a line here. Everything else is drawn
    // from the stage files, which have the whole world route already routed
    // and were being ignored while I fetched it back from Mapbox a day at a
    // time — and left holes wherever a coordinate was missing.
    const own = day.kind === 'rest' ? null : (day.routeCoords ?? null)
    // The next few rides get the detail; everything after keeps the wire budget.
    const near = ridesSoFar < NEAR_DAYS
    if (day.kind === 'ride') ridesSoFar += 1
    return {
      date: day.date,
      kind: day.kind,
      from: day.from,
      to: day.to as string,
      miles: day.miles,
      origin: day.fromCoords,
      destination: day.toCoords as [number, number],
      line: own?.length ? thinLine(own, near ? NEAR_LINE_POINTS : MAP_LINE_POINTS) : null,
      edited: day.edited === true,
    }
  })
}

/**
 * Fetches the road again for edited days that were saved without one.
 *
 * saveDay asks Mapbox once, at the moment he saves, from a phone on whatever
 * signal a mountain village has. A timeout there is stored as no road at all,
 * and nothing ever asked again, so the map fell back to the plan's road for a
 * day he had replanned. This asks again for every such day in the window.
 *
 * Some legs will never route: Lagodekhi to Balakan is fifteen kilometres over
 * a border Mapbox treats as closed, and comes back as a 470 km detour that the
 * plausibility check rightly throws away. Those stay empty and are asked again
 * next time, which is one directions call; the map draws them as a straight hop.
 *
 * A day with no start of its own starts where the day before ended.
 * `updated_at` moves on a fill, because that is what tells an open map that the
 * road ahead has changed. `updated_by` does not: nobody edited anything.
 */
export async function fillMissingRoads(from: string, until: string): Promise<number> {
  await ensureSchema()
  const sql = db()

  const days = await loadRoute()
  const missing = days
    .map((day, i) => ({ day, origin: day.fromCoords ?? days[i - 1]?.toCoords ?? null }))
    .filter(({ day, origin }) =>
      day.edited &&
      day.date >= from && day.date <= until &&
      day.kind !== 'rest' &&
      origin && day.toCoords &&
      !day.routeCoords?.length,
    )
  if (missing.length === 0) return 0

  const routed = await Promise.all(
    missing.map(async ({ day, origin }) => ({
      day,
      road: await cyclingRoute(
        origin as [number, number],
        day.toCoords as [number, number],
        day.profile ?? 'cycling',
      ),
    })),
  )

  let filled = 0
  for (const { day, road } of routed) {
    if (!road) continue
    await sql`
      update route_days set
        route_coords = ${JSON.stringify(road.coords)}::jsonb,
        cycling_miles = ${road.miles},
        miles = coalesce(miles, ${Math.round(road.miles)}),
        updated_at = now()
      where date = ${day.date}::date
    `
    filled += 1
  }
  return filled
}

/** A letter from any script but Latin: Georgian, Cyrillic, Arabic, Chinese. */
const NOT_LATIN = /(?=\p{L})\P{Script=Latin}/u

/**
 * The English name for a town saved in its own script.
 *
 * Searched for by the name it was saved under, near where it was saved: that
 * is how it was found in the first place, and it finds Atskuri and Balakan,
 * which a reverse lookup of the same coordinates does not. Georgia has two
 * Atskuris, so the answer must be the one at the saved point.
 */
async function englishName(local: string, at: [number, number]): Promise<string | null> {
  const token = process.env.VITE_MAPBOX_TOKEN ?? process.env.MAPBOX_TOKEN
  if (!token) return null
  const url =
    `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(local)}.json` +
    `?types=place,locality,district&limit=5&language=en&proximity=${at[0]},${at[1]}` +
    `&access_token=${token}`
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) })
    if (!response.ok) return null
    const body = (await response.json()) as {
      features?: { text?: string; center?: [number, number] }[]
    }
    const match = (body.features ?? []).find(
      (f) => f.center && f.text && haversineKm(at, f.center) <= 15,
    )
    const name = match?.text?.trim()
    // Mapbox answers in the local script where it has no English name, and
    // that is no better than what is stored.
    return name && !NOT_LATIN.test(name) ? name : null
  } catch {
    return null
  }
}

/**
 * Renames towns that were saved in their own script.
 *
 * Until the editor asked for English, a town came back from the place search
 * in whatever script it is written in locally, and that name is the email's
 * subject line and the tracker's panel: "ვალე → აწყური", to readers who all
 * read English. Each such name is looked up again from its coordinates.
 *
 * A destination's lines are stored against its name, so they are copied to the
 * new one. Without that, renaming the place the morning email is about to use
 * empties its description until the warmer next comes round.
 */
export async function englishNames(from: string, until: string): Promise<number> {
  await ensureSchema()
  const sql = db()

  const days = (await loadRoute()).filter(
    (d) => d.edited && d.date >= from && d.date <= until,
  )
  const wanted = new Map<string, [number, number]>()
  for (const day of days) {
    if (day.from && day.fromCoords && NOT_LATIN.test(day.from)) wanted.set(day.from, day.fromCoords)
    if (day.to && day.toCoords && NOT_LATIN.test(day.to)) wanted.set(day.to, day.toCoords)
  }
  if (wanted.size === 0) return 0

  let renamed = 0
  for (const [local, at] of wanted) {
    const english = await englishName(local, at)
    if (!english) continue
    // The facts first: a rename that lands without them is the empty email.
    await sql`
      insert into destination_facts
      select (jsonb_populate_record(
        null::destination_facts,
        to_jsonb(f) || jsonb_build_object('destination', ${english}::text)
      )).*
      from destination_facts f where f.destination = ${local}
      on conflict (destination) do nothing
    `
    await sql`
      update route_days set from_place = ${english}, updated_at = now()
      where from_place = ${local} and date between ${from}::date and ${until}::date
    `
    await sql`
      update route_days set to_place = ${english}, updated_at = now()
      where to_place = ${local} and date between ${from}::date and ${until}::date
    `
    console.log(`route: renamed ${local} to ${english}`)
    renamed += 1
  }
  return renamed
}

/**
 * Slides a run of days one day later, because he has lost a day.
 *
 * Falling behind is the ordinary state of this trip, not an exception — it is
 * the whole reason `daysFromPlan` measures against the plan rather than against
 * this table. Until now the only way to record it was to retype every remaining
 * day, so it did not get recorded, and the tracker went on believing he was
 * resting in a town he had not reached.
 *
 * Each day in the window takes what the day before it held, so the day named is
 * the first one that happens late. Nothing outside the window moves: he replans
 * as he rides and never looks ten days ahead from a phone, so the days beyond
 * it are left on the plan to be shifted when they come into view.
 *
 * No directions are fetched. A leg moved to a different date is the same road
 * between the same two towns, so its distance and its geometry travel with it —
 * which is what makes this one statement rather than a dozen Mapbox calls on a
 * phone with one bar.
 */
export async function shiftFrom(from: string, until: string, editor: string): Promise<number> {
  await ensureSchema()
  const sql = db()

  const days = await loadRoute()
  const start = days.findIndex((d) => d.date === from)
  // Nothing to take content from, or nothing to move.
  if (start < 1) return 0

  const rows = days
    .filter((d) => d.date >= from && d.date <= until)
    .map((target, offset) => {
      const source = days[start + offset - 1]
      return {
        date: target.date,
        kind: source.kind,
        from_place: source.from,
        to_place: source.to,
        miles: source.miles,
        note: source.note ?? '',
        from_lon: source.fromCoords?.[0] ?? null,
        from_lat: source.fromCoords?.[1] ?? null,
        to_lon: source.toCoords?.[0] ?? null,
        to_lat: source.toCoords?.[1] ?? null,
        cycling_miles: source.cyclingMiles ?? null,
        route_coords: source.routeCoords ?? null,
        // The road travels with the leg, and so does the router that drew it.
        profile: source.profile === 'driving' ? 'driving' : null,
        needs_review: source.needsReview ?? false,
      }
    })

  if (rows.length === 0) return 0

  // One statement, so a shift is all of the days or none of them. Written a day
  // at a time it could stop halfway down a mountain and leave a route that is
  // half slipped and half not, which is worse than not having shifted at all.
  await sql`
    insert into route_days (
      date, kind, from_place, to_place, miles, note,
      from_lon, from_lat, to_lon, to_lat,
      cycling_miles, route_coords, profile, needs_review, updated_by, updated_at
    )
    select
      (r->>'date')::date, r->>'kind', r->>'from_place', r->>'to_place',
      (r->>'miles')::float8, coalesce(r->>'note', ''),
      (r->>'from_lon')::float8, (r->>'from_lat')::float8,
      (r->>'to_lon')::float8, (r->>'to_lat')::float8,
      (r->>'cycling_miles')::float8, r->'route_coords', r->>'profile',
      (r->>'needs_review')::boolean, ${editor}, now()
    from jsonb_array_elements(${JSON.stringify(rows)}::jsonb) as r
    on conflict (date) do update set
      kind = excluded.kind,
      from_place = excluded.from_place, to_place = excluded.to_place,
      miles = excluded.miles, note = excluded.note,
      from_lon = excluded.from_lon, from_lat = excluded.from_lat,
      to_lon = excluded.to_lon, to_lat = excluded.to_lat,
      cycling_miles = excluded.cycling_miles, route_coords = excluded.route_coords,
      profile = excluded.profile,
      needs_review = excluded.needs_review,
      updated_by = excluded.updated_by, updated_at = now()
  `

  return rows.length
}

/**
 * Moves the following day's start to wherever this one now ends.
 *
 * Called after a destination changes, because the alternative is an itinerary
 * that says he rides from a town he never reached. Only the origin moves — where
 * he goes next is his to decide, so its distance is dropped rather than
 * recomputed against a destination he may be about to change too.
 */
export async function rechainNextDay(date: string, editor: string): Promise<RouteDay | null> {
  const days = await loadRoute()
  const index = days.findIndex((d) => d.date === date)
  if (index < 0 || index + 1 >= days.length) return null

  const today = days[index]
  const next = days[index + 1]
  // Agreeing on a name is not agreeing on a place. Fergana has several villages
  // called Say buyi: 18 Nov was moved to the one by Margilan, the 19th already
  // said "Say buyi" from an earlier edit at the one by Alga, and a name-only
  // comparison left the map jumping 20 km between the two legs.
  const samePlace =
    next.from === today.to &&
    (!today.toCoords || (next.fromCoords !== null && haversineKm(next.fromCoords, today.toCoords) < 1))
  if (next.kind === 'rest' || !today.to || samePlace) return null

  return saveDay(
    {
      date: next.date,
      kind: next.kind,
      from: today.to,
      fromCoords: today.toCoords,
      to: next.to,
      toCoords: next.toCoords,
      miles: null,
      note: next.note,
      needsReview: true,
      profile: next.profile,
    },
    editor,
  )
}
