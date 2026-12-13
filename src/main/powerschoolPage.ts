// What the fill sends to the PowerSchool page: scripts run in an isolated world (they see the page's DOM, not its
// JavaScript), and keyboard events for the Chrome DevTools protocol. They only depend on PowerTeacher Pro's markup,
// so if PowerSchool changes its pages, this is the file to update. Pure data, no Electron.

import type { CellState, Key, Step } from '@shared/powerschool'

/** The first column of the score sheet; every other column is a stem. */
export const SCORE_COLUMN = 'scoreColumn'

/**
 * `key` is the number at the end of the row's id ("std31746821_asgmt5304972" -> 5304972). It identifies the
 * assignment in this class but is NOT the assignmentId in the page's URL, so it is learned from the page itself.
 */
export interface SheetRow { key: number; name: string; cells: ({ col: string } & CellState)[] }
export interface Sheet { url: string; rows: SheetRow[]; saveDisabled: boolean | null; dirty: number }

const TEXT = `const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim();`

/**
 * A flag is on when its icon in the cell is showing (PowerTeacher Pro hides the others with ng-hide). The icon for
 * each flag code (see FLAGS).
 */
const FLAG_ICONS: Record<string, string> = {
  co: 'ps-check-green', la: 'ps-late-flag', mi: 'ps-missing-flag', ex: 'ps-exempt-flag-purple', ab: 'ps-absent-flag', in: 'ps-incomplete-flag'
}
/** Defines cell(td) -> { col, text, flags } in the page. */
const CELL = `const icons = ${JSON.stringify(FLAG_ICONS)};
  const cell = (td) => ({
    col: td.getAttribute('cell-col-id') || '',
    text: text(td.querySelector('var')),
    flags: Object.keys(icons).filter((f) => { const el = td.querySelector('.' + icons[f]); return !!el && !el.classList.contains('ng-hide'); })
  });`
/** Student rows; with a row key, only the rows of that assignment (their ids end in "_asgmt<key>"). */
const rowsOf = (rowKey: number | null): string =>
  `#score-entry-grid tbody tr[id^="std"]${rowKey === null ? '[id*="_asgmt"]' : `[id$="_asgmt${Math.trunc(rowKey)}"]`}`

/** Evaluates to a Sheet: every student row, or with a row key only that assignment's. */
export const sheetScript = (rowKey: number | null): string => `(() => {
  ${TEXT}
  ${CELL}
  const save = document.getElementById('footer-save-button');
  return {
    url: location.href,
    rows: [...document.querySelectorAll(${JSON.stringify(rowsOf(rowKey))})].map((r) => ({
      key: Number((/_asgmt(\\d+)$/.exec(r.id) || [])[1] || 0),
      name: text(r.querySelector('.student-name')),
      cells: [...r.querySelectorAll('td[cell-col-id]')].map(cell)
    })),
    saveDisabled: save ? save.disabled : null,
    dirty: document.querySelectorAll('#score-entry-grid .dirty-cell').length
  };
})()`

/** Evaluates to one cell's { col, text, flags } (row: 0-based among this assignment's rows), or null. */
export const cellScript = (rowKey: number, row: number, col: string): string => `(() => {
  ${TEXT}
  ${CELL}
  const r = document.querySelectorAll(${JSON.stringify(rowsOf(rowKey))})[${Math.trunc(row)}];
  const td = r && [...r.querySelectorAll('td[cell-col-id]')].find((td) => td.getAttribute('cell-col-id') === ${JSON.stringify(col)});
  return td ? cell(td) : null;
})()`

/** Evaluates to true when the page has unsaved edits (Save Scores is enabled, or cells are marked changed). */
export const dirtyScript = `(() => {
  const save = document.getElementById('footer-save-button');
  return (!!save && !save.disabled) || document.querySelectorAll('.dirty-cell').length > 0;
})()`

/** Evaluates to the assignment's name on a score page, or ''. */
export const assignmentNameScript = `(() => { ${TEXT} return text(document.getElementById('assignmentHeader')); })()`

const firstCell = (rowKey: number): string =>
  `document.querySelector(${JSON.stringify(`${rowsOf(rowKey)} td[cell-col-id="${SCORE_COLUMN}"]`)})`

/** Scrolls the top-left cell into view; evaluates to its centre in viewport coordinates, or null. */
export const firstCellPointScript = (rowKey: number): string => `(() => {
  const td = ${firstCell(rowKey)};
  if (!td) return null;
  td.scrollIntoView({ block: 'center', inline: 'nearest' });
  const r = td.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
})()`

/** Evaluates to true once the top-left cell is selected for editing (highlighted, or the score keypad is showing). */
export const firstCellSelectedScript = (rowKey: number): string => `(() => {
  const td = ${firstCell(rowKey)};
  const keypad = document.querySelector('.keypad2');
  return !!td && (td.classList.contains('highlight') || (!!keypad && !keypad.classList.contains('ng-hide')));
})()`

export const clickSaveScript = `document.getElementById('footer-save-button')?.click()`

/** The score inspector's button for each flag code. They act on the selected cell. */
const FLAG_BUTTONS: Record<string, string> = {
  co: 'keypad-flag-collected-button', la: 'keypad-flag-late-button', mi: 'keypad-flag-missing-button',
  ex: 'keypad-flag-exempt-button', ab: 'keypad-flag-absent-button', in: 'keypad-flag-incomplete-button'
}

/**
 * Clicks the inspector's button for a flag, toggling it on the selected cell. Evaluates to 'clicked', 'disabled'
 * (PowerSchool doesn't offer that flag for the cell) or 'missing'. A script click does not move the keyboard focus,
 * so typing carries on in the cell afterwards.
 */
export const clickFlagScript = (flag: string): string => `(() => {
  const button = document.getElementById(${JSON.stringify(FLAG_BUTTONS[flag] ?? '')});
  if (!button) return 'missing';
  if (button.disabled) return 'disabled';
  button.click();
  return 'clicked';
})()`

const OVERLAY_ID = 'cbe-gradebook-fill-overlay'

/** A see-through cover over the page while typing, so a stray click cannot move the cursor to another cell. */
export const showOverlayScript = `(() => {
  if (document.getElementById('${OVERLAY_ID}')) return;
  const cover = document.createElement('div');
  cover.id = '${OVERLAY_ID}';
  cover.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:wait;background:rgba(255,255,255,0.05)';
  const note = document.createElement('div');
  note.textContent = 'CBE Gradebook is typing scores. Please don’t click or type here. Cancel from the gradebook window.';
  note.style.cssText = 'position:absolute;top:8px;left:50%;transform:translateX(-50%);background:#1f6f78;color:#fff;padding:6px 14px;border-radius:6px;font:14px system-ui,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.25)';
  cover.appendChild(note);
  document.body.appendChild(cover);
})()`

export const hideOverlayScript = `document.getElementById('${OVERLAY_ID}')?.remove()`

// ---------------------------------------------------------------------------------------------------------------
// Keyboard events (Input.dispatchKeyEvent parameters)

const SPECIAL_KEYS: Record<Key, { key: string; code: string; vk: number; text?: string }> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  Up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  Right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 }
}

const SHIFT = 8

function charKey(ch: string): { key: string; code: string; vk: number; modifiers: number } {
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, vk: 48 + Number(ch), modifiers: 0 }
  if (/^[a-z]$/i.test(ch)) {
    const upper = ch.toUpperCase()
    return { key: ch, code: `Key${upper}`, vk: upper.charCodeAt(0), modifiers: ch === upper ? SHIFT : 0 }
  }
  if (ch === '.') return { key: '.', code: 'Period', vk: 190, modifiers: 0 }
  throw new Error(`Cannot type “${ch}” into PowerSchool.`)
}

/** Key down and key up for each key press in a step: one press for a key, one per character for text. */
export function stepKeyEvents(step: Step): Record<string, unknown>[][] {
  if ('key' in step) {
    const k = SPECIAL_KEYS[step.key]
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk }
    const down = k.text ? { ...base, type: 'keyDown', text: k.text, unmodifiedText: k.text } : { ...base, type: 'rawKeyDown' }
    return [[down, { ...base, type: 'keyUp' }]]
  }
  return [...step.text].map((ch) => {
    const k = charKey(ch)
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: k.modifiers }
    return [{ ...base, type: 'keyDown', text: ch, unmodifiedText: ch }, { ...base, type: 'keyUp' }]
  })
}

// ---------------------------------------------------------------------------------------------------------------
// CBE's ADFS sign-in page

/** Where the saved sign-in may be filled in: CBE's ADFS sign-in pages only. */
export const isSignInPage = (raw: string): boolean => {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && url.hostname === 'adfsfba.cbe.ab.ca' && url.pathname.toLowerCase().startsWith('/adfs/')
  } catch {
    return false
  }
}

/**
 * Fills the ADFS username and password fields (standard ADFS ids, with fallbacks) and, with `submit`, presses Sign in.
 * Evaluates to 'no-form' (not a sign-in form, e.g. the Duo step), 'error' (the page shows a sign-in error, so nothing is
 * filled: retrying a wrong password could lock the account), 'filled' or 'submitted'.
 */
export const signInScript = (username: string, password: string, submit: boolean): string => `(() => {
  const user = document.getElementById('userNameInput') || document.querySelector('input[name="UserName"]');
  const pass = document.getElementById('passwordInput') || document.querySelector('input[type="password"]');
  if (!user || !pass) return 'no-form';
  const error = document.getElementById('errorText');
  if (error && error.textContent.trim()) return 'error';
  const setValue = (el, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  setValue(user, ${JSON.stringify(username)});
  setValue(pass, ${JSON.stringify(password)});
  if (!${submit ? 'true' : 'false'}) return 'filled';
  const button = document.getElementById('submitButton') || (pass.form && pass.form.querySelector('[type="submit"]'));
  if (button) button.click();
  else if (pass.form) pass.form.submit();
  else return 'filled';
  return 'submitted';
})()`
