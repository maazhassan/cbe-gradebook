// Pure PowerSchool (PowerTeacher Pro) helpers shared by the main process (which drives the PowerSchool window) and
// the renderer (which shows what can be filled). No Electron, React or SQL here.

import { ScoreIndex, toPowerSchoolGrade } from './grading'
import type { ScoreMarks } from './grading'
import type { CourseGradebook, GradebookAssignment, RosterStudent } from './types'

export const POWERSCHOOL_ORIGIN = 'https://sis.cbe.ab.ca'
export const POWERSCHOOL_HOME = `${POWERSCHOOL_ORIGIN}/teachers/index.html`

export interface PowerSchoolLink {
  sectionId: number
  assignmentId: number
}

/**
 * Reads the section and assignment ids out of a PowerTeacher Pro score page URL, e.g.
 * https://sis.cbe.ab.ca/teachers/index.html#/classes/assignments/score_assignment?sectionId=1547299&assignmentId=3401745
 * Returns null for anything else.
 */
export function parseAssignmentUrl(text: string): PowerSchoolLink | null {
  let url: URL
  try {
    url = new URL(text.trim())
  } catch {
    return null
  }
  if (url.origin !== POWERSCHOOL_ORIGIN || !url.pathname.startsWith('/teachers/')) return null
  // The app routes inside the hash: "#/classes/assignments/score_assignment?sectionId=…&assignmentId=…".
  const [route, query = ''] = url.hash.replace(/^#/, '').split('?')
  if (!route || !/\/score_assignment\/?$/.test(route)) return null
  const params = new URLSearchParams(query)
  const sectionId = positiveInt(params.get('sectionId'))
  const assignmentId = positiveInt(params.get('assignmentId'))
  return sectionId && assignmentId ? { sectionId, assignmentId } : null
}

const positiveInt = (value: string | null): number | null =>
  value && /^\d{1,15}$/.test(value) && Number(value) > 0 ? Number(value) : null

export function assignmentUrl(link: PowerSchoolLink): string {
  return `${POWERSCHOOL_HOME}#/classes/assignments/score_assignment?sectionId=${link.sectionId}&assignmentId=${link.assignmentId}`
}

// ---------------------------------------------------------------------------------------------------------------
// What gets typed

/**
 * What one student's cells should hold: the PowerSchool grade ("3"), followed by L when late and I when incomplete
 * ("3L", "3I", "3LI"), or MI (missing: the grade 1 with the missing flag) or EX (exempt).
 */
export function fillValue(score: number | 'M' | 'E', marks: ScoreMarks, maxPoints: number): string {
  if (score === 'M') return 'MI'
  if (score === 'E') return 'EX'
  return `${toPowerSchoolGrade(score, maxPoints)}${marks.late ? 'L' : ''}${marks.incomplete ? 'I' : ''}`
}

export type FillStatus =
  | { kind: 'unlinked' }
  | { kind: 'incomplete'; empty: number }
  | { kind: 'ready'; values: [studentId: number, value: string][]; signature: string; changed: boolean }

/** Whether an assignment can be filled, and if so the value for every student and a signature of the whole sheet. */
export function fillStatus(gb: CourseGradebook, a: GradebookAssignment, idx = new ScoreIndex(gb.scores)): FillStatus {
  if (a.psAssignmentId === null || gb.course.powerSchoolSectionId === null) return { kind: 'unlinked' }
  const empty = gb.students.filter((s) => idx.get(s.id, a.id) === null).length
  if (empty > 0 || gb.students.length === 0) return { kind: 'incomplete', empty }
  const values = gb.students.map((s): [number, string] => [s.id, fillValue(idx.get(s.id, a.id)!, idx.marks(s.id, a.id), a.maxPoints)])
  const signature = fillSignature(a.psAssignmentId, a.stemIds.length, values)
  return { kind: 'ready', values, signature, changed: signature !== a.psFilledSignature }
}

/** Changes whenever anything that would be typed changes (a grade, a late/missing mark, the roster, the stems, the link). */
export function fillSignature(psAssignmentId: number, stems: number, values: [number, string][]): string {
  const text = `${psAssignmentId}|${stems}|` + [...values].sort((x, y) => x[0] - y[0]).map(([id, v]) => `${id}=${v}`).join(';')
  return fnv1a(text)
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

// ---------------------------------------------------------------------------------------------------------------
// Matching the PowerSchool class list to the gradebook roster

/** "O'Brien-Smith" -> "obriensmith": case, accents, spaces and punctuation are ignored. */
const squash = (text: string): string =>
  text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '')
const firstWord = (text: string): string => squash(text.trim().split(/\s+/)[0] ?? '')

/** PowerSchool shows "Last, First". Without a comma, the whole text is treated as the last name. */
function splitPsName(name: string): { last: string; first: string } {
  const comma = name.indexOf(',')
  return comma < 0 ? { last: name, first: '' } : { last: name.slice(0, comma), first: name.slice(comma + 1) }
}

export const studentLabel = (s: RosterStudent): string => `${s.lastName}, ${s.firstName}`

export interface RosterMatch {
  /** For each PowerSchool row, the gradebook student it belongs to (null: not in the gradebook, left alone). */
  rowStudents: (number | null)[]
  /** PowerSchool rows with no gradebook student. */
  extraInPowerSchool: string[]
  /** Gradebook students with no PowerSchool row (their grades are not entered). */
  missingFromPowerSchool: string[]
}

/**
 * Exact "last, first" matches first; then, for whoever is left, the same last name and the same first word of the
 * first name (middle names), but only where that pairing is unambiguous on both sides.
 */
export function matchRoster(psNames: string[], students: RosterStudent[]): RosterMatch {
  const rowStudents: (number | null)[] = psNames.map(() => null)
  const used = new Set<number>()
  const pass = (key: (last: string, first: string) => string) => {
    const gbKeys = new Map<string, number[]>()
    for (const s of students) {
      if (used.has(s.id)) continue
      const k = key(s.lastName, s.firstName)
      gbKeys.set(k, [...(gbKeys.get(k) ?? []), s.id])
    }
    const psKeys = new Map<string, number[]>()
    psNames.forEach((name, row) => {
      if (rowStudents[row] !== null) return
      const { last, first } = splitPsName(name)
      const k = key(last, first)
      psKeys.set(k, [...(psKeys.get(k) ?? []), row])
    })
    for (const [k, rows] of psKeys) {
      const ids = gbKeys.get(k)
      if (!ids || ids.length !== rows.length) continue
      // Same count on both sides: pair them in order (identical names, so either pairing types the same name).
      rows.forEach((row, i) => {
        rowStudents[row] = ids[i]!
        used.add(ids[i]!)
      })
    }
  }
  pass((last, first) => `${squash(last)}|${squash(first)}`)
  pass((last, first) => `${squash(last)}|${firstWord(first)}`)
  return {
    rowStudents,
    extraInPowerSchool: psNames.filter((_, row) => rowStudents[row] === null),
    missingFromPowerSchool: students.filter((s) => !used.has(s.id)).map(studentLabel)
  }
}

/** Identifies a particular set of differences, so a "continue anyway" is remembered until the difference changes. */
export function rosterSignature(match: RosterMatch): string | null {
  if (match.extraInPowerSchool.length === 0 && match.missingFromPowerSchool.length === 0) return null
  return fnv1a(
    JSON.stringify([[...match.extraInPowerSchool].map(squash).sort(), [...match.missingFromPowerSchool].map(squash).sort()])
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Score sheet cells: what one shows, what it should show, and the keystrokes in between

/**
 * Flags as PowerTeacher Pro's hotkeys name them. Typing a code into a cell toggles that flag; typing a number
 * replaces the score; Backspace deletes a character of it.
 */
export const FLAGS = ['co', 'la', 'mi', 'ex', 'ab', 'in'] as const
export type Flag = (typeof FLAGS)[number]
export const FLAG_NAMES: Record<Flag, string> = { co: 'collected', la: 'late', mi: 'missing', ex: 'exempt', ab: 'absent', in: 'incomplete' }

/** What a cell shows: its score text ('' for none) and the flags that are on. */
export interface CellState {
  text: string
  flags: Flag[]
}

/** What a cell should show. A null text, or a flag left out, is not managed (left as it is). */
export interface CellTarget {
  text: string | null
  flags: Partial<Record<Flag, boolean>>
}

/**
 * The sheet has one row per student and (stems + 1) columns. The first column is the "collected" marker (off for a
 * missing assignment; nothing else is set there). Every other column holds the grade: late and incomplete add their
 * flags (together if both), missing is the grade 1 with the missing flag, exempt has no grade and the exempt flag.
 * Absent is always turned off (the gradebook has no such mark), so the sheet matches the gradebook exactly.
 */
export function cellTarget(value: string, scoreColumn: boolean): CellTarget {
  if (scoreColumn) return { text: null, flags: { co: value !== 'MI' } }
  const graded = /^(\d+)(L?)(I?)$/.exec(value)
  const text = value === 'EX' ? '' : value === 'MI' ? '1' : graded ? graded[1]! : value
  const late = !!graded?.[2]
  const incomplete = !!graded?.[3]
  return { text, flags: { la: late, mi: value === 'MI', ex: value === 'EX', ab: false, in: incomplete } }
}

const sameText = (shown: string, wanted: string): boolean => {
  if (shown === wanted) return true
  const a = Number(shown)
  const b = Number(wanted)
  return shown !== '' && wanted !== '' && Number.isFinite(a) && Number.isFinite(b) && a === b
}

export function cellMatches(state: CellState, target: CellTarget): boolean {
  if (target.text !== null && !sameText(state.text, target.text)) return false
  return FLAGS.every((f) => target.flags[f] === undefined || state.flags.includes(f) === target.flags[f])
}

export type CellOp = { kind: 'type'; text: string } | { kind: 'clear'; count: number } | { kind: 'toggle'; flag: Flag }

/**
 * The next change to make, or null when the cell already matches. The score first (as the old macro typed it:
 * grade, then marker), then flags to turn off, then flags to turn on.
 */
export function nextCellOp(state: CellState, target: CellTarget): CellOp | null {
  if (target.text !== null && !sameText(state.text, target.text)) {
    return target.text === '' ? { kind: 'clear', count: Math.max(1, state.text.length) } : { kind: 'type', text: target.text }
  }
  const off = FLAGS.find((f) => target.flags[f] === false && state.flags.includes(f))
  if (off) return { kind: 'toggle', flag: off }
  const on = FLAGS.find((f) => target.flags[f] === true && !state.flags.includes(f))
  return on ? { kind: 'toggle', flag: on } : null
}

/** The cell as it is expected to be after `op` (PowerSchool is read again to confirm). */
export function applyCellOp(state: CellState, op: CellOp): CellState {
  if (op.kind === 'type') return { ...state, text: op.text }
  if (op.kind === 'clear') return { ...state, text: '' }
  const flags = state.flags.includes(op.flag) ? state.flags.filter((f) => f !== op.flag) : [...state.flags, op.flag]
  return { ...state, flags }
}

export function describeCell(state: CellState | CellTarget): string {
  const flags = Array.isArray(state.flags)
    ? state.flags
    : FLAGS.filter((f) => (state.flags as CellTarget['flags'])[f] === true)
  const parts = [state.text === null ? null : state.text || 'blank', ...flags.map((f) => FLAG_NAMES[f])].filter((p): p is string => !!p)
  return parts.join(' + ') || 'blank'
}

export type Key = 'Enter' | 'Up' | 'Down' | 'Left' | 'Right' | 'Backspace'
export type Step = { text: string } | { key: Key }

export function opSteps(op: CellOp): Step[] {
  if (op.kind === 'type') return [{ text: op.text }]
  if (op.kind === 'toggle') return [{ text: op.flag }]
  return Array.from({ length: op.count }, (): Step => ({ key: 'Backspace' }))
}

/**
 * Leave the cell and come straight back, which commits its edit, so that it can be read and edited again. Enter
 * moves down (it does nothing on the last row, so there the arrows are used); a one-row sheet goes sideways.
 * Empty when there is nowhere to go.
 */
export function returnSteps(row: number, rows: number, col: number, cols: number): Step[] {
  if (row < rows - 1) return [{ key: 'Enter' }, { key: 'Up' }]
  if (rows > 1) return [{ key: 'Up' }, { key: 'Down' }]
  if (col < cols - 1) return [{ key: 'Right' }, { key: 'Left' }]
  if (col > 0) return [{ key: 'Left' }, { key: 'Right' }]
  return []
}

/** Steps away from the final cell of the sheet so that its edit is committed before saving. */
export function finalCommitSteps(rows: number, cols: number): Step[] {
  if (cols > 1) return [{ key: 'Left' }]
  return rows > 1 ? [{ key: 'Up' }] : []
}
