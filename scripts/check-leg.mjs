/**
 * Which ride the rider is on, at the start of a day, when the route's dates are
 * a day out.
 *
 * On 4 December John left Fraser Range for Balladonia, and the morning email
 * named Norseman to Fraser Range — the ride he finished the day before. Ten
 * kilometres out he is beside both rides, and with the route dated a day late
 * the date broke the tie the wrong way. Where he woke up settles it: a ride
 * that ends there is behind him.
 *
 *   npm run check-leg
 */
import * as esbuild from 'esbuild'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = 'node_modules/.p7-sql-check'
mkdirSync(dir, { recursive: true })
const out = resolve(dir, 'itinerary-leg.mjs')
await esbuild.build({
  entryPoints: ['netlify/lib/itinerary.mts'],
  bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'error',
})
const { currentLeg } = await import(pathToFileURL(out).href)

const N = [121.7802, -32.1979], FR = [122.7988, -32.0332], B = [123.616, -32.347], C = [125.492, -32.265]
const leg = (date, from, to, fc, tc, miles) => ({ date, kind: 'ride', from, to, miles, fromCoords: fc, toCoords: tc })
const route = (d3, d4, d5) => [
  leg(d3, 'Norseman', 'Fraser Range', N, FR, 64),
  leg(d4, 'Fraser Range', 'Balladonia', FR, B, 55),
  leg(d5, 'Balladonia', 'Caiguna', B, C, 114),
]
const kmPerDegLon = 94, kmPerDegLat = 111
const along = (a, b, km) => {
  const f = km / Math.hypot((b[0] - a[0]) * kmPerDegLon, (b[1] - a[1]) * kmPerDegLat)
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]
}

let failures = 0
function expect(label, got, want) {
  const name = got ? `${got.from} -> ${got.to}` : 'nothing'
  if (name !== want) { failures++; console.error(`FAIL ${label}: got ${name}, want ${want}`) }
  else console.log(`ok   ${label}: ${name}`)
}

const late = route('2026-12-04', '2026-12-05', '2026-12-06')
const right = route('2026-12-03', '2026-12-04', '2026-12-05')
for (const km of [2, 5, 10, 25]) {
  expect(`dated a day late, ${km} km out of Fraser Range`, currentLeg(along(FR, B, km), '2026-12-04', late, FR), 'Fraser Range -> Balladonia')
  expect(`dated right, ${km} km out of Fraser Range`, currentLeg(along(FR, B, km), '2026-12-04', right, FR), 'Fraser Range -> Balladonia')
}
// Asleep where yesterday's ride ended: tomorrow's ride, as the map already said.
expect('asleep in Balladonia before dawn', currentLeg(B, '2026-12-05', right, B), 'Balladonia -> Caiguna')
// Without a start of day the old answer stands, so callers that have none lose nothing.
expect('no start of day, dated right', currentLeg(along(FR, B, 5), '2026-12-04', right), 'Fraser Range -> Balladonia')
// Still on yesterday's ride, having woken short of its end: still behind on it.
const short = along(N, FR, 40)
expect('woke up short of Fraser Range', currentLeg(along(N, FR, 55), '2026-12-04', right, short), 'Norseman -> Fraser Range')

if (failures) { console.error(`${failures} failed`); process.exit(1) }
console.log('check-leg: all good')
