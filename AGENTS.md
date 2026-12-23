# Working on this app

- `lib/` holds the logic and never loads Homey's SDK. `app.js`, `drivers/car/` and `widgets/car/` wire it up.
- `app.json` is generated: edit `.homeycompose/`, `drivers/car/*.compose.json` or `widgets/car/widget.compose.json`, then run `npm run check` and commit both.
- A car's values go `lib/contract.js` (BMW's key) → `lib/state.js` (one value from one or more keys) → a capability of the same name → `lib/rules.js` (Flow cards).
  `undefined` is "this car never said", `null` is "not known any more". Neither may become 0, closed or locked.
- What BMW sends as a list, and its answers about tyres and charges, are read in `lib/extras.js`; `lib/core.js` asks for the last two only from requests that polling can spare.
- A new value needs: the key in `contract.js`, its value in `state.js`, a file in `.homeycompose/capabilities/`, its card in `drivers/car/driver.flow.compose.json`, and a line in
  the table of `test/payload.test.js`. The tests name what is missing.
- Changing the list of keys makes the app ask BMW for a new container at the next poll. The owner still has to select a new key for live updates in BMW's portal.
- Every text exists in English, Dutch, German, French and Spanish; `test/languages.test.js` checks that none is missing. German says "du", French "vous" and Spanish "tú", as Homey does; menu names are Homey's own and portal names are BMW's own in that language. `drivers/car/pair/connect.html` and `repair/connect.html` are the same but for one line.
- `npm run check` and the pre-commit hook never contact BMW. `scripts/smoke.js` and `scripts/try.js` do, and `try.js` spends requests of a real account.
- `test/chaos.test.js` throws random trouble at the whole; `SEEDS=400 node --test test/chaos.test.js` looks harder. A failure names its seed.
- No real VIN, plate, token, client ID, position or mileage belongs in this repository, tests included.
- Record what BMW really does in `docs/cardata.md`, with how it is known. Guesses go under *Not proven yet*.
- The app is not published without the owner's word. The steps are in `CONTRIBUTING.md`, *Releasing*.
