# Plan: mod update offers (launcher 0.8.0)

Design: `2026-12-09-mod-update-offers-design.md` (approved 2026-12-09: pop-up by default, automatic as a setting).

## Core (`src/core/`, tested)

1. `settings.js`: `modUpdates: 'ask' | 'auto' | 'off'`, default `'ask'`.
2. `mod-match.js`:
   - `updateOffer(plan, state)`: from a match plan for the installation's own version, say whether it
     is an update (at least one change to a newer version, or a mod turned back on), whether it is
     risky (major version jump, a mod turned off, a change to an older version, a pack held back by a
     file mod), and whether the player skipped exactly these versions. Lines for the pop-up leave out
     "installed from a file" notes.
   - The skip record lives in `mod-state.json` as `skippedUpdates: { "<id>": "<version>" }`
     (unknown-field-safe for launcher 0.7.0).
3. `launcher.js`:
   - `checkModUpdates({ force })`: for each installation with mods turned on, whose game is not
     running and that has been launched on the version it now resolves to (other cases already ask
     at Play), plan without downloading mod files and return the offers. `'off'` returns nothing
     unless forced. With `'auto'`, only risky offers are returned (the rest happen at Play).
   - `applyModUpdates(offers)`: apply each plan (re-checked against running games), clear its skips.
   - `skipModUpdates(offers)`: record the offered versions as skipped.
   - `launch()`: with `'auto'`, when the version did not change since the last launch, apply a
     non-risky, non-skipped update before starting (catalog as last fetched), log it and return
     `modsUpdated` lines for a note. Failures never stop the launch.
4. Tests in `test/mod-updates.test.js`.

## Main and window

5. `main.js`/`preload.js`: `checkModUpdates`, `applyModUpdates`, `skipModUpdates`.
6. `app.js`: setting in Settings; pop-up after the game-update check at start, every 6 hours and on
   "Check for updates"; buttons Not now / Skip these versions / Update, plus a "Don't ask again,
   always update" tick box; a note after Play when mods were updated automatically.
7. Check the window by driving it with Playwright (xvfb) and screenshots.

## Docs

8. Launcher `CLAUDE.md` (layout line for mod updates), `docs/` if a format changes (mod-state.json
   gets a field), the handoff's Decisions after review.
