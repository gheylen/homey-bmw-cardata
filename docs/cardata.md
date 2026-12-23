# BMW CarData: what the app relies on

Read on 2026-12-22. "BMW" is BMW's integration guide 1.6 (2026-07-30), Swagger files or telematics data catalogue, all public at
<https://bmw-cardata.bmwgroup.com/customer/public/>. "Measured" is `node scripts/smoke.js`, which uses invalid credentials.

| Fact | Source |
|---|---|
| Device code flow with PKCE; polling answers 400 `slow_down`, 401 `expired_token`, 403 `authorization_pending` or `access_denied` | BMW |
| Access and ID token 1 hour, refresh token 2 weeks; a refresh returns a new set of all three | BMW |
| 50 API requests a day per account, reset at 00:00 UTC; 10 containers | BMW |
| Only the main (PRIMARY) user of a car gets its data | BMW |
| One stream connection per account; it closes when the ID token ends; QoS 0; fast reconnects are rate-limited | BMW |
| A bad access token is `403 CU-127 invalid_token`, although the guide lists CU-102, and CU-127 as something else | measured |
| An unknown client ID is `400 invalid_request` | measured |
| The stream's host and port answer, for MQTT 3.1.1 and 5, with "bad username or password" | measured; the address is shown in BMW's portal |

## Seen with real accounts

`node scripts/try.js` and the app itself, 2026-12-22, petrol cars of both brands and three generations.

- Login, the client ID with both subscriptions, the list of cars and a container with all of the app's keys work. The API also listed
  cars that BMW's own web garage did not show.
- Every key asked for comes back; one the car does not have has `null` for its value and its timestamp.
- Doors, boot and bonnet answer `CLOSED`, although the catalogue promises true or false.
- The unit of a percentage is `percent` when empty and `%` when filled. Litres and service distance have no unit. The app then takes a
  distance to be in the unit the car shows its driver, when the car says which (an assumption: no car in miles was seen), and litres as litres.
- Each key has its own age. The 12 V voltage was weeks old where the mileage was hours old, and about 14 V: measured while the engine
  charged it. Litres can be weeks older than the percentage; the app then drops the litres.
- Older cars give no fuel percentage and no tyre pressures.
- Token refresh works, both on time and after a rejected access token; all three tokens are replaced each time.
- The stream accepts the connection. The keys to stream are chosen per car: a BMW in My BMW, which offered 245, a MINI in My MINI, which
  offered 213, with one client ID for both. The first list lacks
  `door.lock.status`, `chargingPort.combinedStatus`, `charging.level` or `stateOfHealth.displayed`; `cabin.door.status` carries the same lock words.
- Live messages arrive, from a BMW and a MINI: `{ vin, data: { key: { value, unit, timestamp } } }`.
- A petrol car reports a charge limit of 100 %, so that key says nothing about the drivetrain.

## Lists and other answers

Seen from two of the cars on 2026-12-22, unless it says otherwise.

- `conditionBasedServices` is a JSON list in a text: `{ date: "2028-11", description, id, messageType: "CBS", status: "OK", title, text, unitOfLengthRemaining }`, with `-` for
  nothing. Both cars gave four items; `conditionBasedServicesCount` is the most it can hold. An item is due when its status is another word than OK (not seen yet),
  its distance is used up or its month has passed. The titles are English; the five seen so far are translated.
- `checkControlMessages` was empty, value and timestamp, on both cars. The app expects a list like the one above, and takes a plain text as one warning.
  A list it cannot read counts as not known.
- 12 V `serviceDemand.recharge` was 0 and `replace` 200 on both. The app takes 1, and the other listed values 140, 110 and 80, for a battery that needs attention (assumed).
- `smartMaintenanceTyreDiagnosis` gave one car its make, season, wear in km and a colour for each part; the other, without such sensors, zeros and no colours.
  The app asks once a week. Yellow or red anywhere means that the tyres need attention. Only `SUMMER` was seen.
- `chargingHistory` is built from BMW's Swagger file; no electric car has tried it. When the app asks is below.
  It keeps the energy, both battery levels and the duration, never the address.

## What the app decides

About the car:

- An unknown word for a lock, door, window or roof reads as "not known". For other keys it reads as "not reported", so it cannot hide a good value.
- "Locked" from over an hour before the mileage last went up, or from before the car last stopped, counts as not known, and so do its closed doors. "Fully closed" asks the same of each window, the boot, the bonnet and the roof: three cars seen send them all in one report. The
  same for "locked" over a week older than the first mileage the app saw. The next report settles it. "Unlocked" stays: locking would be news.
- Of keys with one meaning the first in the list counts while it is at most 2 minutes older than the newest, or 15 when they say nearly the same.
- Something reported as a whole and in parts, such as the boot: the whole, corrected by the parts that are newer.
- `basicData` says whether a car charges: `CONV` and `MHEV` never, `PHEV` and `BEV` always. For any other word the car's own reports decide, for good.
- `lastRemainingRange` is electric and fuel together, "likely 0" for an electric car, which then shows only its electric range (catalogue).
- A drive ends a charge. "Not charging", an ended charge and a fault count only when the cable is reported in at or after it, or two minutes later.
  A charge that ended over two minutes before the cable came out, or before the car drove, ended by itself, also when the app hears both at once.
  A charge nobody heard begin counts when the car newly says `CHARGINGENDED` and the battery is at least 5 % fuller.
  A charge whose last word is `NOCHARGING` is missed then: that word also follows a drive.
- The details of a charge are asked for at most four times: 10 minutes, 1, 4 and 12 hours after it ended. From 4 hours on any charge since this one began will do, without its energy as well. The count survives a restart, and charges that ended before BMW had the first are each told.
- Charging power and time left from before the current charge are not shown.
- Latitude and longitude form a position only with stamps within 2 seconds.
- A tyre pressure of 0 is taken for no reading.

About BMW:

- BMW counts all programs of an account together, so it may stop earlier than the app expects; the log then says at which count.
- The day's count outlives the account on Homey: removing a car and adding it again gives no new requests.
- Requests are counted by the clock in BMW's answers: with a wrong clock on Homey the day would be wrong as well.
- Only `CU-429` closes the day for polling. Any failure that may pass ends the round for all cars of the account; one car tries again after 10, 20, 40 minutes.
- Only BMW ends a login, never Homey's clock: with one of OAuth's final refusals, or, once the refresh token is past its two weeks, after 24 refusals
  in other words, each about an hour apart. After a day without any answer the car shows a warning.
- The Flow card that updates a car leaves enough requests for a round every six hours and for logging in.

## What the app leaves out

The catalogue lists over 230 keys (read 2026-12-22); the app reads 66. `test/payload.test.js` names each of them. Left out on purpose:

| Keys | Why |
|---|---|
| Seat, steering wheel and climate presets, charging profile and preferences, sunshade, flaps | settings and details, and the app cannot change them |
| Navigation destination, altitude, heading, phone connected | private, and no use at home |
| Consumption, driving style, trip and weekly averages, speed | statistics of the past, not a state to act on |
| Workshop fault memory, SIM, teleservice, OBFCM, option codes | meant for BMW and workshops |
| `engine.isActive`, `engine.isIgnitionOn` | the catalogue describes each as the other; `isMoving` is clear |
| One charging port by position | `anyPosition` covers them |
| `trunk.isLocked` | not known whether a car locked as a whole always says true, so it could deny a locked car |

## Not proven yet

- What BMW answers once the refresh token has run out (the log shows its word for it), and whether it accepts the old one again when its answer got lost.
- How BMW refuses a client ID without the stream subscription. The app then asks again for the API only.
- What an open door reads: `OPEN` is assumed from the windows. BMW does not list the words of a MINI's folding roof.
- Anything electric. The catalogue gives the charging power in watts, with a range of 20 to 80 W.
- The catalogue describes `engine.isActive` as the ignition and `engine.isIgnitionOn` as the engine. The app uses neither.
