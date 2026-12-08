# Homey Sense Energy Monitor

Homey Pro app (`com.ericj.senseenergymonitor`, SDK 3) that brings a Sense
Energy Monitor's live power and energy totals into Homey. README.md covers the
architecture; docs/status.md is the running record of what has been verified on
real hardware, plus release state and candidate work.

## This repo is public

- Never commit or ship personal or home notes, handoffs, captures, credentials,
  tokens, account emails or monitor IDs. Home and cross-machine notes live in
  the private `EricJilot/home-hub` repo.
- Local-only files (`HANDOFF.md`, screenshots, `captures/`) must stay out of
  both git and app builds: check `.gitignore` and `.homeyignore` before
  publishing. A build once shipped HANDOFF.md by mistake.

## How to work here

- Work on a branch, with tests. Ask before merging to `main`, publishing to the
  Homey store, releasing to Test or Live, or anything else hard to undo.
- `npm install` runs `scripts/patch-sense-sdk.js` (postinstall). If the SDK
  fails to load or validation fails after a fresh install, re-run the patch.
- Before proposing a release: `npm test` and
  `npx homey app validate --level publish` must both pass.
- Run on the hub with `npx homey app run --remote`. On macOS the terminal needs
  Local Network permission (VS Code's terminal reports the hub as offline).
- Release: `homey app publish` bumps the version and writes the changelog;
  releasing a build to Test or Live is done in the Homey Developer Tools.
- Hardware checks: Homey Insights (through the Homey MCP) is the source of truth
  for meter growth and live power. Record results in docs/status.md, and tick a
  box only after it was actually observed on hardware.
- Keep docs/status.md current: update its "Where things stand" section when the
  release state changes.
