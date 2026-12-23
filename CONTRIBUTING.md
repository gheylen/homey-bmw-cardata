# Contributing

- [AGENTS.md](AGENTS.md) says how the code is laid out, what to change for a new value, and the rules a change has to follow.
- [docs/cardata.md](docs/cardata.md) says what BMW does. Write down there what you saw, not what a catalogue promises.
- `npm ci`, then `npm run hooks` once: each commit then runs lint, tests, Homey's validation and a scan for secrets.
- A fix comes with a test that fails without it. A text comes in all five languages.
- Tests and examples use invented cars. Never commit a real chassis number, client ID, token or position.

## Releasing

A published GitHub release `vX.Y.Z` uploads version X.Y.Z to the Homey App Store as a draft (`.github/workflows/publish.yml`), after the CI checks pass on that tag and only when the tag is on `main`. Athom still approves every version before it goes live.

1. Set the version and the store changelog: `homey app version <patch|minor|major> --changelog.en "…" --changelog.nl "…" --changelog.de "…" --changelog.fr "…" --changelog.es "…"`. It updates `.homeycompose/app.json`, `app.json` and `.homeychangelog.json`.
2. Set the same version in `package.json` and `package-lock.json`: `npm version <X.Y.Z> --no-git-tag-version`.
3. Add the English entry to the top of `CHANGELOG.md`. `test/release.test.js` fails until all of these agree.
4. Commit, push to `main` and wait for CI. Then `homey app install` on a real Homey and read the status page: the tests only know a made-up server.
5. `gh release create vX.Y.Z --title X.Y.Z --notes "<the changelog entry>"`.
6. In the [Homey Developer Tools](https://tools.developer.homey.app), release the draft to Test and submit it for certification. The workflow's summary links the build.

The upload logs in with the owner's personal access token from [tools.developer.homey.app/me](https://tools.developer.homey.app/me), stored as the secret `HOMEY_PAT` in the repository environment `homey-app-store`, which only `v*` tags may use. Without that secret the workflow uploads nothing and says so: run `homey app publish` on the tag instead. Both workflows pin the Homey CLI in `HOMEY_CLI`; bump it in both at once (the test checks they match). Dependabot keeps the pinned GitHub Actions current.

## Licence

What you contribute is licensed under the GNU GPL, version 3 or later, like the rest of the app.
