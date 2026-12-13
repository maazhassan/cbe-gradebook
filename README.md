# CBE Gradebook

Offline desktop gradebook for a Grade 8 ELA / Social Studies teacher (Calgary, AB). Enter raw scores once per course; PowerSchool grades (1–4) and weighted stem averages are always _derived_, never stored. All data lives in a local SQLite file. There is no account, telemetry or cloud component; the only network access is the separate PowerSchool window (see below).

## Features

- **Gradebooks**: course selector with three synchronized tabs — _Raw Scores_ (the only editable view), _PowerSchool Grades_, _Weighted Stem Averages_ (both read-only). Inline cell editing (Tab/Shift+Tab, Enter saves and moves down, Esc cancels, blur saves, arrows move), saved/saving/error indicator, add/edit/archive assignments, add or create students without leaving the page, CSV export of the current tab.
- **Students**: searchable list, add/edit/archive/reactivate, course enrolment, three autosaving report-card comments, and a read-only dashboard of grades and stem averages across every course (archived/inactive history is labelled). Roster CSV import with preview and duplicate review.
- **Courses**: add/rename/archive/reactivate; stems come from the subject in the database.
- **Settings / Backups**: database location, create/restore backup, learning-stem management (add, rename, reorder, deactivate — never hard-deleted).
- **Fill PowerSchool**: see below.

## Filling PowerSchool

1. **Open PowerSchool** (Gradebooks header) opens PowerTeacher Pro in its own window. Sign in there (ADFS + Duo). The sign-in is remembered between launches for as long as PowerSchool/ADFS allow: Chromium only keeps cookies that have an expiry date, so the app saves the ADFS/PowerSchool *session* cookies itself (encrypted with the system keyring via `safeStorage`, in `powerschool-session.bin` next to the database) and puts them back before the window loads. Optionally, **Settings → PowerSchool** saves your username and password (encrypted the same way, `powerschool-login.bin`); they are filled into CBE's ADFS page (`https://adfsfba.cbe.ab.ca/adfs/…` only) and submitted, at most once every 3 minutes and never while the page shows a sign-in error, so a wrong password is not retried. Duo still needs approving. Neither file is part of the database or its backups; without a real keyring (Linux `basic_text`) nothing is saved. _Sign out of PowerSchool…_ deletes the window's cookies and stored session.
2. **Link** each assignment: open its score page in the PowerSchool window, then in the assignment's settings click _Use page open in PowerSchool_ (or paste a `…/score_assignment?sectionId=…&assignmentId=…` URL). The first link sets the course's PowerSchool class; later links must be in the same class, and a PowerSchool assignment can only be linked once.
3. **Fill**: the _⇪ Fill_ button on an assignment (PowerSchool Grades tab), or **Fill PowerSchool…** for a checklist (quick picks: new and changed / all ready / none). Only linked assignments with a score, M or E for every student can be filled.

For each assignment the fill: opens the score page with a full reload (so nothing of the previous assignment is on screen and an expired session is noticed; if PowerSchool sends the window to sign in, it waits for you and then carries on), and learns the number PowerSchool tags that sheet's rows with (it differs from the URL's `assignmentId`) → reads the class list and matches it to the gradebook by "Last, First" (case, accents and punctuation ignored; middle names tolerated when unambiguous) → checks that PowerSchool shows as many stem columns as the assignment has stems → clicks the top-left cell and goes through the sheet cell by cell, changing only what differs from the gradebook (PowerSchool rows with no gradebook student are passed over) → reads every cell back, score and flags, and compares → clicks **Save Scores** and waits until PowerSchool has saved → records what was filled, so the assignment shows "changed since filled" when a grade, mark, the roster, the stems or the link changes.

- **Cells are diffed, not cleared.** Each cell's score text and flag icons are read first. A number is typed over the old one and Backspace clears a score (exempt); flags (collected, late, missing, exempt, absent, incomplete) are toggled by clicking the score inspector's flag button for the selected cell, which doesn't depend on where the keyboard focus is (typing the `co` hotkey into a Collected-only score column did nothing). After a typed change that is followed by another, the fill steps off the cell and back (Enter + Up, or Up + Down on the last row); after every flag click and every such step it reads the cell again before the next change, so PowerSchool side effects are noticed. The score column only gets the collected flag (off for missing); stem columns get the grade, late/incomplete/missing/exempt as in the gradebook (late and incomplete can be on together), and absent turned off. An unchanged sheet gets no changes at all.
- **Class-list differences** (students only in PowerSchool, or only in the gradebook) show a warning with the names; _Continue anyway_ is remembered per course until the differences change.
- **Cancel** (in the banner) stops between keystrokes. An assignment stopped part-way, or whose read-back does not match, is **not saved**: the sheet stays open in PowerSchool for you to inspect; the next fill offers to discard it. Other problems (link doesn't open, stem count differs) skip that assignment and the run continues; a summary lists every assignment's outcome.
- The PowerSchool window has no address bar: F5 / Ctrl+R (⌘R) reloads it, Alt+Left / Alt+Right go back and forward.
- While typing, a see-through cover over the PowerSchool page blocks stray clicks. The fill resets that window's zoom to 100% so the click lands on the right cell.
- PowerSchool markup the fill relies on lives in `src/main/powerschoolPage.ts`, if PowerSchool changes its pages.

## Grading rules (src/shared/grading.ts)

- Percent = score / max × 100 (never rounded before comparing). ≥90 → 4, ≥70 → 3, ≥50 → 2, else 1. Blank score → blank (not zero).
- Stem average = Σ(grade × weight) / Σ(weight) over that student's _graded_ assignments linked to the stem, rounded half-up to 2 decimals; blank if nothing graded. Weights are relative, and an assignment with several stems counts fully toward each.
- Scores must be between 0 and max inclusive; max points > 0; weight is an integer ≥ 1.
- A numeric score can be marked late (`26L`), incomplete (`26I`) or both (`26LI`). Neither mark changes the grade or the averages. Missing (`M`) and exempt (`E`) take no marks.

## Architecture

```
src/shared/     pure TypeScript: grading rules, CSV, CSV export builders, PowerSchool links/roster matching/keystrokes, IPC types (used by main + renderer + tests)
src/main/       Electron main process: SQLite (node:sqlite), migrations, backup/restore, services, zod-validated IPC, PowerSchool window + fill
src/preload/    contextBridge exposing ONLY the named operations in API_METHODS (no SQL, no Node)
src/renderer/   React UI (plain CSS, no state library)
tests/          Vitest: grading, CSV, services (against real SQLite), migrations, backup/restore
```

- Security: `contextIsolation` on, `nodeIntegration` off, renderer sandboxed, strict CSP (`default-src 'none'`, no remote anything), navigation/new windows denied, every non-local network request cancelled, all IPC arguments validated with zod.
- PowerSchool window: a separate persistent session (`persist:powerschool`), so the gradebook window's session stays fully offline. No preload and no app API; HTTPS only, and only to `*.cbe.ab.ca`, `*.duosecurity.com`, `*.duo.com`, `assets.powerschool.com` and `cdnjs.cloudflare.com/ajax/libs/` (PowerTeacher Pro loads jQuery etc. from there); everything else, such as PowerSchool's analytics, is cancelled and logged once per host as `[powerschool] blocked …`. The terminal also logs each page the window opens (`[powerschool] page …`, host and path only), failed loads, page errors and what the saved sign-in did; permissions, downloads and new windows denied; a plain Chrome user agent. The app reads the page in an isolated world and types through the Chrome DevTools protocol (`webContents.debugger`), so it does not depend on window focus or OS input tools.
- Database access is only in the main process, with prepared statements, foreign keys on, and transactions for multi-step writes. Cross-table rules (score ≤ max, student belongs to the course, stems match the course's subject, subject immutability) are also enforced by SQL triggers as a backstop to the service checks.
- Derived values are computed in the renderer/export code from raw data using the same functions that the tests cover, so the three views, the dashboard and CSV exports cannot disagree.
- **SQLite driver**: Node's built-in `node:sqlite` (Electron 45 bundles Node 24), instead of `better-sqlite3`. This avoids any native-module rebuilding for Electron vs. Node, and tests run on the same engine as the app. Trade-off: `node:sqlite` is flagged "active development" upstream; Electron is pinned to an exact version so its behaviour can't shift under you.
- Not implemented (by design for this version): any Google/LLM integration, or writing to PowerSchool other than by typing into its score sheet.

## Commands

```sh
npm install
npm run dev            # Electron + Vite with hot reload
npm test               # Vitest
npm run typecheck      # tsc for main/shared/tests and for the renderer
npm run lint
npm run build          # typecheck + production build into out/
npm run start          # run the production build
npm run check          # typecheck + lint + tests + build
npm run package:linux  # unpacked Linux app in release/
npm run package:mac    # .dmg and .zip
```

If your shell exports `ELECTRON_RUN_AS_NODE=1` (some tooling does), `npm run dev` will crash with "Cannot read properties of undefined (reading 'isPackaged')". Run `env -u ELECTRON_RUN_AS_NODE npm run dev`.

## Data location and backups

- Database: `gradebook.sqlite` in Electron's `userData` folder (Linux: `~/.config/<app name>/`, macOS: `~/Library/Application Support/<app name>/`; the app name is `cbe-gradebook` in dev and `CBE Gradebook` when packaged). The exact path is shown in **Settings / Backups**.
- Automatic safety backups go to `backups/` next to it (`pre-migration-*` before schema upgrades and `pre-restore-*` before restores; newest 10 of each kept, the only backup is never deleted).
- **Create backup**: pick a file; the app writes a consistent single-file copy (`VACUUM INTO`) and verifies it.
- **Restore backup**: pick a file → native confirmation → the file is checked (SQLite integrity check, foreign-key check, this app's tables, schema version not newer than the app) → your current data is saved to a `pre-restore-*` safety backup → the database is swapped and reopened (older backups are upgraded by the normal migration path) → the UI reloads. Invalid files are rejected and current data is left untouched; if the swap fails the previous data is put back.
- Supported import paths: database backups and roster CSV (`first_name,last_name` header, extra columns ignored). Arbitrary old spreadsheets are not imported.

## Migrations

Forward-only, in `src/main/db/migrations.ts`, versioned with `PRAGMA user_version`. To change the schema, **append** a migration; never edit a released one. On start: a newer-than-known database is refused untouched; if migrations are pending and data exists, a verified `pre-migration-*` backup is written first; all pending migrations then run in one transaction, so a failure rolls everything back and shows a clear error (the app does not start on a half-migrated database). Don't use `PRAGMA foreign_keys` or `BEGIN/COMMIT` inside migration SQL.

## macOS packaging notes

Run `npm run package:mac` on a Mac (no native modules, so no rebuild step). Unsigned builds trigger Gatekeeper: right-click → Open the first time, or sign/notarise with an Apple developer account (set `CSC_LINK`/`CSC_KEY_PASSWORD` and the notarisation variables for electron-builder).

## Verification status

- Passing: unit/integration tests, both type-checks, ESLint, production build, `electron-builder --linux dir`.
- Manually exercised on Linux and macOS via the built app and dev mode: course/student/assignment creation, grid entry with valid and invalid scores, derived views, comment autosave (including flush when switching students), restart persistence.
- PowerSchool fill: page scripts checked in Electron against saved PowerTeacher Pro score pages (blank and filled: rows, names, columns, every flag, clean/dirty state, first-cell click, flag buttons, keystroke order, the ADFS fill). Exercised against live PowerSchool on Linux: single and multi-assignment fill (including Collected), the class-list warning and "continue anyway", sign-in kept across restarts. Not yet on macOS.
