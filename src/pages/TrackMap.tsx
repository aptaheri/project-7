import { useEffect, useRef, useState } from 'react'
import mapboxgl from 'mapbox-gl'
import ElevationChart from '../components/ElevationChart'
import { AHEAD_RED, LIVE_BLUE } from '../lib/mapColors'
import {
  compass, dateIn, daylight, fahrenheit, mph, restingLabel, timeIn, weatherDescription,
} from '../lib/conditions'
import 'mapbox-gl/dist/mapbox-gl.css'

mapboxgl.accessToken = import.meta.env.VITE_MAPBOX_TOKEN

const POLL_MS = 30_000

/**
 * Polling interval once the last fix has gone stale.
 *
 * A tab left open overnight was calling the feed every 30 seconds to be told
 * nothing had changed — 2,880 invocations a day per tab, all of them billed.
 */
const IDLE_POLL_MS = 5 * 60_000

const CLOCK_MS = 15_000

// A fix older than this means the phone has been out of coverage or asleep.
const STALE_MS = 30 * 60 * 1000
const VERY_STALE_MS = 6 * 60 * 60 * 1000


interface LatestFix {
  tst: string
  lat: number
  lon: number
  acc: number | null
  alt: number | null
  vel: number | null
  batt: number | null
  bs: number | null
  conn: string | null
  tid: string | null
}

/**
 * The live half of the tracker: what has changed since the last poll.
 *
 * The journey so far — finished days, the route behind him, the reconstructed
 * riding — is fetched separately and held in state, because it changes once a
 * day rather than once every thirty seconds. Sending it with every poll meant
 * re-transmitting the whole expedition to move a marker.
 */
interface UpcomingDay {
  date: string
  kind: 'ride' | 'rest' | 'travel' | 'other'
  from: string | null
  to: string
  miles: number | null
  origin: [number, number] | null
  destination: [number, number]
  /** Null where nobody has fetched the road yet; drawn as a straight hop. */
  line: [number, number][] | null
  /** He has changed this day, so the plan's road is not his road. */
  edited?: boolean
}

interface History {
  version: string
  days: DaySummary[]
  trail: [number, number][]
  /** Where the trail starts a new leg, after a crossing. Absent from an older server. */
  breaks?: number[]
  backfillTrail: [number, number][]
  backfillKm: number
  /** Today and the fortnight after it, from the route as it now stands. */
  upcoming?: UpcomingDay[]
}

interface Feed {
  latest: LatestFix | null
  /** Today's line only. Drawn joined onto the history. */
  trail: [number, number][]
  /** Every stored fix, not the thinned trail. */
  count: number
  countToday: number
  distanceKm: number
  distanceTodayKm: number
  timezone: string | null
  elevationGainM: number
  netTodayM: number | null
  profileToday: { m: number; alt: number }[]
  /** Today's ride so far. Finished days come from the history. */
  today: DaySummary | null
  /** Refetch the history when this changes, and not otherwise. */
  historyVersion: string
  /** The roads he means to ride today, or null on a rest day. */
  plannedRoute: [number, number][] | null
  leg: {
    date: string
    kind: 'ride' | 'rest'
    from: string | null
    to: string
    plannedMiles: number | null
    destination: [number, number]
    distanceToDestinationKm: number
    roadRemainingKm: number | null
    daysFromSchedule: number
  } | null
  local: {
    sunriseUtc: string | null
    sunsetUtc: string | null
    weather: {
      temperatureC: number
      feelsLikeC: number | null
      humidity: number | null
      precipitationMm: number | null
      windKph: number
      windGustKph: number | null
      windDirection: number
      uvIndex: number | null
      cloudCover: number | null
      isDay: boolean | null
      rainChance: number | null
      highC: number | null
      lowC: number | null
      code: number
    } | null
  } | null
  trailPoints: number
}

type Status = 'loading' | 'ok' | 'denied' | 'error'

/** How long a confirmation stays on screen. */
const TOAST_MS = 4000

/** Panels swap rather than stack; add a name here to nest another screen. */
type PanelView = 'main' | 'elevation' | 'time' | 'weather' | 'device' | 'day'

interface DaySummary {
  date: string
  reconstructed: boolean
  distanceKm: number
  elapsedSeconds: number
  fixes: number
  start: [number, number]
  end: [number, number]
  gainM: number
  netM: number | null
  highM: number | null
  lowM: number | null
}

const EMPTY_POINTS: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] }

/**
 * Below this the night markers are hidden, and above it they fade in.
 *
 * Zoomed out to a continent, 264 nights and every day he has ridden come out as
 * a string of beads along the route — they stop reading as places and start
 * reading as texture on the line, and none of them is small enough to hit
 * anyway. A marker is worth drawing at the point it is worth clicking.
 *
 * The live position is a DOM marker rather than a layer and is deliberately
 * not covered by this: where he is now is the one thing worth seeing from
 * any distance.
 */
const MARKERS_FROM = 5
const MARKERS_FULL = 6

/** Fades a marker in across the zoom levels where it becomes clickable. */
const markerFade: mapboxgl.ExpressionSpecification = [
  'interpolate', ['linear'], ['zoom'], MARKERS_FROM, 0, MARKERS_FULL, 1,
]

/**
 * The world route, drawn once and shipped with the site.
 *
 * One cycling LineString per stage, in the order he rides them. This is the
 * whole plan already routed — the thing I spent a day fetching back from
 * Mapbox one day at a time, badly, leaving a hole wherever the itinerary was
 * missing a coordinate. The road ahead is simply the far end of this.
 */
const STAGE_URLS = [
  '/geojson/stage1-map.geojson',
  '/geojson/stage1a-map.geojson',
  '/geojson/stage2-map.geojson',
  '/geojson/stage3-map.geojson',
  '/geojson/stage4-map.geojson',
  '/geojson/stage5-map.geojson',
  '/geojson/stage6-map.geojson',
  '/geojson/stage7-map.geojson',
]

function kmBetween(a: [number, number], b: [number, number]): number {
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b[1] - a[1])
  const dLon = rad(b[0] - a[0])
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** Matches GAP_M in lib/rollups.mts: further than this between fixes was not ridden. */
const GAP_KM = 200

/**
 * The line behind him as separate legs, broken wherever he crossed water or
 * flew. The stored history says where its own breaks are — it is simplified,
 * so two of its points can be far apart on a straight desert road — and the
 * seam onto today, and today itself, are checked by distance, which is safe
 * there because no single day's line has a span that long.
 */
function trailLegs(
  history: [number, number][],
  breaks: number[],
  today: [number, number][],
): [number, number][][] {
  const legs: [number, number][][] = []
  let start = 0
  for (const at of [...breaks, history.length]) {
    legs.push(history.slice(start, at))
    start = at
  }
  let current = legs.pop() ?? []
  for (const point of today) {
    const prev = current[current.length - 1]
    if (prev && kmBetween(prev, point) > GAP_KM) {
      legs.push(current)
      current = []
    }
    current.push(point)
  }
  legs.push(current)
  return legs
}

/**
 * The road ahead as one line, cut into a segment per night.
 *
 * Two sources, and the order matters. A day John has edited carries the road
 * he was given when he saved it, and that wins. Every other day is a slice of
 * the plan's own line from the stage files, cut between the town it starts in
 * and the town it ends in — which is how the segment learns which day it is,
 * and therefore what to say when somebody clicks it.
 *
 * Cutting is a single forward walk rather than a search per day: the days are
 * in order and so is the line, so the cursor only ever moves on. Nine million
 * distance checks become thirty thousand.
 *
 * Anything before his current position is dropped. He is not going to Venice
 * any more, and the plan's road through it should not still be on the map.
 */
function aheadSegments(
  stages: [number, number][][],
  at: [number, number] | null,
  days: UpcomingDay[],
): GeoJSON.Feature[] {
  if (stages.length === 0) return []

  // Where he is on the line now. Everything before this is behind him.
  let stage = 0
  let index = 0
  if (at) {
    let best = Infinity
    stages.forEach((line, si) => {
      line.forEach((point, pi) => {
        const km = kmBetween(at, point)
        if (km < best) { best = km; stage = si; index = pi }
      })
    })
    // Nowhere near the drawn route — between continents, or a bad fix. Start at
    // the beginning rather than silently hiding the whole road.
    if (best > 400) { stage = 0; index = 0 }
  }

  /** The next point on or after the cursor closest to this town. */
  function advanceTo(target: [number, number]): { stage: number; index: number; km: number } | null {
    let best = { stage: -1, index: -1, km: Infinity }
    for (let si = stage; si < stages.length; si += 1) {
      const line = stages[si]
      for (let pi = si === stage ? index : 0; pi < line.length; pi += 1) {
        const km = kmBetween(target, line[pi])
        if (km < best.km) best = { stage: si, index: pi, km }
      }
      // A town is never more than a stage away; stop once we have something
      // convincing rather than scanning to Antarctica for every day.
      if (best.km < 25) break
    }
    return best.km <= 60 ? best : null
  }

  /** Close enough to the plan's road that the plan's road is his road. */
  const ON_PLAN_KM = 15

  const features: GeoJSON.Feature[] = []
  for (const day of days) {
    const properties = {
      date: day.date, to: day.to, from: day.from, miles: day.miles, kind: day.kind,
      nights: undefined as number | undefined,
    }

    // His own road wins outright.
    if (day.line && day.line.length > 1) {
      const found = advanceTo(day.destination)
      if (found) { stage = found.stage; index = found.index }
      features.push({
        type: 'Feature',
        properties,
        geometry: { type: 'LineString', coordinates: day.line },
      })
      continue
    }

    // A rest day is a night, not a ride — it moves nothing along the line.
    if (day.kind === 'rest') continue

    // A day he changed but whose road could not be fetched — a border Mapbox
    // treats as closed, a save on one bar. If both its towns are on the plan's
    // road it is a plan day that moved, as every shift makes, and the plan's
    // road is right. Otherwise the plan's road is the one thing it certainly is
    // not — through Georgia that drew him via Marneuli and Rustavi — and a
    // straight hop between his own towns is honest about being a guess.
    if (day.edited && day.origin) {
      const destination = advanceTo(day.destination)
      const onPlan =
        destination !== null && destination.km <= ON_PLAN_KM &&
        (advanceTo(day.origin)?.km ?? Infinity) <= ON_PLAN_KM
      if (!onPlan) {
        if (destination) { stage = destination.stage; index = destination.index }
        features.push({
          type: 'Feature',
          properties,
          geometry: { type: 'LineString', coordinates: [day.origin, day.destination] },
        })
        continue
      }
    }

    // A day with no start of its own follows the plan, never a line from the
    // night before: after the ferry days that was Baku, and the line went
    // straight across the Caspian. The plan's road picks up at Fort-Shevchenko.
    const found = advanceTo(day.destination)
    if (!found) continue
    const sameStage = found.stage === stage
    const slice = sameStage
      ? stages[stage].slice(index, found.index + 1)
      : stages[found.stage].slice(0, found.index + 1)
    stage = found.stage
    index = found.index
    if (slice.length > 1) {
      features.push({
        type: 'Feature',
        properties,
        geometry: { type: 'LineString', coordinates: slice },
      })
    }
  }
  return features
}

/**
 * What a night ahead says when you click it.
 *
 * Shared by the marker and the line, because people reach for whichever is
 * under the cursor — and a two-pixel dashed line is a hard thing to hit on
 * purpose, so the line has a fat invisible twin to catch the attempt.
 */
/**
 * How long he stops here, and what he rode to arrive.
 *
 * A run of rest days in the same town is one stay, so all of them say "resting
 * three days" rather than each claiming a day of its own. Where he came from is
 * the last riding day before the run — the rest day itself has no origin,
 * because a day spent still does not start anywhere.
 */
function restDetail(days: UpcomingDay[], i: number): { nights?: number; arrivedFrom?: string } {
  const day = days[i]
  if (day.kind !== 'rest') return {}

  let first = i
  while (first > 0 && days[first - 1].kind === 'rest' && days[first - 1].to === day.to) first -= 1
  let last = i
  while (last < days.length - 1 && days[last + 1].kind === 'rest' && days[last + 1].to === day.to) last += 1

  let arrivedFrom: string | undefined
  for (let j = first - 1; j >= 0; j -= 1) {
    if (days[j].kind === 'ride' && days[j].from) {
      arrivedFrom = days[j].from as string
      break
    }
  }
  return { nights: last - first + 1, ...(arrivedFrom ? { arrivedFrom } : {}) }
}

function aheadPopup(map: mapboxgl.Map, at: [number, number], p: Record<string, unknown>) {
  const when = new Date(`${String(p.date)}T12:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
  })

  // A rest day is a sentence about stopping, not a leg with its distance
  // missing. Where he came from and how long he stays are the two things
  // somebody actually wants from it.
  let detail: string
  if (p.kind === 'rest') {
    const nights = Number(p.nights) || 1
    const stay = nights === 1 ? 'Resting a day' : `Resting ${nights} days`
    detail = p.arrivedFrom ? `${stay}, after riding from ${String(p.arrivedFrom)}` : stay
  } else {
    detail = [p.from ? `from ${String(p.from)}` : null, p.miles ? `${String(p.miles)} mi` : null]
      .filter(Boolean)
      .join(' · ')
  }

  new mapboxgl.Popup({ closeButton: false, offset: 14 })
    .setLngLat(at)
    .setHTML(
      `<div class="ahead-pop"><strong>${String(p.to)}</strong>` +
      `<span class="ahead-when">${when}</span>` +
      (detail ? `<span class="ahead-detail">${detail}</span>` : '') +
      `</div>`,
    )
    .addTo(map)
}

/** "2026-08-10" rendered as "Mon 10 Aug", without shifting into another day. */
function formatDay(date: string): string {
  const d = new Date(`${date}T12:00:00Z`)
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(d)
}

function duration(seconds: number): string {
  // Round to minutes first and then split, or 23h 59m 59s renders as "23h 60m".
  const totalMinutes = Math.round(seconds / 60)
  const h = Math.floor(totalMinutes / 60)
  const m = totalMinutes % 60
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}

const EMPTY_LINE: GeoJSON.Feature<GeoJSON.LineString> = {
  type: 'Feature',
  properties: {},
  geometry: { type: 'LineString', coordinates: [] },
}

const MILES_PER_KM = 0.621371
const FEET_PER_METRE = 3.28084

function miles(km: number): string {
  return (km * MILES_PER_KM).toLocaleString(undefined, { maximumFractionDigits: 1 })
}

function feet(metres: number): string {
  return Math.round(metres * FEET_PER_METRE).toLocaleString()
}

function timeAgo(iso: string): string {
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (seconds < 60) return `${Math.floor(seconds)}s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86400)}d ago`
}

function freshness(iso: string): 'live' | 'stale' | 'offline' {
  const age = Date.now() - new Date(iso).getTime()
  if (age > VERY_STALE_MS) return 'offline'
  if (age > STALE_MS) return 'stale'
  return 'live'
}

interface Props {
  emailPref: 'daily' | 'none'
}

export default function TrackMap({ emailPref }: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<mapboxgl.Map | null>(null)
  const markerRef = useRef<mapboxgl.Marker | null>(null)
  const hasCenteredRef = useRef(false)

  const [mapReady, setMapReady] = useState(false)
  const [stages, setStages] = useState<[number, number][][]>([])
  const [mapError, setMapError] = useState<string | null>(null)
  const [feed, setFeed] = useState<Feed | null>(null)
  // Held across polls and refetched only when the feed says it has changed.
  const [history, setHistory] = useState<History | null>(null)
  // The version already held, in a ref so the polling effect can read it
  // without restarting itself every time the history changes.
  const historyRef = useRef<string | null>(null)
  const [status, setStatus] = useState<Status>('loading')
  const failuresRef = useRef(0)
  // Read by the scheduler, which is set up once and must not close over stale
  // render state.
  const lastFixRef = useRef<number | null>(null)
  // On a phone the panel covers a third of the map, so it starts collapsed
  // there and open on the roomier desktop layout.
  const [expanded, setExpanded] = useState(() => window.innerWidth > 600)
  // Owners can look at their own test phone instead of the live rider. The
  // choice survives reloads so a debugging session is not lost on refresh, and
  // production is always the default for everyone else.
  // The panel swaps between views instead of stacking sections, so it stays the
  // same height however much detail is nested inside it.
  const [view, setView] = useState<PanelView>('main')
  // Mirrored in state rather than read from the prop, so the row disappears the
  // moment it is clicked instead of waiting for the next sign-in.
  const [subscribed, setSubscribed] = useState(emailPref === 'daily')
  const [subscribing, setSubscribing] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [selectedDay, setSelectedDay] = useState<string | null>(null)
  // Read inside a map click handler, which is registered once and would
  // otherwise capture the first render's state forever.
  const daysRef = useRef<DaySummary[]>([])
  useEffect(() => {
    if (!toast) return
    const id = setTimeout(() => setToast(null), TOAST_MS)
    return () => clearTimeout(id)
  }, [toast])

  // Re-renders the "x minutes ago" label without refetching.
  const [, setTick] = useState(0)
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), CLOCK_MS)
    return () => clearInterval(id)
  }, [])

  // --- Poll the feed ---
  useEffect(() => {
    let cancelled = false
    let timer: number | undefined

    async function load() {
      try {
        const res = await fetch('/api/track')
        if (cancelled) return
        if (res.status === 401 || res.status === 403) {
          setStatus('denied')
          return
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = (await res.json()) as Feed
        if (cancelled) return
        failuresRef.current = 0
        lastFixRef.current = data.latest ? new Date(data.latest.tst).getTime() : null
        setFeed(data)
        setStatus('ok')

        // Once a session, and again the morning a day is added to it.
        if (data.historyVersion !== 'empty' && data.historyVersion !== historyRef.current) {
          const stamp = data.historyVersion
          const res = await fetch('/api/track/history')
          if (cancelled || !res.ok) return
          const loaded = (await res.json()) as History
          if (cancelled) return
          historyRef.current = stamp
          setHistory(loaded)
        }
      } catch (error) {
        if (cancelled) return
        console.error('track feed request failed', error)
        failuresRef.current += 1
        // The database sleeps when idle, so a lone failure is usually just a
        // cold start. Only report trouble once it persists.
        if (failuresRef.current >= 2) setStatus('error')
      }
    }

    /**
     * Reschedules after each response rather than on a fixed interval, so the
     * gap can reflect what is actually happening: nothing at all while the tab
     * is hidden, and a slow trickle once he has stopped riding.
     */
    function schedule() {
      window.clearTimeout(timer)
      if (document.hidden) return

      const last = lastFixRef.current
      const stale = last !== null && Date.now() - last > STALE_MS
      timer = window.setTimeout(run, stale ? IDLE_POLL_MS : POLL_MS)
    }

    async function run() {
      await load()
      if (!cancelled) schedule()
    }

    function onVisibility() {
      // Coming back to a hidden tab should show current data immediately.
      if (document.hidden) window.clearTimeout(timer)
      else void run()
    }

    void run()
    window.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', onVisibility)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      window.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', onVisibility)
    }
  }, [])

  // --- Map setup (once) ---
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return

    // Mapbox throws outright when WebGL is unavailable — blocked by a browser
    // setting, an extension, or old hardware. Uncaught, that takes the whole
    // React tree down and the visitor gets a blank page with no explanation.
    let map: mapboxgl.Map
    try {
      map = new mapboxgl.Map({
        container: containerRef.current,
        style: 'mapbox://styles/mapbox/satellite-streets-v12',
        projection: 'globe',
        center: [20, 41],
        zoom: 2.5,
      })
    } catch (error) {
      console.error('map failed to initialise', error)
      setMapError(
        error instanceof Error ? error.message : 'This browser could not display the map.',
      )
      return
    }
    mapRef.current = map

    map.on('error', (e) => console.error('mapbox error', e.error ?? e))

    map.on('load', async () => {
      map.setFog({
        color: 'rgb(20, 20, 30)',
        'high-color': 'rgb(10, 10, 20)',
        'horizon-blend': 0.08,
        'space-color': 'rgb(5, 5, 15)',
        'star-intensity': 0.4,
      })

      // The road ahead, taken from the stage files rather than fetched a day at
      // a time. Loaded here so one unreachable file cannot stop the live trail
      // drawing, which is the half people came for.
      void Promise.all(
        STAGE_URLS.map((url) =>
          fetch(url)
            .then((r) => r.json() as Promise<GeoJSON.FeatureCollection>)
            .catch((): GeoJSON.FeatureCollection => ({ type: 'FeatureCollection', features: [] })),
        ),
      ).then((files) => {
        setStages(
          files
            .map((f) =>
              (f.features ?? [])
                .filter((ft) => ft.geometry?.type === 'LineString')
                .flatMap((ft) => (ft.geometry as GeoJSON.LineString).coordinates as [number, number][]),
            )
            .filter((line) => line.length > 1),
        )
      })

      // The fortnight ahead, drawn first so everything real sits on top of it.
      // Two layers rather than one: a routed day is a road and says so with a
      // solid line, an unrouted day is two towns and a guess, and drawing them
      // alike would claim to know a road nobody has looked up.
      map.addSource('ahead', { type: 'geojson', data: EMPTY_LINE })
      map.addLayer({
        id: 'ahead-line',
        type: 'line',
        source: 'ahead',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': AHEAD_RED, 'line-width': 4.5, 'line-opacity': 0.7 },
      })
      // Invisible and wide, purely so the thin lines above can be clicked at
      // all. Drawn from the same source, so it is always exactly under them.
      map.addLayer({
        id: 'ahead-hit',
        type: 'line',
        source: 'ahead',
        paint: { 'line-color': AHEAD_RED, 'line-width': 22, 'line-opacity': 0 },
      })
      map.on('click', 'ahead-hit', (e) => {
        // The road runs under its own destination, so a click on the circle
        // lands on both and opened two cards saying nearly the same thing. The
        // marker is the more specific answer, so it wins and this stands down.
        const onMarker = map.queryRenderedFeatures(e.point, { layers: ['ahead-stop-markers'] })
        if (onMarker.length > 0) return
        const f = e.features?.[0]
        if (f) aheadPopup(map, [e.lngLat.lng, e.lngLat.lat], f.properties ?? {})
      })
      map.on('mouseenter', 'ahead-hit', () => {
        map.getCanvas().style.cursor = 'pointer'
      })
      map.on('mouseleave', 'ahead-hit', () => {
        map.getCanvas().style.cursor = ''
      })

      map.addSource('planned', { type: 'geojson', data: EMPTY_LINE })
      map.addLayer({
        id: 'planned-line',
        type: 'line',
        source: 'planned',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#ffffff',
          'line-width': 3,
          'line-opacity': 0.32,
          'line-dasharray': [1.5, 2],
        },
      })

      // Where he has actually been — both the tracked riding and the days
      // reconstructed from before the tracker existed. One source rather than
      // two, so the glow, the casing and the blue are described once and the
      // whole of it looks like one journey, which is what it is.
      map.addSource('trail', { type: 'geojson', data: EMPTY_POINTS })
      map.addLayer({
        id: 'trail-glow',
        type: 'line',
        source: 'trail',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': LIVE_BLUE, 'line-width': 18, 'line-opacity': 0.18, 'line-blur': 5 },
      })
      // A casing keeps the blue legible over dark forest and pale rock alike.
      map.addLayer({
        id: 'trail-casing',
        type: 'line',
        source: 'trail',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': 8.5, 'line-opacity': 0.85 },
      })
      map.addLayer({
        id: 'trail-line',
        type: 'line',
        source: 'trail',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': LIVE_BLUE, 'line-width': 5 },
      })

      // Where he is heading, one marker per night. Hollow, so they read as
      // somewhere he has not been yet rather than somewhere he has.
      map.addSource('ahead-stops', { type: 'geojson', data: EMPTY_POINTS })
      map.addLayer({
        id: 'ahead-stop-markers',
        type: 'circle',
        source: 'ahead-stops',
        minzoom: MARKERS_FROM,
        paint: {
          'circle-radius': 6,
          'circle-color': 'rgba(10,10,15,0.85)',
          'circle-stroke-width': 2.5,
          'circle-stroke-color': AHEAD_RED,
          'circle-opacity': markerFade,
          'circle-stroke-opacity': markerFade,
        },
      })

      // Where each day ended. Added above the trail so they stay clickable.
      map.addSource('days', { type: 'geojson', data: EMPTY_POINTS })
      map.addLayer({
        id: 'day-markers',
        type: 'circle',
        source: 'days',
        minzoom: MARKERS_FROM,
        paint: {
          'circle-radius': 6,
          'circle-color': '#ffffff',
          'circle-stroke-width': 3,
          'circle-stroke-color': LIVE_BLUE,
          'circle-opacity': markerFade,
          'circle-stroke-opacity': markerFade,
        },
      })

      // Same gesture as a past stop, because it answers the same question —
      // what is this place. A popup rather than the day panel: there are no
      // rollups for a night he has not spent yet, so there is nothing for that
      // panel to show.
      map.on('click', 'ahead-stop-markers', (e) => {
        const f = e.features?.[0]
        if (!f) return
        aheadPopup(map, (f.geometry as GeoJSON.Point).coordinates as [number, number], f.properties ?? {})
      })
      map.on('mouseenter', 'ahead-stop-markers', () => {
        map.getCanvas().style.cursor = 'pointer'
      })
      map.on('mouseleave', 'ahead-stop-markers', () => {
        map.getCanvas().style.cursor = ''
      })

      map.on('click', 'day-markers', (e) => {
        const date = e.features?.[0]?.properties?.date
        if (typeof date !== 'string') return
        const day = daysRef.current.find((d) => d.date === date)
        if (!day) return
        setSelectedDay(date)
        setView('day')
        setExpanded(true)
        map.flyTo({ center: day.end, zoom: 10, duration: 900 })
      })
      map.on('mouseenter', 'day-markers', () => {
        map.getCanvas().style.cursor = 'pointer'
      })
      map.on('mouseleave', 'day-markers', () => {
        map.getCanvas().style.cursor = ''
      })

      setMapReady(true)
    })

    return () => {
      markerRef.current?.remove()
      markerRef.current = null
      mapRef.current?.remove()
      mapRef.current = null
    }
  }, [])

  // --- Push feed data onto the map ---
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady || !feed) return

    const trail = map.getSource('trail') as mapboxgl.GeoJSONSource | undefined
    const line = (coords: [number, number][]): GeoJSON.Feature[] =>
      coords.length > 1
        ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } }]
        : []
    trail?.setData({
      type: 'FeatureCollection',
      features: [
        // Separate features rather than one array: the reconstructed days end
        // where the tracker begins, and joining them would draw a straight line
        // across whatever sits between.
        ...line(history?.backfillTrail ?? []),
        // And the recorded route in legs: a ferry or a flight has no fixes on
        // it, and joined up it is a straight line across the Caspian.
        ...trailLegs(history?.trail ?? [], history?.breaks ?? [], feed.trail).flatMap(line),
      ],
    })

    // One line for the road ahead, a segment per night: his own road where he
    // has changed a day, the plan's road cut between towns everywhere else.
    // Nothing behind him — he is not going to Venice any more, and the plan's
    // road through it has no business still being drawn.
    const ahead = map.getSource('ahead') as mapboxgl.GeoJSONSource | undefined
    const aheadDays = history?.upcoming ?? []
    ahead?.setData({
      type: 'FeatureCollection',
      features: aheadSegments(
        stages,
        feed.latest ? [feed.latest.lon, feed.latest.lat] : null,
        aheadDays,
      ),
    })

    const aheadStops = map.getSource('ahead-stops') as mapboxgl.GeoJSONSource | undefined
    aheadStops?.setData({
      type: 'FeatureCollection',
      features: aheadDays.map((d, i) => ({
        type: 'Feature' as const,
        properties: {
          date: d.date, to: d.to, from: d.from, miles: d.miles, kind: d.kind,
          ...restDetail(aheadDays, i),
        },
        geometry: { type: 'Point' as const, coordinates: d.destination },
      })),
    })

    const planned = map.getSource('planned') as mapboxgl.GeoJSONSource | undefined
    planned?.setData({
      ...EMPTY_LINE,
      geometry: { type: 'LineString', coordinates: feed.plannedRoute ?? [] },
    })

    // Finished days from the history, today from the live feed.
    const days = [...(history?.days ?? []), ...(feed.today ? [feed.today] : [])]
    daysRef.current = days
    const daySource = map.getSource('days') as mapboxgl.GeoJSONSource | undefined
    daySource?.setData({
      type: 'FeatureCollection',
      features: days.map((d) => ({
        type: 'Feature',
        properties: { date: d.date, reconstructed: d.reconstructed },
        geometry: { type: 'Point', coordinates: d.end },
      })),
    })

    if (!feed.latest) return
    const position: [number, number] = [feed.latest.lon, feed.latest.lat]

    if (!markerRef.current) {
      const el = document.createElement('div')
      el.className = 'track-marker'
      el.innerHTML = '<span class="track-marker-pulse"></span><span class="track-marker-dot"></span>'
      markerRef.current = new mapboxgl.Marker({ element: el }).setLngLat(position).addTo(map)
    } else {
      markerRef.current.setLngLat(position)
    }

    // Only take the camera on the first fix; after that the view is the user's.
    if (!hasCenteredRef.current) {
      hasCenteredRef.current = true
      map.flyTo({ center: position, zoom: 9, duration: 2000 })
    }
    // history is a dependency as much as feed is: it arrives a moment after the
    // first poll, and without it here the route behind him would stay invisible
    // until the next one thirty seconds later.
  }, [feed, history, stages, mapReady])

  function recenter() {
    const map = mapRef.current
    if (!map || !feed?.latest) return
    map.flyTo({ center: [feed.latest.lon, feed.latest.lat], zoom: 13.5, duration: 1200 })
  }

  const latest = feed?.latest ?? null
  const profileAlts = feed?.profileToday.map((p) => p.alt) ?? []
  const profileHigh = profileAlts.length ? Math.max(...profileAlts) : null
  const profileLow = profileAlts.length ? Math.min(...profileAlts) : null

  // Every condition resolves to one status line, so the panel keeps its shape
  // and "something is off" always reads the same way. The distinction that
  // matters to a viewer is why there is no position, not which layer failed.
  const resting =
    latest && feed
      ? restingLabel({
          isLive: freshness(latest.tst) === 'live',
          isDay: feed.local?.weather?.isDay,
          sunriseUtc: feed.local?.sunriseUtc,
          sunsetUtc: feed.local?.sunsetUtc,
          distanceTodayKm: feed.distanceTodayKm ?? 0,
          leg: feed.leg,
        })
      : null

  const indicator: { tone: 'live' | 'stale' | 'offline'; label: string; note: string | null } =
    status === 'denied'
      ? {
          tone: 'offline',
          label: 'Access removed',
          note: 'Your access was revoked. Reload to sign in again.',
        }
      : status === 'error'
        ? {
            tone: 'offline',
            label: 'No connection',
            note: 'Cannot reach the tracker. Retrying every 30 seconds.',
          }
        : status === 'loading'
          ? { tone: 'stale', label: 'Connecting', note: null }
          : !latest
            ? {
                tone: 'stale',
                label: 'No location shared',
                note: 'Nothing has arrived from the phone yet.',
              }
            : freshness(latest.tst) === 'live'
              ? { tone: 'live', label: 'Live', note: null }
              : // No note: the Time row already carries the local clock, and
                // repeating it directly above is just the same fact twice.
                resting
                ? { tone: 'stale', label: resting, note: null }
                : freshness(latest.tst) === 'stale'
                  ? { tone: 'stale', label: 'No recent fix', note: null }
                  : { tone: 'offline', label: 'Not sharing location', note: null }

  return (
    <div className="track">
      <div ref={containerRef} className="track-map" />

      {toast && (
        <div className="track-toast" role="status">
          {toast}
        </div>
      )}

      <div className="track-panel">
        {mapError && <p className="track-panel-detail">Map unavailable — {mapError}</p>}

        <button
          type="button"
          className="track-status"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-label={expanded ? 'Hide details' : 'Show details'}
        >
          <span className={`track-dot track-dot-${indicator.tone}`} />
          <span className="track-status-label">{indicator.label}</span>
          {/* Always rendered so the chevron stays pinned right either way. */}
          <span className="track-status-age">{latest ? timeAgo(latest.tst) : ''}</span>
          <svg
            className={`track-chevron${expanded ? ' open' : ''}`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
          >
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>

        {indicator.note && <p className="track-panel-note">{indicator.note}</p>}

        {/* Only rendered when the matcher is confident. No leg means no honest
            destination to name, and a gap beats a guess. */}
        {expanded && view === 'main' && feed?.leg && (
          <div className="track-leg">
            <p className="track-leg-route">
              {feed.leg.kind === 'rest'
                ? `Rest day in ${feed.leg.to}`
                : `${feed.leg.from ?? '?'} → ${feed.leg.to}`}
            </p>
            <p className="track-leg-meta">
              {feed.leg.kind === 'ride' && feed.leg.plannedMiles !== null && (
                <span>{feed.leg.plannedMiles} mi planned</span>
              )}
              {feed.leg.kind === 'ride' && (
                <span>
                  {miles(feed.leg.roadRemainingKm ?? feed.leg.distanceToDestinationKm)} mi to go
                </span>
              )}
              {feed.leg.daysFromSchedule !== 0 && (
                <span className="track-leg-drift">
                  {Math.abs(feed.leg.daysFromSchedule)}d{' '}
                  {feed.leg.daysFromSchedule < 0 ? 'behind' : 'ahead'}
                </span>
              )}
            </p>
          </div>
        )}

        {expanded && view === 'main' && latest && (
          <>
            <dl className="track-stats">
              {latest.vel !== null && (
                <div>
                  <dt>Speed</dt>
                  <dd>{Math.round(latest.vel * MILES_PER_KM)} mph</dd>
                </div>
              )}
              <div title={feed?.timezone ? `Day boundary: ${feed.timezone}` : undefined}>
                <dt>Today</dt>
                <dd>{miles(feed?.distanceTodayKm ?? 0)} mi</dd>
              </div>
              {/* Everything ridden since Lisbon, measured and reconstructed
                  together. The split stays in the tooltip rather than a row.
                  The feed's distance already includes the reconstructed days —
                  they are rolled up with the rest — so adding backfillKm to it
                  counted Lisbon to Ponte de Lima twice, 265 miles too many. */}
              <div
                title={
                  (history?.backfillKm ?? 0) > 0
                    ? `${miles(Math.max(0, (feed?.distanceKm ?? 0) - (history?.backfillKm ?? 0)))} mi tracked, ${miles(history?.backfillKm ?? 0)} mi reconstructed from before the tracker existed`
                    : undefined
                }
              >
                <dt>Total</dt>
                <dd>{miles(feed?.distanceKm ?? 0)} mi</dd>
              </div>
            </dl>

            {/* Opens a replacement view rather than growing the panel, which on
                a phone would push it past the height of the screen. */}
            <button
              type="button"
              className="track-nav-row"
              onClick={() => setView('elevation')}
            >
              <span className="track-nav-label">Elevation</span>
              <span className="track-nav-value">
                {latest.alt === null ? '—' : `${feet(latest.alt)} ft`}
              </span>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path d="M9 18l6-6-6-6" />
              </svg>
            </button>

            {feed?.timezone && (
              <button
                type="button"
                className="track-nav-row"
                onClick={() => setView('time')}
              >
                <span className="track-nav-label">Time</span>
                <span className="track-nav-value">{timeIn(feed.timezone)}</span>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M9 18l6-6-6-6" />
                </svg>
              </button>
            )}

            {/* Only offered when the lookup actually returned something. */}
            {feed?.local?.weather && (
              <button
                type="button"
                className="track-nav-row"
                onClick={() => setView('weather')}
              >
                <span className="track-nav-label">Weather</span>
                <span className="track-nav-value">
                  {fahrenheit(feed.local.weather.temperatureC)}
                </span>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M9 18l6-6-6-6" />
                </svg>
              </button>
            )}

            <button
              type="button"
              className="track-nav-row"
              onClick={() => setView('device')}
            >
              <span className="track-nav-label">Device</span>
              <span className="track-nav-value">
                {latest.acc === null ? '—' : `±${feet(latest.acc)} ft`}
              </span>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path d="M9 18l6-6-6-6" />
              </svg>
            </button>

            <button className="track-recenter" onClick={recenter}>
              Recenter
            </button>
          </>
        )}

        {expanded && view === 'day' && (() => {
          const day = [...(history?.days ?? []), ...(feed?.today ? [feed.today] : [])].find(
            (d) => d.date === selectedDay,
          )
          if (!day) {
            return (
              <>
                <div className="track-subhead">
                  <button
                    type="button"
                    className="track-back"
                    onClick={() => setView('main')}
                    aria-label="Back to stats"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <path d="M15 18l-6-6 6-6" />
                    </svg>
                  </button>
                  <span className="track-subhead-title">Day</span>
                </div>
                <p className="track-panel-note">That day is no longer in the feed.</p>
              </>
            )
          }
          return (
            <>
              <div className="track-subhead">
                <button
                  type="button"
                  className="track-back"
                  onClick={() => setView('main')}
                  aria-label="Back to stats"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <path d="M15 18l-6-6 6-6" />
                  </svg>
                </button>
                <span className="track-subhead-title">{formatDay(day.date)}</span>
                {day.reconstructed && <span className="track-test-badge">Reconstructed</span>}
              </div>

              {day.reconstructed && (
                <p className="track-panel-note">
                  Inferred from the planned route and his own account. Distances
                  are estimates and there is no elevation data.
                </p>
              )}

              <dl className="track-stats">
                <div>
                  <dt>Distance</dt>
                  <dd>{miles(day.distanceKm)} mi</dd>
                </div>
                <div title="First fix to last fix, including stops">
                  <dt>Elapsed</dt>
                  <dd>{duration(day.elapsedSeconds)}</dd>
                </div>
                {!day.reconstructed && (
                  <div>
                    <dt>Elevation gain</dt>
                    <dd>{feet(day.gainM)} ft</dd>
                  </div>
                )}
                {!day.reconstructed && (
                <div>
                  <dt>Net</dt>
                  <dd>
                    {day.netM == null
                      ? '—'
                      : `${day.netM >= 0 ? '+' : '−'}${feet(Math.abs(day.netM))} ft`}
                  </dd>
                </div>
                )}
                {!day.reconstructed && (
                  <div>
                    <dt>High</dt>
                    <dd>{day.highM == null ? '—' : `${feet(day.highM)} ft`}</dd>
                  </div>
                )}
                {!day.reconstructed && (
                  <div>
                    <dt>Low</dt>
                    <dd>{day.lowM == null ? '—' : `${feet(day.lowM)} ft`}</dd>
                  </div>
                )}
                <div>
                  <dt>Fixes</dt>
                  <dd>{day.fixes.toLocaleString()}</dd>
                </div>
              </dl>
            </>
          )
        })()}

        {expanded && view === 'time' && (
          <>
            <div className="track-subhead">
              <button
                type="button"
                className="track-back"
                onClick={() => setView('main')}
                aria-label="Back to stats"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M15 18l-6-6 6-6" />
                </svg>
              </button>
              <span className="track-subhead-title">Time</span>
            </div>

            <dl className="track-stats">
              <div>
                <dt>Local time</dt>
                <dd>{feed?.timezone ? timeIn(feed.timezone) : '—'}</dd>
              </div>
              <div>
                <dt>Date</dt>
                <dd>{feed?.timezone ? dateIn(feed.timezone) : '—'}</dd>
              </div>
              <div title="Timezone taken from his coordinates, not the server">
                <dt>Timezone</dt>
                <dd>{feed?.timezone?.split('/').pop()?.replace(/_/g, ' ') ?? '—'}</dd>
              </div>
              <div>
                <dt>Sunrise</dt>
                <dd>
                  {feed?.local?.sunriseUtc && feed.timezone
                    ? timeIn(feed.timezone, new Date(feed.local.sunriseUtc))
                    : '—'}
                </dd>
              </div>
              <div>
                <dt>Sunset</dt>
                <dd>
                  {feed?.local?.sunsetUtc && feed.timezone
                    ? timeIn(feed.timezone, new Date(feed.local.sunsetUtc))
                    : '—'}
                </dd>
              </div>
              {(() => {
                const left = daylight(
                  feed?.local?.sunriseUtc ?? null,
                  feed?.local?.sunsetUtc ?? null,
                )
                return left ? (
                  <div>
                    <dt>{left.label}</dt>
                    <dd>{left.value}</dd>
                  </div>
                ) : null
              })()}
            </dl>
          </>
        )}

        {expanded && view === 'weather' && (
          <>
            <div className="track-subhead">
              <button
                type="button"
                className="track-back"
                onClick={() => setView('main')}
                aria-label="Back to stats"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M15 18l-6-6 6-6" />
                </svg>
              </button>
              <span className="track-subhead-title">Weather</span>
            </div>

            {feed?.local?.weather ? (
              (() => {
                const w = feed.local.weather
                return (
                  <dl className="track-stats">
                    <div>
                      <dt>Conditions</dt>
                      <dd>{weatherDescription(w.code)}</dd>
                    </div>
                    <div>
                      <dt>Temperature</dt>
                      <dd>{fahrenheit(w.temperatureC)}</dd>
                    </div>
                    {w.feelsLikeC !== null && (
                      <div title="Apparent temperature, allowing for humidity and wind">
                        <dt>Feels like</dt>
                        <dd>{fahrenheit(w.feelsLikeC)}</dd>
                      </div>
                    )}
                    {w.highC !== null && w.lowC !== null && (
                      <div>
                        <dt>High / low</dt>
                        <dd>{fahrenheit(w.highC)} / {fahrenheit(w.lowC)}</dd>
                      </div>
                    )}
                    <div title="The direction the wind is blowing from">
                      <dt>Wind</dt>
                      <dd>{mph(w.windKph)} from {compass(w.windDirection)}</dd>
                    </div>
                    {w.rainChance !== null && (
                      <div title="Chance of precipitation today">
                        <dt>Rain chance</dt>
                        <dd>{Math.round(w.rainChance)}%</dd>
                      </div>
                    )}
                    {w.precipitationMm !== null && w.precipitationMm > 0 && (
                      <div title="Fallen in the last hour">
                        <dt>Rain now</dt>
                        <dd>{w.precipitationMm.toFixed(1)} mm</dd>
                      </div>
                    )}
                    {w.uvIndex !== null && w.isDay !== false && (
                      <div title="Worth knowing on a long day in the sun">
                        <dt>UV index</dt>
                        <dd>{w.uvIndex.toFixed(1)}</dd>
                      </div>
                    )}
                  </dl>
                )
              })()
            ) : (
              <p className="track-panel-note">Weather is unavailable right now.</p>
            )}
          </>
        )}

        {expanded && view === 'device' && (
          <>
            <div className="track-subhead">
              <button
                type="button"
                className="track-back"
                onClick={() => setView('main')}
                aria-label="Back to stats"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M15 18l-6-6 6-6" />
                </svg>
              </button>
              <span className="track-subhead-title">Device</span>
            </div>

            <dl className="track-stats">
              <div>
                <dt>Position</dt>
                <dd>
                  {latest ? `${latest.lat.toFixed(5)}, ${latest.lon.toFixed(5)}` : '—'}
                </dd>
              </div>
              <div>
                <dt>Accuracy</dt>
                <dd>{latest?.acc == null ? '—' : `±${feet(latest.acc)} ft`}</dd>
              </div>
              <div>
                <dt>Phone battery</dt>
                <dd>{latest?.batt == null ? '—' : `${latest.batt}%`}</dd>
              </div>
              <div title="Fixes recorded so far today">
                <dt>Fixes today</dt>
                <dd>{(feed?.countToday ?? 0).toLocaleString()}</dd>
              </div>
              <div title="Every measured fix since tracking began">
                <dt>Fixes all time</dt>
                <dd>{(feed?.count ?? 0).toLocaleString()}</dd>
              </div>
            </dl>
          </>
        )}

        {expanded && view === 'elevation' && (
          <>
            <div className="track-subhead">
              <button
                type="button"
                className="track-back"
                onClick={() => setView('main')}
                aria-label="Back to stats"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M15 18l-6-6 6-6" />
                </svg>
              </button>
              <span className="track-subhead-title">Elevation</span>
            </div>

            <ElevationChart points={feed?.profileToday ?? []} />

            <dl className="track-stats">
              <div>
                <dt>Current</dt>
                <dd>{latest?.alt == null ? '—' : `${feet(latest.alt)} ft`}</dd>
              </div>
              <div title="Highest point of today's ride">
                <dt>High today</dt>
                <dd>{profileHigh === null ? '—' : `${feet(profileHigh)} ft`}</dd>
              </div>
              <div title="Lowest point of today's ride">
                <dt>Low today</dt>
                <dd>{profileLow === null ? '—' : `${feet(profileLow)} ft`}</dd>
              </div>
              <div title="Total climbing today, ignoring GPS wobble">
                <dt>Gain today</dt>
                <dd>{feet(feed?.elevationGainM ?? 0)} ft</dd>
              </div>
              <div title="Height now versus the start of his local day">
                <dt>Net today</dt>
                <dd>
                  {feed?.netTodayM == null
                    ? '—'
                    : `${feed.netTodayM >= 0 ? '+' : '−'}${feet(Math.abs(feed.netTodayM))} ft`}
                </dd>
              </div>
            </dl>
          </>
        )}

        {/* Only shown to people who have opted out. Most of them are viewers
            who never see the sharing page, so without this the unsubscribe
            page's promise that they can turn the emails back on is false. */}
        {expanded && view === 'main' && !subscribed && (
          <button
            type="button"
            className="track-subscribe"
            disabled={subscribing}
            onClick={() => {
              setSubscribing(true)
              fetch('/api/email-pref', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ pref: 'daily' }),
              })
                .then((res) => {
                  if (!res.ok) throw new Error(`HTTP ${res.status}`)
                  setSubscribed(true)
                  setToast("You're subscribed to Project 7 emails")
                })
                .catch(() => setToast('That did not save — try again in a moment'))
                .finally(() => setSubscribing(false))
            }}
          >
            {subscribing ? 'Turning on…' : 'Email me when John sets off'}
          </button>
        )}

      </div>
    </div>
  )
}
