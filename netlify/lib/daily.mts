import tzLookup from 'tz-lookup'
import itinerary from '../../src/data/itinerary.json'
import stageFinishes from '../../src/data/stage-finishes.json'
import { db, ensureSchema } from './db.mts'
import { factFor } from './fact.mts'
import { buildDailyEmail } from './email.mts'
import { countryAt } from './country.mts'
import { currentLeg } from './itinerary.mts'
import { lineForEmail, loadRoute } from './route.mts'
import { GAP_M } from './rollups.mts'
import { mailerConfigured, sendBatch, unsubscribeUrl } from './mailer.mts'
import type { OutgoingEmail } from './mailer.mts'

/**
 * Decides whether this is a morning to write to people, and writes if so.
 *
 * The bar is deliberately high. An email that lands when John is asleep, or
 * pointing at a live map with nothing moving on it, teaches people to ignore
 * the next one — and there are three hundred more of those to come. Every gate
 * below exists to make the mail worth opening rather than merely regular.
 */

const SITE = 'https://project7.bike'

/**
 * Earliest and latest hour, rider-local, at which a morning email may go out.
 *
 * Overridable by environment so the window can be shifted without a deploy —
 * the right hour is a judgement about when people read mail, not a constant,
 * and it may want changing once there is evidence about when they open it.
 */
function sendWindow(): { from: number; until: number } {
  const read = (name: string, fallback: number) => {
    const value = Number(process.env[name])
    return Number.isInteger(value) && value >= 0 && value <= 23 ? value : fallback
  }
  return { from: read('EMAIL_SEND_FROM_HOUR', 6), until: read('EMAIL_SEND_UNTIL_HOUR', 11) }
}

/** He counts as out on the road once he has covered this much today. */
const MIN_MOVING_KM = 3

/**
 * How recent his last fix must be.
 *
 * The whole promise of the email is "click and watch him move". A fix from two
 * hours ago means the phone is in a pannier with no signal, and the map would
 * open on a stationary dot.
 */
const MAX_FIX_AGE_MINUTES = 45

const KM_PER_MILE = 1.609344

/**
 * Hours of slack either side of the window when guessing from the plan.
 *
 * The guess uses where the itinerary says he should be, which can be a few
 * hundred kilometres from where he is. Timezones are wide, but the slack means
 * being wrong about the zone still cannot skip a morning.
 */
const GUESS_SLACK_HOURS = 2

interface DayRecord {
  day: number
  date: string
  kind: string
  from: string | null
  to: string | null
  miles: number | null
  fromCoords: [number, number] | null
  toCoords: [number, number] | null
}

export interface DailyOutcome {
  /** True when mail was actually handed to Resend. */
  sent: boolean
  /** Why nothing was sent, in words meant for a log line. */
  reason: string
  localDate?: string
  localHour?: number
  timezone?: string
  subject?: string
  recipients?: string[]
  failed?: { to: string; error: string }[]
  /** Resend ids, so a send can be looked up on their Emails page. */
  messageIds?: string[]
  /** Set on a dry run so the message can be looked at without sending it. */
  preview?: { subject: string; html: string; text: string }
}

export interface DailyOptions {
  /** Work out everything, render the mail, then stop short of sending. */
  dryRun?: boolean
  /** Ignore the clock, the movement gate and the already-sent record. */
  force?: boolean
  /** Send to this one address instead of the subscriber list. */
  onlyTo?: string
  /**
   * Send today's email to the whole list now, because an owner said so.
   *
   * The schedule can only ever decide *not* to send: every gate it applies is a
   * reason to stay quiet, and once the window has passed there is no way back.
   * A morning it skipped for a good reason at 7am — he had not set off yet — is
   * still a morning worth writing about at two in the afternoon, and until this
   * existed the only way to recover one was to wait for the next.
   *
   * So this is deliberately not another gate to satisfy. It is a person who has
   * looked at the map answering the movement and clock questions themselves,
   * and it records the day as sent so the schedule does not send it again.
   *
   * It does not, however, send a day that is already on record: this is reached
   * by opening a URL, and reloading one is not a decision to mail fifteen
   * people a second copy. Pair it with `force` to say that it is.
   */
  broadcast?: boolean
  origin?: string
}

function dayRecords(): DayRecord[] {
  return itinerary.days as DayRecord[]
}

function localNow(lat: number, lon: number): { zone: string; date: string; hour: number } {
  let zone: string
  try {
    zone = tzLookup(lat, lon)
  } catch {
    zone = 'UTC'
  }
  const now = new Date()
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(now)
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      hour: '2-digit',
      hour12: false,
    }).format(now),
  )
  return { zone, date, hour }
}

/**
 * The rider's local hour guessed from the plan, without touching the database.
 *
 * Nearly every run of this function happens while he is asleep or already off
 * the bike, and the only thing it needs in order to stop is the time where he
 * is — which needs his position, which used to mean a query. Waking a database
 * that bills by the hour, every half hour, to learn that it is the middle of
 * the night, was most of what this feature cost to run.
 *
 * The itinerary is compiled into the bundle, so it answers for free. Returns
 * null when the plan says nothing about today, which falls through to the real
 * check rather than guessing.
 */
function plannedLocalHour(): number | null {
  const utcDate = new Date().toISOString().slice(0, 10)
  const planned = dayRecords().find((d) => d.date === utcDate)
  const coords = planned?.toCoords ?? planned?.fromCoords
  if (!coords) return null

  try {
    return Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: tzLookup(coords[1], coords[0]),
        hour: '2-digit',
        hour12: false,
      }).format(new Date()),
    )
  } catch {
    return null
  }
}

function testDevices(): string[] {
  return (process.env.TRACK_TEST_DEVICES ?? '')
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean)
}

export async function runDailyEmail(options: DailyOptions = {}): Promise<DailyOutcome> {
  const { dryRun = false, force = false, broadcast = false, onlyTo, origin = SITE } = options

  // A broadcast overrules exactly what force overrules: the clock, the fix
  // age, the movement, and the record of having already sent. Deriving that
  // here rather than at the call site keeps a caller that passes broadcast on
  // its own from getting a half-forced run, which is how the already-sent gate
  // came to turn away the one send that existed to overrule it.
  const ungated = force || broadcast

  const window = sendWindow()

  // Gate 0: is it even plausibly morning where he is? Answered from the
  // itinerary, so a run that stops here costs nothing at all — no connection,
  // no query, no waking a database that charges for being awake.
  if (!ungated) {
    const guess = plannedLocalHour()
    if (guess !== null && (guess < window.from - GUESS_SLACK_HOURS || guess > window.until + GUESS_SLACK_HOURS)) {
      return {
        sent: false,
        reason: `roughly ${guess}:00 along today's planned route, far enough outside the window to skip without a lookup`,
      }
    }
  }

  await ensureSchema()
  const sql = db()
  const devices = testDevices()

  const latestRows = (await sql`
    select tst, lat, lon,
           extract(epoch from (now() - tst))::float8 as age_s
    from locations
    where (device = any(${devices}::text[])) = false
      and source = 'device'
    order by tst desc
    limit 1
  `) as unknown as { tst: string; lat: number; lon: number; age_s: number }[]

  const latest = latestRows[0]
  if (!latest) return { sent: false, reason: 'no fixes recorded yet' }

  const { zone, date: today, hour } = localNow(latest.lat, latest.lon)
  const base = { localDate: today, localHour: hour, timezone: zone }

  // Gate 1: his morning, now from his actual position rather than the plan.
  if (!ungated && (hour < window.from || hour > window.until)) {
    return {
      ...base,
      sent: false,
      reason: `outside the send window — ${hour}:00 where he is, sends between ${window.from}:00 and ${window.until}:59`,
    }
  }

  // Gate 2: not already done. The claim below is what actually prevents a
  // double send; this only avoids the work when the answer is already known.
  if (!ungated) {
    const already = (await sql`
      select 1 from sent_emails where local_date = ${today}::date and kind = 'daily'
    `) as unknown as unknown[]
    if (already.length > 0) {
      return { ...base, sent: false, reason: `already sent for ${today}` }
    }
  }

  // Gate 3: he is out there now, not last night.
  const ageMinutes = latest.age_s / 60
  if (!ungated && ageMinutes > MAX_FIX_AGE_MINUTES) {
    return {
      ...base,
      sent: false,
      reason: `last fix is ${Math.round(ageMinutes)} minutes old, so the live map would open on a stationary dot`,
    }
  }

  // Gate 4: he has actually started riding today.
  const movedRows = (await sql`
    with ordered as (
      select
        tst, lat, lon,
        lag(lat) over (order by tst) as plat,
        lag(lon) over (order by tst) as plon
      from locations
      where (device = any(${devices}::text[])) = false
        and source = 'device'
        and tst >= (${today}::date::timestamp at time zone ${zone}::text)
    ),
    steps as (
      select
        tst, lat, lon,
        case when plat is null then 0 else
          2 * 6371000 * asin(least(1, sqrt(
            power(sin(radians(lat - plat) / 2), 2) +
            cos(radians(plat)) * cos(radians(lat)) *
            power(sin(radians(lon - plon) / 2), 2)
          )))
        end as step_m
      from ordered
    )
    -- Stepping off a ferry is not riding: the first fix on the far shore would
    -- otherwise count the whole crossing and pass this gate from the dock.
    select coalesce(sum(case when step_m > ${GAP_M}::float8 then 0 else step_m end), 0)::float8
      as today_m,
      -- Where he woke up, so the ride that ended there is not mistaken for
      -- the one he has just started.
      (array_agg(lat order by tst asc))[1]::float8 as start_lat,
      (array_agg(lon order by tst asc))[1]::float8 as start_lon
    from steps
  `) as unknown as { today_m: number; start_lat: number | null; start_lon: number | null }[]

  const todayKm = (movedRows[0]?.today_m ?? 0) / 1000
  if (!ungated && todayKm < MIN_MOVING_KM) {
    return {
      ...base,
      sent: false,
      reason: `only ${todayKm.toFixed(1)} km covered today, below the ${MIN_MOVING_KM} km that counts as moving`,
    }
  }

  // Gate 5: we know where he is heading. Without a matched riding leg there is
  // no destination, no planned distance and nothing to say — the schedule alone
  // is not evidence, since he can be days off it.
  // The route as it now stands, so a reroute he entered last night reaches this
  // morning's email rather than waiting for somebody to edit a file.
  const route = await loadRoute()
  const first = movedRows[0]
  const dayStart: [number, number] | null =
    first && first.start_lon !== null && first.start_lat !== null ? [first.start_lon, first.start_lat] : null
  const leg = currentLeg([latest.lon, latest.lat], today, route, dayStart)
  if (!leg || leg.kind !== 'ride' || !leg.from) {
    return {
      ...base,
      sent: false,
      reason: leg
        ? `he is on a ${leg.kind} day at ${leg.to}, not riding to somewhere`
        : 'no itinerary leg matches where he is, so his destination is unknown',
    }
  }

  // From the route as it now stands, not the plan. These two disagreed once
  // John started editing his own route: the header read "Saint-Marcellin →
  // Albertville" from the live route while the map's start pin sat on Chambéry,
  // because that is what the plan still said for the 27th. A name and a
  // coordinate for the same place have to come from the same place.
  const record = route.find((d) => d.date === leg.date)
  if (!record?.fromCoords) {
    return { ...base, sent: false, reason: `no start coordinates for the leg dated ${leg.date}` }
  }

  const dateLabel = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(new Date())

  const recipients = onlyTo
    ? [onlyTo]
    : (
        (await sql`
          select email from viewers
          where role in ('owner', 'viewer') and email_pref = 'daily'
          order by email
        `) as unknown as { email: string }[]
      ).map((r) => r.email)

  if (recipients.length === 0) {
    return { ...base, sent: false, reason: 'nobody is subscribed' }
  }

  // A lookup, not a generation: writing one takes thirteen seconds and this
  // function has thirty to send forty emails. fact-warm.mts writes them hours
  // earlier; a destination it has not reached yet simply has no line.
  const { fact, now, distance, region } = await factFor(leg.to, leg.plannedMiles)

  // Drawn on the map in the email when the day has been routed; two pins and a
  // straight line when it has not, exactly as before.
  // Where in the world this is. Most recipients have never heard of Saint-
  // Marcellin or Albertville, and a day's ride that crosses a border is worth
  // saying out loud — this route changes country seventeen times.
  const [fromCountry, toCountry] = await Promise.all([
    countryAt(record.fromCoords[1], record.fromCoords[0]),
    countryAt(leg.destination[1], leg.destination[0]),
  ])

  // The stage's own numbers, from what the tracker banked, on the one morning
  // a stage ends. Read only then, so every other morning costs nothing more.
  const milestone = milestoneFor(leg.to)
  // An entry that already states its miles (a hand-written finish) keeps its
  // own figures rather than getting a second, measured Miles row on top.
  if (milestone && !milestone.stats.some(([label]) => label === 'Miles')) {
    milestone.stats = [
      ...(await stageStats(sql, milestone.stage, today, record.day, leg.plannedMiles)),
      ...milestone.stats,
    ]
  }

  const plannedToday = route.find((d) => d.date === leg.date)?.routeCoords ?? null
  const routeLineToday = plannedToday?.length ? lineForEmail(plannedToday) : null

  const render = (to: string) =>
    buildDailyEmail({
      dayNumber: record.day,
      from: leg.from as string,
      to: leg.to,
      plannedMiles: leg.plannedMiles,
      dateLabel,
      fromCoords: record.fromCoords as [number, number],
      toCoords: leg.destination,
      milesSoFar: todayKm / KM_PER_MILE,
      fact,
      factRegion: region,
      now,
      distanceLine: distance,
      // The last town of a stage gets its own section, written by hand.
      milestone,
      // The roads he means to ride, thinned to fit inside a static-map URL.
      routeLine: routeLineToday,
      country: toCountry
        ? {
            name: toCountry.name,
            flag: toCountry.flag,
            // Only when the day actually crosses one; otherwise it reads as
            // though every ride were an international departure.
            crossingFrom:
              fromCountry && fromCountry.code !== toCountry.code
                ? { name: fromCountry.name, flag: fromCountry.flag }
                : null,
          }
        : null,
      liveUrl: `${origin}/track`,
      unsubscribeUrl: unsubscribeUrl(to, origin),
      mapboxToken: process.env.VITE_MAPBOX_TOKEN ?? process.env.MAPBOX_TOKEN ?? null,
    })

  const sample = render(recipients[0])

  if (dryRun) {
    return {
      ...base,
      sent: false,
      reason: 'dry run — everything checked out, nothing sent',
      subject: sample.subject,
      recipients,
      preview: sample,
    }
  }

  // Verifying the domain and going live are separate decisions. Without this,
  // the first real send happens the morning after a DNS record propagates,
  // which is no way to find out that forty people just got mail. A test send to
  // one owner is still allowed, because that is how the pause gets lifted with
  // any confidence.
  if (!onlyTo && process.env.EMAIL_PAUSED === '1') {
    return {
      ...base,
      sent: false,
      reason: 'EMAIL_PAUSED is set, so the broadcast is held; owner test sends still work',
      subject: sample.subject,
      recipients,
    }
  }

  if (!mailerConfigured()) {
    return {
      ...base,
      sent: false,
      reason: 'RESEND_API_KEY is not set, so delivery is not switched on yet',
      subject: sample.subject,
      recipients,
    }
  }

  // Claim the day before sending, not after. If the send half-fails, or the
  // function is killed mid-flight, the row is already there and the next run
  // will not mail everyone a second time. Sending twice is worse than not at
  // all: the first is a mistake people notice, the second they never see.
  //
  // A broadcast takes the day the same way, and for a sharper reason: it is
  // reached by opening a URL, and a URL gets reloaded, bookmarked and clicked
  // again when the first click seems not to have done anything. It did — the
  // JSON is the receipt — and three clicks put three copies of the same
  // morning in fifteen inboxes, which cannot be taken back. So the record
  // stands in the way of a repeat by default.
  //
  // Overruling it is still possible and still necessary: a day claimed by a
  // run whose send then failed would otherwise be unsendable forever. That
  // needs force as well, which is a second, deliberate thing to type.
  if (!onlyTo) {
    if (broadcast && force) {
      await sql`
        insert into sent_emails (local_date, kind, recipients, subject)
        values (${today}::date, 'daily', ${recipients.length}, ${sample.subject})
        on conflict (local_date, kind) do update set
          sent_at = now(),
          recipients = excluded.recipients,
          subject = excluded.subject
      `
    } else if (broadcast || !force) {
      const claim = (await sql`
        insert into sent_emails (local_date, kind, recipients, subject)
        values (${today}::date, 'daily', ${recipients.length}, ${sample.subject})
        on conflict (local_date, kind) do nothing
        returning local_date
      `) as unknown as unknown[]
      if (claim.length === 0) {
        return {
          ...base,
          sent: false,
          reason: broadcast
            ? `already sent for ${today} — nothing sent. Add force=1 to send it again on purpose`
            : `another run claimed ${today} first`,
        }
      }
    }
  }

  const messages: OutgoingEmail[] = recipients.map((to) => {
    const mail = render(to)
    return {
      to,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      unsubscribeUrl: unsubscribeUrl(to, origin),
    }
  })

  const result = await sendBatch(messages)

  // Resend's rejection text is the whole diagnosis — an unverified domain and a
  // malformed address fail identically otherwise — so it goes in the reason
  // rather than only in a field the admin panel does not show.
  // "Accepted" rather than "delivered", because that is all Resend can promise
  // at this point, and the difference is exactly what a silently quarantined
  // message looks like from here.
  const reason =
    result.failed.length > 0
      ? `accepted for ${result.sent} of ${recipients.length}; first failure: ${result.failed[0].error}`
      : `accepted by Resend for ${result.sent} of ${recipients.length}` +
        (result.ids.length > 0 ? ` — id ${result.ids[0]}` : '')

  return {
    ...base,
    sent: result.sent > 0,
    reason,
    subject: sample.subject,
    recipients,
    failed: result.failed,
    messageIds: result.ids,
  }
}

type Milestone = NonNullable<Parameters<typeof buildDailyEmail>[0]['milestone']>

/** The hand-written stage-finish section for a destination, if it ends one. */
export function milestoneFor(destination: string): (Milestone & { stage?: string }) | null {
  // Baku is Bakı in Azerbaijani, and a name saved from the place search may
  // carry either, so an entry lists the spellings it answers to.
  const plain = (name: string) => name.normalize('NFC').toLowerCase().trim()
  const entries = Object.entries(stageFinishes as Record<string, unknown>)
  const entry = entries.find(([name, value]) =>
    name !== '_comment' &&
    [name, ...(((value as { aliases?: string[] }).aliases) ?? [])].some((n) => plain(n) === plain(destination)),
  )?.[1]
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  // A copy: the send adds measured figures to its stats.
  const found = entry as Milestone & { stage?: string }
  return { ...found, body: [...found.body], stats: [...found.stats] }
}

type StageEntry = Milestone & {
  stage?: string
  standalone?: { dayNumber: number; dateLabel: string; country?: { name: string; flag: string } | null }
}

export interface StageOptions {
  /** The finish town, as keyed in stage-finishes.json (or one of its aliases). */
  town: string
  /** Render it and stop short of sending. */
  dryRun?: boolean
  /** Send to this one address instead of the subscriber list. */
  onlyTo?: string
  origin?: string
}

/**
 * A stage finish sent on its own, outside the morning email.
 *
 * The finish section normally rides in the email of the morning he sets off
 * for the stage's last town. Stage 1A ended on a day that email did not go
 * out, and the day after was not a ride, so the daily path has nothing to
 * attach it to: runDailyEmail stops at "not riding to somewhere" even for a
 * broadcast. This sends the same hand-written card, in the same template, to
 * the same list.
 *
 * Only entries marked `standalone` can go this way, and each stage can go to
 * the whole list exactly once: the record is claimed before sending, and there
 * is no force to overrule it. A reloaded URL is not a decision to mail
 * everyone twice, and a failed half-send is better re-sent by hand than by a
 * flag that also re-sends the successes.
 */
export async function runStageEmail(options: StageOptions): Promise<DailyOutcome> {
  const { town, dryRun = false, onlyTo, origin = SITE } = options
  const entry = milestoneFor(town) as StageEntry | null
  if (!entry) return { sent: false, reason: `no stage finish is written for "${town}"` }
  if (!entry.standalone) {
    return { sent: false, reason: `the ${town} finish is not marked standalone, so it only goes in that morning's email` }
  }
  const kind = `stage-${entry.stage ?? town.toLowerCase()}`

  await ensureSchema()
  const sql = db()

  const recipients = onlyTo
    ? [onlyTo]
    : (
        (await sql`
          select email from viewers
          where role in ('owner', 'viewer') and email_pref = 'daily'
          order by email
        `) as unknown as { email: string }[]
      ).map((r) => r.email)
  if (recipients.length === 0) return { sent: false, reason: 'nobody is subscribed' }

  const { standalone } = entry
  const render = (to: string) =>
    buildDailyEmail({
      dayNumber: standalone.dayNumber,
      from: town,
      to: town,
      plannedMiles: null,
      dateLabel: standalone.dateLabel,
      fromCoords: [0, 0],
      toCoords: [0, 0],
      milesSoFar: 0,
      fact: null,
      factRegion: null,
      now: null,
      distanceLine: null,
      routeLine: null,
      country: standalone.country ? { ...standalone.country, crossingFrom: null } : null,
      milestone: entry,
      liveUrl: `${origin}/track`,
      unsubscribeUrl: unsubscribeUrl(to, origin),
      mapboxToken: null,
      stageOnly: true,
    })

  const sample = render(recipients[0])
  const already = (await sql`
    select sent_at from sent_emails where kind = ${kind} limit 1
  `) as unknown as { sent_at: string }[]

  if (dryRun) {
    return {
      sent: false,
      reason: already[0]
        ? `dry run — note this stage already went to the list at ${already[0].sent_at}`
        : 'dry run — nothing sent',
      subject: sample.subject,
      recipients,
      preview: sample,
    }
  }

  if (!onlyTo && process.env.EMAIL_PAUSED === '1') {
    return { sent: false, reason: 'EMAIL_PAUSED is set, so the broadcast is held; owner test sends still work', subject: sample.subject, recipients }
  }
  if (!mailerConfigured()) {
    return { sent: false, reason: 'RESEND_API_KEY is not set, so delivery is not switched on yet', subject: sample.subject, recipients }
  }

  if (!onlyTo) {
    if (already[0]) {
      return { sent: false, reason: `already sent to the list at ${already[0].sent_at} — nothing sent` }
    }
    const today = new Date().toISOString().slice(0, 10)
    const claim = (await sql`
      insert into sent_emails (local_date, kind, recipients, subject)
      values (${today}::date, ${kind}, ${recipients.length}, ${sample.subject})
      on conflict (local_date, kind) do nothing
      returning local_date
    `) as unknown as unknown[]
    if (claim.length === 0) return { sent: false, reason: 'another request claimed this send first — nothing sent' }
  }

  const messages: OutgoingEmail[] = recipients.map((to) => {
    const mail = render(to)
    return { to, subject: mail.subject, html: mail.html, text: mail.text, unsubscribeUrl: unsubscribeUrl(to, origin) }
  })
  const result = await sendBatch(messages)
  const reason =
    result.failed.length > 0
      ? `accepted for ${result.sent} of ${recipients.length}; first failure: ${result.failed[0].error}`
      : `accepted by Resend for ${result.sent} of ${recipients.length}` +
        (result.ids.length > 0 ? ` — id ${result.ids[0]}` : '')
  return { sent: result.sent > 0, reason, subject: sample.subject, recipients, failed: result.failed, messageIds: result.ids }
}

const FEET_PER_METRE = 3.28084
const EVEREST_M = 8849
const STAGE_START = new Map<string, string>()
for (const day of itinerary.days as { date: string; stage: string }[]) {
  if (!STAGE_START.has(day.stage)) STAGE_START.set(day.stage, day.date)
}

/**
 * Distance, days and climbing for a stage, as the tracker measured them.
 *
 * Finished days come from day_rollups — one bounded read, never `locations`
 * (rule 2) — and today's ride is counted at its planned distance, because the
 * email goes out as he sets off and the section is about tonight. If the
 * rollups do not cover the stage — tracking began late, or a rebuild is
 * pending — the measured figures are left out rather than printed short:
 * "3,100 miles across Europe" would be a number about the tracker, not him.
 */
async function stageStats(
  sql: ReturnType<typeof db>,
  stage: string | undefined,
  today: string,
  dayNumber: number,
  plannedToday: number | null,
): Promise<[string, string, string?][]> {
  const start = stage ? STAGE_START.get(stage) : undefined
  const days: [string, string, string?] = ['Days', String(dayNumber), 'on the road']
  if (!start) return [days]
  try {
    const rows = (await sql`
      select
        min(local_date)::text as first,
        count(*) filter (where distance_m >= 15000)::int as riding_days,
        coalesce(sum(distance_m), 0)::float8 as distance_m,
        coalesce(sum(gain_m), 0)::float8 as gain_m,
        coalesce(max(distance_m), 0)::float8 as longest_m
      from day_rollups
      where mode = 'production' and local_date >= ${start}::date and local_date < ${today}::date
    `) as unknown as {
      first: string | null
      riding_days: number
      distance_m: number
      gain_m: number
      longest_m: number
    }[]
    const r = rows[0]
    const startedLate = !r?.first || Date.parse(r.first) - Date.parse(start) > 3 * 86_400_000
    if (!r || startedLate) return [days]

    const miles = r.distance_m / 1609.344 + (plannedToday ?? 0)
    const feet = r.gain_m * FEET_PER_METRE
    const n = (x: number) => Math.round(x).toLocaleString('en-US')
    days[2] = `${r.riding_days + (plannedToday ? 1 : 0)} of them riding`
    return [
      ['Miles', n(miles), `${n(miles * 1.609344)} km`],
      days,
      ['Feet climbed', n(feet), `${(r.gain_m / EVEREST_M).toFixed(1)} Everests`],
      ['Longest day', `${n(r.longest_m / 1609.344)} mi`],
    ]
  } catch (error) {
    console.error('stage stats failed', error)
    return [days]
  }
}
