# Development

```sh
npm install
npm run build       # dist/runner.js, dist/worker.js and dist/cli.js
npm run typecheck
npm test            # unit tests, then end-to-end tests
npm run dev         # a local server on http://127.0.0.1:8787
```

The local server and the end-to-end tests run the built Worker in workerd
through Miniflare, with data kept in memory. `node dist/cli.js deploy`
deploys what you built. To use passkeys on the local server, open it at
`http://localhost:8787`: they do not work on an IP address.

`npm pack` and `npm publish` build first, and the package holds only
`dist/cli.js` and `dist/worker.js` with the README and license.

The end-to-end tests drive real `tofu` and `terraform` binaries, found
through `TOFU_BIN` and `TERRAFORM_BIN` or on `PATH`. Tests for a missing
binary are skipped. `test/browser.test.ts` uses the passkey pages in a
headless Chrome or Chromium, found through `CHROME_BIN` or in the usual
places; without one it is skipped, except in CI.

## Releases

To release, raise `version` in `package.json` on `main`, then push a tag
`v` followed by that version, such as `v0.1.1`, on a commit of `main`. The
`release` workflow checks that the tag matches the version and is on
`main` and runs the type check and the tests. A separate job in the
`release` environment then publishes `@tofugraph/cli` to npm.

That job holds no npm token. npm accepts the publish only through a trusted
publisher for this repository, `release.yml` and the `release` environment.
The environment accepts only `v*` tags, and a tag ruleset lets only
repository admins create, move or delete `v*` tags, so a pushed branch
cannot publish.

## Website

```sh
cd website
npm install
npm run dev         # builds the site and serves it on http://localhost:8787
```

The home page is written in `website/src/home.mjs`. The pages under `/docs`
are generated from `README.md` and `docs/`, so edit those files instead. The
home page takes its list of users from "Who uses Tofugraph" in `README.md`.
The build fails on a link to a page or heading that does not exist.

Every push to `main` publishes the site to GitHub Pages
(`.github/workflows/website.yml`). The job stores no credentials: GitHub gives
it a short-lived token for each run. To put an older version back, re-run its
job.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | the Worker: authentication and routing |
| `src/mcp.ts` | the Model Context Protocol endpoint for AI agents |
| `src/do/` | the Durable Objects |
| `src/lib/` | state parsing and merging, search, retention, crypto |
| `src/cli/` | the `tofugraph` command, including `deploy` |
| `src/manifest.ts` | compatibility date, bindings and migrations, shared by deploy and tests |
| `test/` | unit and end-to-end tests |
| `website/` | the website, [tofugraph.dev](https://tofugraph.dev) |

## Durable Object migrations

Add a new entry to `MIGRATIONS` in `src/manifest.ts` for each change to the
set of Durable Object classes. Never edit an entry that has been released.
`tofugraph deploy` applies the entries the deployed Worker has not seen.
