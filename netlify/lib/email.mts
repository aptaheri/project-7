
/**
 * The morning email: John has started riding, here is where he is going.
 *
 * Written as tables with inline styles because that is what email clients
 * still understand — Outlook in particular ignores most modern layout. The
 * palette matches the site so the two read as the same thing.
 */

export interface DailyEmailInput {
  /** Day number of the expedition, from the itinerary. */
  dayNumber: number
  from: string
  to: string
  plannedMiles: number | null
  /** The rider's local date, already formatted for display. */
  dateLabel: string
  fromCoords: [number, number]
  toCoords: [number, number]
  /** Distance covered before the email fires, in miles. */
  milesSoFar: number
  /**
   * The line about tonight's destination, or null for none.
   *
   * Passed in rather than looked up here: it may have to be written on the spot
   * by a model with a web search, and this file's job is to render.
   */
  fact: string | null
  /**
   * Set when the town had nothing written about it and `fact` is about the
   * region around it instead. Said out loud in the email, so a paragraph about
   * the Ustyurt plateau is not read as a claim about one hamlet on it.
   */
  factRegion?: string | null
  /**
   * What the place is now — something coming up, something recent, what it
   * lives on. Drawn under the history as its own paragraph, because it answers
   * a different question and reads as a different thought.
   */
  now: string | null
  /**
   * A sentence putting today's distance in terms of the destination, written
   * with the fact. Null falls back to the arithmetic comparisons below, which
   * are true by construction.
   */
  distanceLine: string | null
  /**
   * The cycling route for the day, thinned for a URL. Null draws the two pins
   * alone, as it always did.
   */
  routeLine: [number, number][] | null
  /**
   * Where in the world today is. Null when the geocoder cannot say, which
   * drops the line rather than guessing — the same rule the homepage follows.
   */
  country: {
    name: string
    flag: string
    /** Set only on a day that crosses a border. */
    crossingFrom: { name: string; flag: string } | null
  } | null
  /**
   * The morning he rides into the last town of a stage. Hand-written, from
   * src/data/stage-finishes.json, and drawn above the town's own section.
   */
  milestone?: {
    label: string
    heading: string
    body: string[]
    /** Label, value, and an optional line under the value. */
    stats: [string, string, string?][]
    subject?: string
  } | null
  liveUrl: string
  unsubscribeUrl: string
  mapboxToken: string | null
  /**
   * The stage card on its own, for a finish sent outside a riding morning: no
   * route headline, map, today's numbers, town fact or distance comparison —
   * none of which mean anything on a day he is not riding somewhere.
   */
  stageOnly?: boolean
}

const SITE = 'https://project7.bike'
const GOFUNDME = 'https://www.gofundme.com/f/support-marty-lyons-foundations-mission'
const INSTAGRAM = 'https://www.instagram.com/jm_nitti'

const INK = '#0a0a0f'
const PANEL = '#14141c'
const RED = '#E31A28'
const BLUE = '#4285f4'
const TEXT = '#f3f4f6'
const MUTED = '#8b8f9a'
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif"

/**
 * A light second line, worked out from the day's distance.
 *
 * Every one of these is arithmetic rather than invention — the comparison is
 * true or it does not go in. The point is to make a number mean something to
 * people who do not ride, and there are three hundred more of these to come, so
 * it rotates by day rather than repeating the same joke until it dies.
 */
const SCALE_LINES: ((miles: number) => string)[] = [
  (m) =>
    `That's ${(m / 26.2).toFixed(1)} marathons back to back, except nobody hands you a medal at the end of each one.`,
  (m) => `About ${Math.round((m * 1609.344) / 400)} laps of a running track. Try not to picture it.`,
  (m) =>
    `Roughly ${(m / 13.4).toFixed(1)} times the length of Manhattan, end to end, with luggage.`,
  (m) =>
    `The English Channel is 21 miles across at its narrowest. Today is ${(m / 21).toFixed(1)} of those, with hills.`,
  (m) =>
    `About ${Math.round(m)} minutes of this would be a car journey at motorway speed. It will take him rather longer.`,
  (m) => `Walking it would take about ${Math.round(m / 3)} hours without stopping.`,
  (m) => `${Math.round(m / 6.1)} laps of Central Park, more or less.`,
  (m) =>
    `A Tour de France stage averages around 100 miles. Today is ${(m / 100).toFixed(1)} of one — no team car, no soigneur.`,
]

export function scaleLine(miles: number | null, dayNumber: number): string | null {
  if (miles === null || miles < 20) return null
  // Keyed to the day so the preview and the sent email always agree, and so
  // consecutive mornings never land on the same comparison.
  return SCALE_LINES[dayNumber % SCALE_LINES.length](miles)
}

/**
 * A satellite image of today's leg, start pin to finish pin.
 *
 * A map beats a stock photo here: it is always the right place, needs no
 * per-town curation or licensing, and shows the thing people actually want to
 * see — the road he is on today.
 */
export function legMapUrl(
  from: [number, number],
  to: [number, number],
  token: string,
  /** The roads he means to ride, already thinned to fit a URL. */
  line: [number, number][] | null = null,
): string {
  const pin = (coords: [number, number], label: string, colour: string) =>
    `pin-s-${label}+${colour.replace('#', '')}(${coords[0].toFixed(4)},${coords[1].toFixed(4)})`

  // The road itself, when the day has been routed. Before this the map showed
  // two pins and the reader's imagination: a hundred miles through the Massif
  // Central looked exactly like a hundred miles across a plain.
  const road = line?.length
    ? encodeURIComponent(
        JSON.stringify({
          type: 'Feature',
          properties: { stroke: RED, 'stroke-width': 3, 'stroke-opacity': 0.9 },
          geometry: {
            type: 'LineString',
            coordinates: line.map(([lon, lat]) => [Number(lon.toFixed(4)), Number(lat.toFixed(4))]),
          },
        }),
      )
    : null

  // Drawn first so the pins sit on top of it.
  const overlay = [road ? `geojson(${road})` : null, pin(from, 'a', BLUE), pin(to, 'b', RED)]
    .filter(Boolean)
    .join(',')
  return (
    'https://api.mapbox.com/styles/v1/mapbox/satellite-streets-v12/static/' +
    // Sized for the 544px column at 2x, not the 2400px the larger request
    // returned — that was 750 KB of email for no visible gain.
    `${overlay}/auto/544x236@2x?padding=44&access_token=${token}`
  )
}

/**
 * A chequered strip, the finish line, as table cells: background images and
 * gradients are exactly what Outlook drops.
 */
function finishLine(): string {
  const cell = (dark: boolean) =>
    `<td width="14" height="7" style="width:14px;height:7px;background:${dark ? INK : TEXT};font-size:0;line-height:0;">&nbsp;</td>`
  const strip = (offset: number) =>
    Array.from({ length: 40 }, (_, i) => cell((i + offset) % 2 === 0)).join('')
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="table-layout:fixed;"><tr>${strip(0)}</tr><tr>${strip(1)}</tr></table>`
}

function rows<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function escape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function buildDailyEmail(input: DailyEmailInput): {
  subject: string
  html: string
  text: string
} {
  const fact = input.fact
  const now = input.now
  const region = fact ? (input.factRegion ?? null) : null
  const regionIntro = region
    ? `Little is written about ${input.to}, so here is the country around it.`
    : null
  // Written about this place if there is one, arithmetic about the number if
  // not. The fallback is never wrong, which is why it stays.
  const stageOnly = !!input.stageOnly && !!input.milestone
  const scale = stageOnly ? null : (input.distanceLine ?? scaleLine(input.plannedMiles, input.dayNumber))
  const planned = input.plannedMiles !== null ? `${input.plannedMiles} miles` : null
  const mapUrl = !stageOnly && input.mapboxToken
    ? legMapUrl(input.fromCoords, input.toCoords, input.mapboxToken, input.routeLine)
    : null

  const milestone = input.milestone ?? null
  const subject = milestone?.subject
    ? milestone.subject.replace('{from}', input.from).replace('{to}', input.to)
    : planned
      ? `John's riding: ${input.from} → ${input.to}, ${planned}`
      : `John's riding: ${input.from} → ${input.to}`

  const stat = (label: string, value: string) => `
    <td align="center" style="padding:0 8px;">
      <div style="font:700 26px/1.1 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${TEXT};">${escape(value)}</div>
      <div style="font:600 11px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${MUTED};letter-spacing:.08em;text-transform:uppercase;padding-top:6px;">${escape(label)}</div>
    </td>`

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${escape(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${INK};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">
  ${escape(
    stageOnly
      ? `${input.milestone!.heading} ${input.milestone!.label}.`
      : fact ? fact.slice(0, 110) : `Day ${input.dayNumber} of seven continents by bike.`,
  )}
</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${INK};">
<tr><td align="center" style="padding:32px 16px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:${PANEL};border-radius:16px;overflow:hidden;">

    <tr><td style="padding:28px 28px 0;">
      <div style="font:700 13px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${RED};letter-spacing:.18em;text-transform:uppercase;">Project 7</div>
      <div style="font:500 13px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${MUTED};padding-top:10px;">Day ${input.dayNumber} &middot; ${escape(input.dateLabel)}${
        input.country
          ? ` &middot; ${escape(
              input.country.crossingFrom
                ? `${input.country.crossingFrom.flag} ${input.country.crossingFrom.name} → ${input.country.flag} ${input.country.name}`
                : `${input.country.flag} ${input.country.name}`,
            )}`
          : ''
      }</div>
    </td></tr>

    ${stageOnly ? '' : `<tr><td style="padding:18px 28px 0;">
      <div style="font:700 30px/1.22 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${TEXT};">
        ${escape(input.from)} <span style="color:${BLUE};">&rarr;</span> ${escape(input.to)}
      </div>
      <div style="font:400 16px/1.55 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${MUTED};padding-top:10px;">
        He's on the road${planned ? `, with ${escape(planned)} to cover` : ''}. You can watch him move.
      </div>
    </td></tr>`}

    ${mapUrl ? `<tr><td style="padding:22px 28px 0;">
      <img src="${escape(mapUrl)}" width="544" alt="Today's route from ${escape(input.from)} to ${escape(input.to)}" style="display:block;width:100%;max-width:544px;height:auto;border-radius:12px;border:1px solid rgba(255,255,255,.08);">
    </td></tr>` : ''}

    ${stageOnly ? '' : `<tr><td style="padding:24px 28px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:rgba(255,255,255,.04);border-radius:12px;">
        <tr><td style="padding:18px 8px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
            ${stat('Planned', planned ? `${input.plannedMiles} mi` : '—')}
            ${stat('So far today', `${input.milesSoFar.toFixed(1)} mi`)}
            ${stat('Day', String(input.dayNumber))}
          </tr></table>
        </td></tr>
      </table>
    </td></tr>`}

    ${milestone ? `<tr><td style="padding:26px 20px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${INK};border:1px solid rgba(255,255,255,.12);border-radius:12px;overflow:hidden;">
        <tr><td style="padding:0;line-height:0;font-size:0;">${finishLine()}</td></tr>
        <tr><td style="padding:24px 24px 6px;">
          <div style="font:700 11px/1 ${FONT};color:${BLUE};letter-spacing:.14em;text-transform:uppercase;">${escape(milestone.label)}</div>
          <div style="font:800 30px/1.2 ${FONT};color:${TEXT};padding-top:12px;">${escape(milestone.heading)}</div>
          ${milestone.body.map((p) => `<div style="font:400 17px/1.6 ${FONT};color:${TEXT};padding-top:12px;">${escape(p)}</div>`).join('')}
        </td></tr>
        ${milestone.stats.length ? `<tr><td style="padding:14px 16px 20px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            ${rows(milestone.stats, 3).map((row) => `<tr>${row.map(([label, value, sub]) => `<td align="center" valign="top" width="33%" style="padding:12px 4px;">
              <div style="font:800 24px/1.1 ${FONT};color:${TEXT};">${escape(value)}</div>
              <div style="font:600 10px/1.4 ${FONT};color:${RED};letter-spacing:.1em;text-transform:uppercase;padding-top:6px;">${escape(label)}</div>
              ${sub ? `<div style="font:400 12px/1.4 ${FONT};color:${MUTED};padding-top:2px;">${escape(sub)}</div>` : ''}
            </td>`).join('')}</tr>`).join('')}
          </table>
        </td></tr>` : ''}
      </table>
    </td></tr>` : ''}

    ${fact && !stageOnly ? `<tr><td style="padding:26px 20px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:rgba(255,255,255,.045);border-radius:12px;">
        <tr><td style="padding:20px 22px;border-left:4px solid ${RED};border-radius:12px 0 0 12px;">
          <div style="font:700 11px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${RED};letter-spacing:.12em;text-transform:uppercase;">${region ? `Around ${escape(input.to)} · ${escape(region)}` : `About ${escape(input.to)}`}</div>
          ${regionIntro ? `<div style="font:italic 400 15px/1.5 ${FONT};color:${MUTED};padding-top:11px;">${escape(regionIntro)}</div>` : ''}
          <div style="font:400 17px/1.65 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${TEXT};padding-top:11px;">${escape(fact)}</div>
          ${now ? `<div style="font:700 11px/1 ${FONT};color:${RED};letter-spacing:.12em;text-transform:uppercase;padding-top:22px;">The town today</div>
          <div style="font:400 17px/1.65 ${FONT};color:${TEXT};padding-top:11px;">${escape(now)}</div>` : ''}
        </td></tr>
      </table>
    </td></tr>` : ''}

    ${scale ? `<tr><td style="padding:18px 28px 0;">
      <div style="font:400 15px/1.6 ${FONT};color:${MUTED};">${escape(scale)}</div>
    </td></tr>` : ''}

    <tr><td align="center" style="padding:28px;">
      <a href="${escape(input.liveUrl)}" style="display:inline-block;background:${BLUE};color:#fff;font:700 16px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;text-decoration:none;padding:15px 34px;border-radius:10px;">Watch him live</a>
    </td></tr>

    <tr><td style="padding:0 28px 26px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid rgba(255,255,255,.08);">
        <tr><td style="padding-top:20px;">
          <div style="font:400 14px/1.65 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${MUTED};">
            John rides for the <a href="${GOFUNDME}" style="color:${BLUE};text-decoration:none;">Marty Lyons Foundation</a>, which grants wishes to children with terminal and life-threatening illnesses. Every dollar goes to them, none to the trip.
          </div>
          <div style="font:400 14px/1.65 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${MUTED};padding-top:12px;">
            He posts from the road on <a href="${INSTAGRAM}" style="color:${BLUE};text-decoration:none;">Instagram</a>.
          </div>
        </td></tr>
      </table>
    </td></tr>

  </table>

  <div style="font:400 12px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#5c606b;padding:18px 8px 0;max-width:600px;">
    You're getting this because you have access to John's tracker.
    <a href="${escape(input.unsubscribeUrl)}" style="color:#5c606b;">Stop these emails</a> &middot;
    <a href="${SITE}" style="color:#5c606b;">project7.bike</a>
  </div>
</td></tr>
</table>
</body>
</html>`

  const text = [
    `PROJECT 7 — Day ${input.dayNumber}, ${input.dateLabel}${
      input.country
        ? `, ${
            input.country.crossingFrom
              ? `${input.country.crossingFrom.name} to ${input.country.name}`
              : input.country.name
          }`
        : ''
    }`,
    '',
    stageOnly ? null : `${input.from} -> ${input.to}${planned ? ` (${planned})` : ''}`,
    stageOnly ? null : `${input.milesSoFar.toFixed(1)} miles covered so far today.`,
    stageOnly ? null : '',
    milestone ? `${milestone.label.toUpperCase()}: ${milestone.heading}` : null,
    ...(milestone ? milestone.body.flatMap((p) => ['', p]) : []),
    milestone?.stats.length ? '' : null,
    milestone?.stats.length
      ? milestone.stats.map(([l, v, sub]) => `${l}: ${v}${sub ? ` (${sub})` : ''}`).join('\n')
      : null,
    milestone ? '' : null,
    stageOnly ? null : fact && region ? `Around ${input.to} (${region}): ${regionIntro} ${fact}` : null,
    stageOnly ? null : fact && !region ? `About ${input.to}: ${fact}` : null,
    !stageOnly && now ? '' : null,
    !stageOnly && now ? `The town today: ${now}` : null,
    !stageOnly && (fact || now) ? '' : null,
    scale,
    scale ? '' : null,
    `Watch him live: ${input.liveUrl}`,
    '',
    `John rides for the Marty Lyons Foundation: ${GOFUNDME}`,
    `Instagram: ${INSTAGRAM}`,
    '',
    `Stop these emails: ${input.unsubscribeUrl}`,
  ]
    .filter((line) => line !== null)
    .join('\n')

  return { subject, html, text }
}
