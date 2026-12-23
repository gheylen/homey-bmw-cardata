# CarData for BMW/MINI

[![CI](https://github.com/gheylen/homey-bmw-cardata/actions/workflows/ci.yml/badge.svg)](https://github.com/gheylen/homey-bmw-cardata/actions/workflows/ci.yml)

An unofficial, read-only [Homey Pro](https://homey.app) app for BMW and MINI cars. It reads your car through [BMW CarData](https://bmw-cardata.bmwgroup.com/customer/public/), BMW's own service for owners, and shows locks, doors, windows, range, fuel, charging, tyres, service and warnings in Homey, with Flow cards and a dashboard widget.

The app cannot lock, start or heat a car: BMW CarData only reads. It is not made, endorsed or supported by BMW. See the [Disclaimer](#disclaimer).

> **In review for the Homey App Store.** Until it is approved you can install the [test version](https://homey.app/en-us/app/com.glennheylen.bmwcardata/test/). It runs with petrol cars of both brands. Electric cars and plug-in hybrids are supported, but so far only tested with simulated cars.

A short Dutch summary is at the end: [Nederlands](#nederlands).

![The widget for an electric car, a petrol car, a plug-in hybrid and a car whose login ended](docs/images/widget.png)

## Features

- Petrol, diesel, plug-in hybrid and electric. A car shows only the tiles it has data for.
- Several cars, and several BMW or MINI accounts.
- Live updates through BMW's data stream, with regular requests to fill the gaps, inside BMW's limit of 50 requests a day.
- Never a guess: what the car did not say is "not known", never "closed" or "locked". A lock last reported before a drive counts as not known, in the tile, the Flow cards and the widget alike.
- Keeps itself going through outages, restarts and lost connections. When BMW ends the login, a notification and a Flow card tell you, and Repair fixes it.
- Location is off by default. Switched on, it shows how far the car is from home, never where it is.
- English, Dutch, German, French and Spanish.

## Requirements

- A Homey Pro running Homey 12.9.0 or newer. The app runs locally on the Homey.
- A BMW or MINI with an active ConnectedDrive contract, in a European country where BMW offers CarData.
- You are the car's main user in My BMW or My MINI.
- A CarData client ID. It is free, and you create it in your BMW or MINI account; see [Connecting a car](#connecting-a-car).

## Installation

Until the app is in the Homey App Store, install it from source with the [Homey CLI](https://apps.developer.homey.app/the-basics/getting-started/homey-cli):

```sh
npm install --global homey
# in a clone of this repository
npm ci
homey login
homey app install
```

## Connecting a car

You do the first three steps once per BMW or MINI account.

1. On a computer, go to BMW's or MINI's website for your country, not the phone app. Log in to My BMW or My MINI, open your car and choose **BMW CarData** or **MINI CarData**.
2. Create a CarData client and switch on **CarData API** and **CarData Stream**. For [live updates](#live-updates), also tick data under **Configure data stream**, for each car.
3. Copy the client ID.
4. In Homey, add a device, choose this app and paste the client ID.
5. Open BMW's page from there, log in and confirm the code. Homey then shows your cars.

Another car on the same account needs no new login.

## Live updates

Live updates are optional; without them the app asks BMW for everything itself, about every half hour with one car. BMW has you tick each piece of data
for the stream one by one, per car, in My BMW or My MINI under BMW CarData or MINI CarData. Search the list for these words and tick what comes up:

| For | Search |
|---|---|
| Locks, doors, windows, boot, bonnet | `door`, `window`, `trunk`, `hood`, `sunroof` |
| Mileage and driving | `travelledDistance`, `isMoving` |
| Fuel and range | `fuelSystem`, `remainingRange`, `RemainingRange` |
| Charging | `charging`, `batteryManagement`, `stateOfCharge`, `ElectricRange` |
| Alarm, service, warnings | `alarm`, `serviceDistance`, `conditionBasedServices`, `checkControlMessages` |
| Tyres | `tire` |
| Location, if you switched it on | `currentLocation` |

Ticking too much does no harm: the app drops what it does not use.

## What you see

| | Tiles |
|---|---|
| Closed and locked | lock, doors, windows, boot, bonnet, roof, alarm |
| Fuel and range | fuel level in percent, fuel in the tank, range, mileage, driving |
| Battery and charging | battery level, charging state, power, time left, charge limit, electric range, battery health, energy of the last charge |
| Tyres | the pressure of each tyre, pressure too low, kind of tyres, wear, distance to new tyres |
| Service | next service item, distance to service, vehicle inspection, warnings on the dashboard |
| 12 V battery | voltage, level, needs attention |
| Other | preconditioning, at home and distance from home (when location is on), time of the last data |

## Flow cards

- **When**: anything above opens, closes, starts, stops or changes; the battery, fuel, range or distance to service drops below a limit you choose; the car was locked or unlocked, came home or left; it finished charging or was interrupted; a service item is due; the car shows a new warning; it stopped sending data; the login expired.
- **And**: the car is locked; it is locked and fully closed; a part is open; it is at home; a service item is due; it shows a warning; it is on winter or other tyres; its data is older than a number of hours.
- **Then**: update the car's data. BMW allows 50 requests a day, so use it a few times a day, not every few minutes.

A condition about locks, doors or windows gives an error when nobody can know the answer. Handle it with the **Error** output in an Advanced Flow.

## Widget

The dashboard widget shows one car from what the app already holds, so it never costs a request. It follows Homey's light and dark mode.

## Status page

Open the app's settings to see whether you are logged in, whether live updates are connected, how many requests are left today and when each car last sent data. **Copy diagnostics** gives a text for a problem report, without a chassis number, password or location.

## Privacy and security

- **Read-only.** The app contains no request that changes anything on a car. A test checks the whole list of requests.
- **Your own access.** You log in on BMW's own page; the app never sees your password. It works with the client ID you created, which you can delete at BMW at any time.
- **Only BMW.** The app talks only to BMW's servers, over encrypted connections. There is no telemetry and no server of ours in between.
- **What is stored, on your Homey only.** The login tokens and the count of the day's requests are in the app's settings, each car's last values with its device. Homey lets the owner, and apps or keys the owner gave full app control, read an app's settings.
- **Position.** It is used only when you switch location on, to work out the distance from home. It is never stored. Anything else you stream, such as a destination, is dropped on arrival.
- **Logs and diagnostics** hold no chassis number, token, account or position.

## Limitations

- BMW allows 50 requests a day for each account. Without live updates, one car is read about every half hour, and several cars share that.
- Data is as fresh as what the car sent to BMW. A parked car can be silent for hours or days.
- BMW allows one live connection per account. Another CarData app on the same account takes turns with this one.
- What a car reports differs per model and year. A tile that never appears was never reported.
- A short charge that nobody heard begin can be missed when live updates are off.

## Troubleshooting

| What you see | What to do |
|---|---|
| "BMW does not accept this client ID" | Copy the whole client ID again, and check that CarData API is on for it in your BMW account. |
| "No car to add" | Cars already in Homey are not listed. For another car, make sure you are its main user at BMW. |
| "BMW does not share this car with your account" | Only the car's main user has access. |
| "CarData API is off for this client ID" | Switch it on in your BMW account and try again. |
| "BMW's limit of 50 requests a day is reached" | Wait: updates resume when BMW resets the count at 00:00 UTC. Live updates go on. |
| "Your BMW account already holds 10 data containers" | Remove one that another app no longer uses. |
| "Log in at BMW again" | Open the car, Settings, Repair, and confirm at BMW. The car, its settings and your Flows stay as they are. |
| Live updates stay "Not connected" | Switch on CarData Stream for your client ID, then use Repair. Stop other CarData apps on the same account. |
| "None yet" at the last live message | Tick this car's data under Configure data stream in your BMW account, then use the car. |
| The lock or doors are not known | The car drove since it last reported them. They come back with its next report. |
| "The car stopped sending data" started | Check that the car has reception. An empty 12 V battery is a common cause. |

## Development

Needs Node.js 22, the [Homey CLI](https://apps.developer.homey.app/the-basics/getting-started/homey-cli) and [gitleaks](https://github.com/gitleaks/gitleaks).

```sh
npm ci
npm run hooks   # installs the pre-commit gate: lint, tests, Homey's validation, secret scan
npm run check   # the same without the secret scan
```

How the code is laid out and what to change for a new value is in [AGENTS.md](AGENTS.md); what BMW does and says is in [docs/cardata.md](docs/cardata.md).

## Support

- A question or a problem: open an [issue](https://github.com/gheylen/homey-bmw-cardata/issues). For a bug, add the app version and the text of **Copy diagnostics**.
- A security problem: see [SECURITY.md](SECURITY.md), not an issue.
- Contributing: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Disclaimer

This is an independent, unofficial project. It is not affiliated with, endorsed by or supported by BMW. "BMW", "MINI" and "BMW CarData" are names of their owner and are used here only to say what the app works with. Do not rely on the app to know whether your car is locked: check the car. Use it at your own risk; see the licence.

## Images

Photos from Wikimedia Commons that are free to use, edited (number plate blanked, cropped, background removed or blurred, edges cleaned):

- App image: [BMW 1-Series F20 121716](https://commons.wikimedia.org/wiki/File:BMW_1-Series_F20_121716.jpg) by Trop86 and
  [18 Mini Countryman Cooper S](https://commons.wikimedia.org/wiki/File:18_Mini_Countryman_Cooper_S.jpg) by HJUdall, both CC0.
- Device image: [BMW 118i-F20 Front-view](https://commons.wikimedia.org/wiki/File:BMW_118i-F20_Front-view.jpg) by Luc106, public domain.

BMW's own press photos are not an option without its permission: its [legal notice](https://newsroom.bmwgroup.com/global/legal-notice/)
allows them for press purposes only (read 2026-12-22).

## License

Copyright © 2026 gheylen. Free software under the [GNU General Public License](LICENSE), version 3 or later: you may use, change and share it, and whoever distributes a version of it, for free or for money, must keep this notice and share its source under the same licence.

The photos named under [Images](#images) are not covered: they keep their own terms.

## Nederlands

Een onofficiële Homey-app die je BMW of MINI **alleen uitleest** via BMW CarData, de dienst van BMW zelf voor eigenaars. De app kan de auto niet openen, starten of verwarmen, en is niet gemaakt of goedgekeurd door BMW.

- **Nodig**: een Homey Pro met Homey 12.9.0 of nieuwer, een actief ConnectedDrive-contract in Europa, en jij als hoofdgebruiker van de auto.
- **Koppelen**: log op een computer in op My BMW of My MINI, open je auto en kies BMW CarData of MINI CarData. Maak een CarData-client aan, zet CarData API en CarData Stream aan en kopieer de client-ID. Plak die in Homey en bevestig de code op de pagina van BMW.
- **Live updates** zijn optioneel: vink daarvoor per auto de gegevens aan bij het instellen van de datastroom. Zonder live updates vraagt de app met één auto ongeveer elk half uur gegevens op; BMW staat 50 verzoeken per dag toe.
- **Nooit gokken**: wat de auto niet gemeld heeft, is "niet bekend", nooit "dicht" of "op slot".
- **Login verlopen**: open de auto, Instellingen, Repareren, en bevestig opnieuw bij BMW. Je Flows blijven staan.
- **Privacy**: je wachtwoord geef je alleen aan BMW. Alles staat op je eigen Homey. De locatie staat standaard uit en wordt nooit bewaard.
- **Nog niet getest**: echte elektrische auto's en plug-inhybrides.
- **Hulp**: open een [issue](https://github.com/gheylen/homey-bmw-cardata/issues) op GitHub, met de versie van de app en de tekst van *Diagnose kopiëren*.
