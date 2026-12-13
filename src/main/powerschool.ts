import { BrowserWindow, app, dialog, session } from 'electron'
import type { Session, WebContents } from 'electron'
import icon from '../../build/icon.png?asset'
import { AppError } from './db/connection'
import {
  FLAG_NAMES, POWERSCHOOL_HOME, applyCellOp, assignmentUrl, parseAssignmentUrl, cellMatches, cellTarget, describeCell, finalCommitSteps, matchRoster, nextCellOp,
  opSteps, returnSteps, rosterSignature
} from '@shared/powerschool'
import type { CellState, PowerSchoolLink, Step } from '@shared/powerschool'
import type { FillPhase, FillProgress, FillResult, PowerSchoolEvent, PowerSchoolPage, RosterStudent } from '@shared/types'
import {
  SCORE_COLUMN, assignmentNameScript, clickFlagScript, clickSaveScript, dirtyScript, firstCellPointScript, firstCellSelectedScript, hideOverlayScript,
  sheetScript, showOverlayScript, stepKeyEvents
} from './powerschoolPage'
import type { Sheet } from './powerschoolPage'
import { cellScript, isSignInPage, signInScript } from './powerschoolPage'
import { forgetSessionCookies, keepSessionCookies, savedLogin } from './powerschoolSecrets'

/**
 * PowerSchool (PowerTeacher Pro) in a window of its own, and the fill that types gradebook grades into it.
 *
 * The window uses its own persistent session (the gradebook window's session stays fully offline), may only talk to
 * CBE's servers and Duo (for the sign-in), has no preload and no access to the app's API. The gradebook only ever
 * reads the page (in an isolated world, so page scripts cannot interfere) and sends it keystrokes and one click,
 * through the Chrome DevTools protocol so typing does not depend on which window has the keyboard focus.
 */

const PARTITION = 'persist:powerschool'
/** CBE's servers and Duo (sign-in), plus what PowerTeacher Pro's pages load: PowerSchool's own design assets, and
 * jQuery, moment, underscore and handlebars from cdnjs (only its library folder). Analytics (e.g. aptrinsic.com) stay blocked. */
const ALLOWED_HOSTS = [/(^|\.)cbe\.ab\.ca$/i, /(^|\.)duosecurity\.com$/i, /(^|\.)duo\.com$/i, /^assets\.powerschool\.com$/i]
const ALLOWED_PREFIXES = ['https://cdnjs.cloudflare.com/ajax/libs/']
/** Pause between entries, so the page can move to the next cell after each one. */
const ENTRY_DELAY_MS = 80
const CHAR_DELAY_MS = 12
/** How long the score sheet may take to appear (sign-in waits do not count). */
const OPEN_TIMEOUT_MS = 45_000
const SAVE_TIMEOUT_MS = 60_000
const ISOLATED_WORLD = 1001
/** Most changes one cell can need is about four (score, two flags off, one on); more means PowerSchool isn't responding as expected. */
const MAX_CELL_OPS = 8

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------------------------------------------
// Session and window

function isAllowedUrl(raw: string): boolean {
  if (/^(data|blob|about|devtools):/i.test(raw)) return true
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:' && ALLOWED_PREFIXES.some((prefix) => url.href.startsWith(prefix))) return true
    return (url.protocol === 'https:' || url.protocol === 'wss:') && ALLOWED_HOSTS.some((host) => host.test(url.hostname))
  } catch {
    return false
  }
}

const blockedHosts = new Set<string>()
function logBlocked(raw: string): void {
  let host = raw
  try {
    host = new URL(raw).host
  } catch {
    // keep the raw text
  }
  if (blockedHosts.has(host)) return
  blockedHosts.add(host)
  console.warn(`[powerschool] blocked a request to ${host}`)
}

let configured: Session | null = null
/** Resolves once saved sign-in cookies are back in the session; nothing is loaded before then. */
let sessionReady: Promise<void> = Promise.resolve()
function powerSchoolSession(): Session {
  if (configured) return configured
  const ses = session.fromPartition(PARTITION)
  // Without the app and Electron tokens the user agent is plain Chrome's, which the sign-in pages expect.
  const name = app.getName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  ses.setUserAgent(ses.getUserAgent().replace(new RegExp(`\\s${name}/\\S+`), '').replace(/\sElectron\/\S+/, ''))
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  ses.webRequest.onBeforeRequest((details, callback) => {
    const ok = isAllowedUrl(details.url)
    if (!ok) logBlocked(details.url)
    callback({ cancel: !ok })
  })
  ses.on('will-download', (_event, item) => item.cancel())
  sessionReady = keepSessionCookies(ses, isAllowedUrl).catch((error: unknown) => console.warn('[powerschool] could not restore the session', error))
  configured = ses
  return ses
}

let win: BrowserWindow | null = null
/** Set while the fill deliberately leaves a page, so PowerSchool's "unsaved changes" guard does not ask. */
let allowUnload = false

function powerSchoolWindow(): BrowserWindow {
  if (win && !win.isDestroyed()) return win
  const w = new BrowserWindow({
    width: 1320, height: 900, minWidth: 900, minHeight: 600, title: 'PowerSchool', icon, autoHideMenuBar: true,
    webPreferences: { session: powerSchoolSession(), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: true }
  })
  const wc = w.webContents
  wc.setWindowOpenHandler(({ url }) => {
    console.warn(`[powerschool] blocked a new window for ${url}`)
    return { action: 'deny' }
  })
  const guard = (event: Electron.Event, url: string) => {
    if (!isAllowedUrl(url)) {
      logBlocked(url)
      event.preventDefault()
    }
  }
  wc.on('will-navigate', guard)
  wc.on('will-redirect', guard)
  // Electron ignores beforeunload prompts silently; ask the way a browser would.
  wc.on('will-prevent-unload', (event) => {
    if (allowUnload) return event.preventDefault()
    const choice = dialog.showMessageBoxSync(w, {
      type: 'question', buttons: ['Stay', 'Leave'], defaultId: 0, cancelId: 0,
      message: 'Leave this PowerSchool page?', detail: 'Changes you made may not be saved.'
    })
    if (choice === 1) event.preventDefault()
  })
  w.on('closed', () => {
    if (win === w) win = null
    if (job) job.cancelled = true
  })
  wc.on('did-finish-load', () => void fillSignIn(wc))
  // Where the window goes, in the terminal: the window has no address bar, and a blank page says nothing.
  wc.on('did-navigate', (_event, url, code) => console.log(`[powerschool] page ${shortUrl(url)} (HTTP ${code})`))
  wc.on('did-navigate-in-page', (_event, url, isMainFrame) => isMainFrame && console.log(`[powerschool] page ${shortUrl(url)}`))
  wc.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    // -3 is an aborted load, which every redirect and every fill's fresh reload causes.
    if (code !== -3) console.warn(`[powerschool] ${isMainFrame ? 'page' : 'frame'} failed to load: ${shortUrl(url)} (${description}, ${code})`)
  })
  wc.on('console-message', (details) => {
    if (details.level === 'error') console.warn(`[powerschool] page error: ${details.message.slice(0, 300)} (${shortUrl(details.sourceId)}:${details.lineNumber})`)
  })
  wc.on('render-process-gone', (_event, details) => console.warn(`[powerschool] page crashed: ${details.reason}`))
  // No address bar or menu: F5 / Ctrl+R reloads, Alt+Left / Alt+Right go back and forward.
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || job) return
    const key = input.key
    if (key === 'F5' || ((input.control || input.meta) && key.toLowerCase() === 'r')) wc.reload()
    else if (input.alt && key === 'ArrowLeft' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
    else if (input.alt && key === 'ArrowRight' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
    else return
    event.preventDefault()
  })
  void sessionReady.then(() => wc.loadURL(POWERSCHOOL_HOME)).catch(() => {})
  win = w
  return w
}

function showWindow(w: BrowserWindow): void {
  if (w.isMinimized()) w.restore()
  w.show()
  w.focus()
}

export function openPowerSchool(link?: PowerSchoolLink): void {
  if (job && link) throw new AppError('PowerSchool is being filled. Wait for it to finish, or cancel it first.')
  const w = powerSchoolWindow()
  if (link) void sessionReady.then(() => w.webContents.loadURL(assignmentUrl(link))).catch(() => {})
  showWindow(w)
}

export function closePowerSchool(): void {
  if (job) job.cancelled = true
  if (win && !win.isDestroyed()) {
    allowUnload = true
    win.destroy()
  }
  win = null
}

/** Closes the window and deletes everything the PowerSchool session stored (cookies, site storage, cache). */
export async function signOutOfPowerSchool(): Promise<void> {
  if (job) throw new AppError('PowerSchool is being filled. Wait for it to finish, or cancel it first.')
  closePowerSchool()
  const ses = powerSchoolSession()
  await sessionReady
  await ses.clearStorageData()
  await ses.clearCache()
  // After the cookie listener has saved the now-empty set, remove the file too.
  await sleep(1500)
  forgetSessionCookies()
}

const inPage = <T>(wc: WebContents, code: string): Promise<T> =>
  wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code }]) as Promise<T>

/** Host and path only: query strings on the sign-in pages carry one-time tokens. */
function shortUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.origin}${url.pathname}${url.hash.split('?')[0]}` : `${url.protocol}…`
  } catch {
    return '(no address)'
  }
}

/** Signing in by itself at most this often, so a rejected password is never retried in a loop. */
const AUTO_SUBMIT_INTERVAL_MS = 3 * 60_000
let lastAutoSubmit = 0

/** On CBE's ADFS sign-in page, fills in the saved username and password and signs in. Duo still needs approving. */
async function fillSignIn(wc: WebContents): Promise<void> {
  if (wc.isDestroyed() || !isSignInPage(wc.getURL())) return
  const login = await savedLogin()
  if (!login || wc.isDestroyed() || !isSignInPage(wc.getURL())) return
  const submit = Date.now() - lastAutoSubmit > AUTO_SUBMIT_INTERVAL_MS
  const result = await inPage<string>(wc, signInScript(login.username, login.password, submit)).catch(() => 'no-form')
  if (result === 'submitted') lastAutoSubmit = Date.now()
  const outcome = { submitted: 'filled in the saved sign-in and pressed Sign in', filled: 'filled in the saved sign-in (signed in by itself less than 3 minutes ago, so not pressing Sign in)', error: 'the page shows a sign-in error; not signing in automatically', 'no-form': 'no username/password form on this page' }[result] ?? result
  console.log(`[powerschool] sign-in page ${shortUrl(wc.getURL())}: ${outcome}`)
}

export async function currentPowerSchoolPage(): Promise<PowerSchoolPage | null> {
  if (!win || win.isDestroyed()) return null
  const wc = win.webContents
  const url = wc.getURL()
  if (!url.includes('score_assignment')) return { url, assignmentName: null }
  const name = await inPage<string>(wc, assignmentNameScript).catch(() => '')
  return { url, assignmentName: name || null }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading the score sheet

/** All student rows (rowKey null), or one assignment's. */
const readSheet = (wc: WebContents, rowKey: number | null): Promise<Sheet> => inPage<Sheet>(wc, sheetScript(rowKey))
const pageIsDirty = (wc: WebContents): Promise<boolean> => inPage<boolean>(wc, dirtyScript).catch(() => false)

/** Signed out: anywhere but the PowerSchool teacher app (the ADFS and Duo pages, or PowerSchool's own sign-in). */
function needsSignIn(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol === 'about:') return false
    return url.hostname !== new URL(POWERSCHOOL_HOME).hostname || /pw\.html|wstrust|sso|login/i.test(url.pathname)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Typing (Chrome DevTools protocol input events)

type Send = (method: string, params?: object) => Promise<unknown>

async function withInput<T>(wc: WebContents, fn: (send: Send) => Promise<T>): Promise<T> {
  const dbg = wc.debugger
  if (!dbg.isAttached()) {
    try {
      dbg.attach('1.3')
    } catch {
      throw new AppError('Could not type into the PowerSchool window. If its developer tools are open, close them and try again.')
    }
  }
  const send: Send = (method, params) => dbg.sendCommand(method, params as Record<string, unknown> | undefined)
  try {
    // Lets the page behave as focused even while another window is in front.
    await send('Emulation.setFocusEmulationEnabled', { enabled: true })
    return await fn(send)
  } finally {
    if (!wc.isDestroyed() && dbg.isAttached()) {
      await send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {})
      dbg.detach()
    }
  }
}

async function sendStep(send: Send, step: Step): Promise<void> {
  for (const chars of stepKeyEvents(step)) {
    for (const event of chars) await send('Input.dispatchKeyEvent', event)
    if ('text' in step) await sleep(CHAR_DELAY_MS)
  }
}

const showOverlay = (wc: WebContents) => inPage(wc, showOverlayScript)
const hideOverlay = (wc: WebContents) => (wc.isDestroyed() ? Promise.resolve() : inPage(wc, hideOverlayScript).catch(() => {}))

// ---------------------------------------------------------------------------------------------------------------
// The fill

export interface FillItem {
  assignmentId: number
  label: string
  link: PowerSchoolLink
  stems: number
  /** Value to type per gradebook student id (see fillValue). */
  values: Map<number, string>
  signature: string
}

export interface FillJob {
  courseId: number
  courseName: string
  students: RosterStudent[]
  items: FillItem[]
  getRosterAck: () => string | null
  setRosterAck: (signature: string) => void
  recordFilled: (assignmentId: number, signature: string) => void
  emit: (event: PowerSchoolEvent) => void
}

/** The current assignment cannot be filled; the run moves on to the next one. */
class ItemProblem extends Error {}
class Cancelled extends Error {}

let job: { cancelled: boolean } | null = null
export const fillRunning = (): boolean => job !== null

export function cancelFill(): void {
  if (job) job.cancelled = true
}

/** Starts the run in the background. Progress and the outcome are reported through job.emit. */
export function startFill(input: FillJob): void {
  if (job) throw new AppError('PowerSchool is already being filled. Wait for it to finish, or cancel it.')
  if (input.items.length === 0) throw new AppError('Choose at least one assignment to fill.')
  const state = { cancelled: false }
  job = state
  void runFill(input, state).finally(() => {
    job = null
  })
}

async function runFill(input: FillJob, state: { cancelled: boolean }): Promise<void> {
  const results: FillResult[] = []
  const w = powerSchoolWindow()
  await sessionReady
  showWindow(w)
  const wc = w.webContents
  let stopped = false
  for (const [index, item] of input.items.entries()) {
    if (stopped || state.cancelled) {
      results.push({ assignmentId: item.assignmentId, label: item.label, status: 'skipped', message: 'Not filled: the run stopped before this assignment.' })
      continue
    }
    const progress = (phase: FillPhase, extra: Partial<FillProgress> = {}) =>
      input.emit({ kind: 'progress', progress: { courseId: input.courseId, index, total: input.items.length, assignmentId: item.assignmentId, label: item.label, phase, ...extra } })
    const typed = { started: false }
    try {
      const message = await fillOne(input, item, w, wc, state, progress, typed)
      results.push({ assignmentId: item.assignmentId, label: item.label, status: 'done', message })
    } catch (error) {
      const destroyed = wc.isDestroyed()
      if (error instanceof Cancelled || state.cancelled || destroyed) {
        stopped = true
        results.push({
          assignmentId: item.assignmentId, label: item.label, status: 'cancelled',
          message: destroyed
            ? 'Stopped: the PowerSchool window was closed. Nothing was saved for this assignment.'
            : typed.started
              ? 'Stopped while typing. Nothing was saved: the partly filled sheet is still open in PowerSchool, unsaved.'
              : 'Cancelled before anything was typed.'
        })
      } else if (error instanceof ItemProblem) {
        results.push({ assignmentId: item.assignmentId, label: item.label, status: 'failed', message: error.message })
      } else {
        stopped = true
        if (!(error instanceof AppError)) console.error('[powerschool]', error)
        const text = error instanceof Error ? error.message : String(error)
        results.push({
          assignmentId: item.assignmentId, label: item.label, status: 'failed',
          message: typed.started ? `${text} Nothing was saved; the sheet is still open in PowerSchool for you to check.` : text
        })
      }
    } finally {
      await hideOverlay(wc)
    }
  }
  input.emit({ kind: 'finished', courseId: input.courseId, results })
}

async function fillOne(
  input: FillJob, item: FillItem, w: BrowserWindow, wc: WebContents, state: { cancelled: boolean },
  progress: (phase: FillPhase, extra?: Partial<FillProgress>) => void, typed: { started: boolean }
): Promise<string> {
  const check = () => {
    if (state.cancelled || wc.isDestroyed()) throw new Cancelled()
  }

  // 1. Leave whatever is open. Unsaved edits there are only discarded with the teacher's say-so.
  progress('opening')
  if (await pageIsDirty(wc)) {
    showWindow(w)
    const { response } = await dialog.showMessageBox(w, {
      type: 'warning', buttons: ['Cancel', 'Discard changes'], defaultId: 0, cancelId: 0,
      message: 'The page open in PowerSchool has unsaved changes.',
      detail: 'Discard them and start filling? Choose Cancel to go back and save them first.'
    })
    check()
    if (response !== 1) throw new Cancelled()
  }
  // A full page load for every assignment: no rows of the previous one can still be on screen, and a session that
  // expired while the window sat idle is noticed now.
  allowUnload = true
  try {
    await wc.loadURL('about:blank').catch(() => {})
  } finally {
    allowUnload = false
  }
  const { sheet, key } = await openSheet(w, wc, item.link, check, progress)

  // 2. Check the sheet before typing anything.
  progress('checking')
  const firstRow = sheet.rows[0]!
  if (!firstRow.cells.some((c) => c.col === SCORE_COLUMN)) {
    throw new ItemProblem('The PowerSchool sheet does not look as expected (no score column). Is it showing online work instead of scores?')
  }
  const stemCols = firstRow.cells.filter((c) => c.col !== SCORE_COLUMN).length
  if (stemCols !== item.stems) {
    throw new ItemProblem(
      `PowerSchool shows ${stemCols} stem column${stemCols === 1 ? '' : 's'} for this assignment but the gradebook has ${item.stems} stem${item.stems === 1 ? '' : 's'}.` +
        (stemCols === 0 ? ' If PowerSchool is hiding them, choose “Show Stems/Outcomes” from its ⚙ menu.' : ' Check the assignment’s stems and its PowerSchool link.')
    )
  }
  if (sheet.saveDisabled === false || sheet.dirty > 0) throw new ItemProblem('The PowerSchool sheet already has unsaved changes.')

  const match = matchRoster(sheet.rows.map((r) => r.name), input.students)
  if (match.rowStudents.every((id) => id === null)) {
    throw new AppError('None of the students in the PowerSchool class match this course’s students. Check that the assignment is linked to the right class.')
  }
  const signature = rosterSignature(match)
  if (signature !== null && signature !== input.getRosterAck()) {
    showWindow(w)
    const list = (names: string[]) => names.map((n) => `  • ${n}`).join('\n')
    const parts = [
      match.extraInPowerSchool.length ? `In PowerSchool but not in the gradebook (left as they are):\n${list(match.extraInPowerSchool)}` : '',
      match.missingFromPowerSchool.length ? `In the gradebook but not in PowerSchool (not entered):\n${list(match.missingFromPowerSchool)}` : '',
      `PowerSchool lists ${sheet.rows.length} student${sheet.rows.length === 1 ? '' : 's'}; ${input.courseName} has ${input.students.length}.`,
      'If you continue, you won’t be asked again for this course until the differences change.'
    ]
    const { response } = await dialog.showMessageBox(w, {
      type: 'warning', buttons: ['Cancel', 'Continue anyway'], defaultId: 0, cancelId: 0,
      title: 'Class lists don’t match',
      message: `The PowerSchool class list doesn’t match ${input.courseName}.`,
      detail: parts.filter(Boolean).join('\n\n')
    })
    check()
    if (response !== 1) throw new Cancelled()
    input.setRosterAck(signature)
  }
  const rowValues = match.rowStudents.map((id) => (id === null ? null : item.values.get(id) ?? null))
  const cols = firstRow.cells.map((c) => c.col)
  const rows = sheet.rows.length
  const id = key
  const where = (row: number, ci: number) => `${sheet.rows[row]!.name} (${ci === 0 ? 'Score' : cols[ci]!.replace(/Column$/, '')})`

  // 3. Select the top-left cell, then go through the sheet cell by cell, changing only what differs from the gradebook.
  progress('typing', { row: 0, rows })
  wc.setZoomFactor(1)
  await withInput(wc, async (send) => {
    const press = async (steps: Step[]) => {
      for (const step of steps) {
        check()
        await sendStep(send, step)
        await sleep(ENTRY_DELAY_MS)
      }
    }
    const point = await inPage<{ x: number; y: number } | null>(wc, firstCellPointScript(id))
    if (!point) throw new AppError('Could not find the first score cell in PowerSchool.')
    check()
    const mouse = { x: point.x, y: point.y, button: 'left', clickCount: 1 }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse })
    await sleep(500)
    const selected = await inPage<boolean>(wc, firstCellSelectedScript(id))
    if (!selected) throw new AppError('PowerSchool did not select the first score cell, so nothing was typed.')
    await showOverlay(wc)
    typed.started = true

    for (const [row, value] of rowValues.entries()) {
      const lastRow = row === rows - 1
      if (value !== null) {
        for (const [ci, col] of cols.entries()) {
          if (ci > 0) await press([{ key: 'Right' }])
          const target = cellTarget(value, ci === 0)
          let state: CellState = sheet.rows[row]!.cells[ci]!
          for (let ops = 0; ; ops++) {
            const op = nextCellOp(state, target)
            if (!op) break
            if (ops >= MAX_CELL_OPS) {
              throw new AppError(`Could not set ${where(row, ci)}: wanted ${describeCell(target)}, PowerSchool shows ${describeCell(state)}.`)
            }
            if (op.kind === 'toggle') {
              // Flags: the inspector's button for the selected cell. It takes effect at once, without the keyboard
              // focus being anywhere in particular, so read the cell straight back.
              check()
              const result = await inPage<string>(wc, clickFlagScript(op.flag))
              if (result !== 'clicked') {
                throw new AppError(
                  result === 'disabled'
                    ? `PowerSchool doesn’t offer the ${FLAG_NAMES[op.flag]} flag for ${where(row, ci)}.`
                    : 'Could not find PowerSchool’s score inspector (the panel with the flag buttons). Is it hidden?'
                )
              }
              await sleep(ENTRY_DELAY_MS + 120)
            } else {
              await press(opSteps(op))
              // When this was the last change the cell needs, moving on commits it (it is checked at the end).
              // Otherwise step off and back, and read the cell again before the next change.
              if (cellMatches(applyCellOp(state, op), target)) break
              const back = returnSteps(row, rows, ci, cols.length)
              if (back.length === 0) break
              await press(back)
              await sleep(150)
            }
            const read = await inPage<CellState | null>(wc, cellScript(id, row, col))
            if (!read) throw new AppError(`Lost track of ${where(row, ci)} in PowerSchool.`)
            state = read
          }
        }
        if (lastRow) await press(finalCommitSteps(rows, cols.length))
        else await press([{ key: 'Down' }, ...cols.slice(1).map((): Step => ({ key: 'Left' }))])
      } else if (!lastRow) {
        await press([{ key: 'Down' }])
      }
      progress('typing', { row: row + 1, rows })
    }
  })

  // 4. Read the sheet back and compare every cell with the gradebook. Nothing is saved on a mismatch.
  check()
  await sleep(600)
  const after = await readSheet(wc, id)
  const problems: string[] = []
  rowValues.forEach((value, row) => {
    if (value === null) return
    const r = after.rows[row]
    if (!r || r.name !== sheet.rows[row]!.name) {
      problems.push(`row ${row + 1} moved while typing`)
      return
    }
    const bad = r.cells.findIndex((cell, ci) => !cellMatches(cell, cellTarget(value, ci === 0)))
    if (bad >= 0) problems.push(`${where(row, bad)}: expected ${describeCell(cellTarget(value, bad === 0))}, shows ${describeCell(r.cells[bad]!)}`)
  })
  if (problems.length) {
    showWindow(w)
    const more = problems.length > 3 ? ` (and ${problems.length - 3} more)` : ''
    throw new AppError(`PowerSchool doesn’t match the gradebook, so nothing was saved. ${problems.slice(0, 3).join('; ')}${more}.`)
  }

  // 5. Save, and wait for PowerSchool to finish saving.
  check()
  progress('saving')
  await hideOverlay(wc)
  await inPage(wc, clickSaveScript)
  const deadline = Date.now() + SAVE_TIMEOUT_MS
  for (;;) {
    await sleep(400)
    if (wc.isDestroyed()) throw new Cancelled()
    const now = await readSheet(wc, key).catch(() => null)
    if (now && now.saveDisabled !== false && now.dirty === 0) break
    if (Date.now() > deadline) {
      showWindow(w)
      throw new AppError('PowerSchool did not finish saving. Check the PowerSchool window for a message.')
    }
  }
  input.recordFilled(item.assignmentId, item.signature)

  const filled = rowValues.filter((v) => v !== null).length
  const notes = [`Filled ${filled} student${filled === 1 ? '' : 's'} and saved.`]
  if (match.extraInPowerSchool.length) notes.push(`Left alone (not in the gradebook): ${match.extraInPowerSchool.join('; ')}.`)
  if (match.missingFromPowerSchool.length) notes.push(`Not in PowerSchool: ${match.missingFromPowerSchool.join('; ')}.`)
  return notes.join(' ')
}

/**
 * Opens the assignment's score page and waits until its rows are on screen and stable. When PowerSchool sends the
 * window to the sign-in pages, waits (without a time limit) for the teacher to sign in, then opens the page again.
 *
 * The rows' ids carry PowerSchool's own number for the assignment, which differs from the URL's assignmentId, so it
 * is learned here (the page was loaded from scratch, so rows on it belong to this URL) and used for every later read.
 */
async function openSheet(
  w: BrowserWindow, wc: WebContents, link: PowerSchoolLink, check: () => void,
  progress: (phase: FillPhase, extra?: Partial<FillProgress>) => void
): Promise<{ sheet: Sheet; key: number }> {
  const target = assignmentUrl(link)
  const go = () => void wc.loadURL(target).catch(() => {})
  go()
  let loadedAt = Date.now()
  let attempts = 1
  let signingIn = false
  let last = null as { key: number; count: number } | null
  let seen: string
  for (;;) {
    check()
    const url = wc.getURL()
    if (needsSignIn(url)) {
      if (!signingIn) {
        signingIn = true
        progress('signin')
        showWindow(w)
      }
      await sleep(500)
      continue
    }
    if (signingIn) {
      // Back from signing in: PowerSchool usually lands on its home page, so open the assignment again.
      signingIn = false
      progress('opening')
      go()
      loadedAt = Date.now()
      last = null
      await sleep(500)
      continue
    }
    const onTarget = parseAssignmentUrl(url)?.assignmentId === link.assignmentId
    const sheet = onTarget ? await readSheet(wc, null).catch(() => null) : null
    const keys = new Set(sheet?.rows.map((r) => r.key))
    seen = onTarget ? `${sheet?.rows.length ?? 0} student rows` : `a different page (${url})`
    if (sheet && sheet.rows.length > 0 && keys.size === 1) {
      const key = sheet.rows[0]!.key
      if (key > 0 && last?.key === key && last.count === sheet.rows.length) return { sheet, key }
      last = { key, count: sheet.rows.length }
      await sleep(600)
      continue
    }
    last = null
    if (!onTarget && Date.now() - loadedAt > 4000 && attempts < 4) {
      go()
      attempts++
      loadedAt = Date.now()
    }
    if (Date.now() - loadedAt > OPEN_TIMEOUT_MS) {
      throw new ItemProblem(
        `The assignment’s score sheet didn’t open in PowerSchool (after ${OPEN_TIMEOUT_MS / 1000} s it showed ${seen}). Check its PowerSchool link, and that you can open it in the PowerSchool window.`
      )
    }
    await sleep(250)
  }
}
