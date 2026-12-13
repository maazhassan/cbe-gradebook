import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  NO_MARKS, ScoreIndex, describeMarks, formatAverage, formatDueDate, formatGradeMarks, formatNumber, formatScore, hasMarks, parseScoreInput,
  stemAveragesForStudent, toPowerSchoolGrade
} from '@shared/grading'
import { fillStatus } from '@shared/powerschool'
import { ResizeHandle, STUDENT_COL, assignmentCol, stemCol, useColumnWidths } from './ColumnResize'
import { describeFillStatus } from './PowerSchoolFill'
import type { ColumnWidths } from './ColumnResize'
import type { AverageDecimals, Score, ScoreMarks } from '@shared/grading'
import type { CourseGradebook, GradebookAssignment, RosterStudent } from '@shared/types'

const DEFAULT_STUDENT_WIDTH = 208
const DEFAULT_ASSIGNMENT_WIDTH = 136
const DEFAULT_STEM_WIDTH = 120

/** Fixed-layout column sizing so every column can be resized independently. */
function GridCols({ widths, cols }: { widths: ColumnWidths; cols: { key: string; fallback: number }[] }) {
  return (
    <colgroup>
      {cols.map((c) => <col key={c.key} style={{ width: widths.widthOf(c.key, c.fallback) }} />)}
    </colgroup>
  )
}

const tableWidth = (widths: ColumnWidths, cols: { key: string; fallback: number }[]): number =>
  cols.reduce((sum, c) => sum + widths.widthOf(c.key, c.fallback), 0)

function StudentHeader({ widths }: { widths: ColumnWidths }) {
  return (
    <th scope="col" className="student-col">
      Student
      <ResizeHandle colKey={STUDENT_COL} current={widths.widthOf(STUDENT_COL, DEFAULT_STUDENT_WIDTH)} widths={widths} label="Student" />
    </th>
  )
}

const assignmentCols = (gb: CourseGradebook) => [
  { key: STUDENT_COL, fallback: DEFAULT_STUDENT_WIDTH },
  ...gb.assignments.map((a) => ({ key: assignmentCol(a.id), fallback: DEFAULT_ASSIGNMENT_WIDTH }))
]

const fullName = (s: { firstName: string; lastName: string }): string => `${s.lastName}, ${s.firstName}`

type OnStudent = (studentId: number) => void

/** Row header cell; the name opens that student's dashboard. */
function StudentCell({ s, onStudent }: { s: RosterStudent; onStudent: OnStudent }) {
  return (
    <th scope="row" className="student-col">
      <button className="link student-link" onClick={() => onStudent(s.id)} title="Open student dashboard">{fullName(s)}</button>
    </th>
  )
}

/** What the PowerSchool grid needs to offer a per-assignment "Fill" button. */
export interface FillControls {
  running: boolean
  readOnly: boolean
  onFill: (assignmentId: number) => void
  /** Opens the assignment's settings, where the PowerSchool link is set. */
  onLink: (a: GradebookAssignment) => void
}

function FillButton({ gb, a, idx, fill }: { gb: CourseGradebook; a: GradebookAssignment; idx: ScoreIndex; fill: FillControls }) {
  const status = fillStatus(gb, a, idx)
  if (status.kind === 'unlinked') {
    return (
      <button className="fill-btn" disabled={fill.readOnly} onClick={() => fill.onLink(a)} title="Paste this assignment's PowerSchool link to fill it automatically">
        Link PowerSchool…
      </button>
    )
  }
  const state = describeFillStatus(a, status)
  const disabledReason = fill.readOnly
    ? 'This course is archived.'
    : status.kind === 'incomplete'
      ? 'Enter a score, M or E for every student before filling this assignment.'
      : fill.running
        ? 'PowerSchool is already being filled.'
        : null
  const changed = status.kind === 'ready' && status.changed
  return (
    <button
      className={changed ? 'fill-btn changed' : 'fill-btn'}
      disabled={!!disabledReason}
      onClick={() => fill.onFill(a.id)}
      title={disabledReason ?? `${state}. Open this assignment in PowerSchool, type every grade in and save.`}
    >
      {status.kind === 'ready' && !status.changed ? '✓ Fill again' : '⇪ Fill'}
    </button>
  )
}

function AssignmentHeader({ gb, a, empty, onEdit, widths, action }: { gb: CourseGradebook; a: GradebookAssignment; empty?: number; onEdit?: (a: GradebookAssignment) => void; widths: ColumnWidths; action?: ReactNode }) {
  const stems = a.stemIds.map((id) => gb.stems.find((s) => s.id === id)?.name).filter((n): n is string => !!n)
  const summary = `${a.name}. Maximum ${formatNumber(a.maxPoints)} points, weight ${a.weight}. Due ${formatDueDate(a.dueDate)}. Stems: ${stems.join(', ') || 'none'}.`
  return (
    <th scope="col" className="assignment-col" title={summary}>
      {onEdit ? (
        <button className="header-name" onClick={() => onEdit(a)} aria-label={`Edit assignment ${a.name}`}>
          {a.name}
        </button>
      ) : (
        <span className="header-name">{a.name}</span>
      )}
      <span className="header-meta" title="Maximum points · weight (relative importance)">
        /{formatNumber(a.maxPoints)} · ×{a.weight}
      </span>
      <span className="header-meta" title="Due date">Due {formatDueDate(a.dueDate)}</span>
      {!!empty && (
        <span className="header-warn" title={`${empty} student${empty === 1 ? ' has' : 's have'} no grade entered. Enter a score, M (missing) or E (exempt).`}>
          ⚠ {empty} empty
        </span>
      )}
      <span className="header-stems">
        {stems.length ? stems.map((s) => <span key={s} className="chip">{s}</span>) : <span className="muted small">no stems</span>}
      </span>
      {action}
      <ResizeHandle colKey={assignmentCol(a.id)} current={widths.widthOf(assignmentCol(a.id), DEFAULT_ASSIGNMENT_WIDTH)} widths={widths} label={a.name} />
    </th>
  )
}

/** Late wins the colour when both marks are on; incomplete has its own. */
const markClass = (v: Score | null, marks: ScoreMarks = NO_MARKS): string =>
  v === null ? 'is-empty' : v === 'M' ? 'is-missing' : v === 'E' ? 'is-exempt' : marks.late ? 'is-late' : marks.incomplete ? 'is-incomplete' : ''

const sameMarks = (a: ScoreMarks, b: ScoreMarks): boolean => a.late === b.late && a.incomplete === b.incomplete

/** Tooltip for a cell showing a score. */
const scoreTitle = (v: Score | null, marks: ScoreMarks, empty: string): string | undefined =>
  v === null ? empty : v === 'M' ? 'Missing: counts as 0' : v === 'E' ? 'Exempt: excluded from grade' : hasMarks(marks) ? describeMarks(marks) : undefined

export function ScoreCell(props: {
  value: Score | null
  marks: ScoreMarks
  max: number
  label: string
  row: number
  col: number
  readOnly: boolean
  onCommit: (value: Score | null, marks: ScoreMarks) => Promise<void>
  /** Focus the input on mount and report when editing ends (Enter, Escape or leaving the cell). Used for click-to-edit cells. */
  autoFocus?: boolean
  onFinish?: () => void
}) {
  const { value, marks, max, label, row, col, readOnly, onCommit, autoFocus, onFinish } = props
  const { late, incomplete } = marks
  const [draft, setDraft] = useState(formatScore(value, marks))
  const [error, setError] = useState<string | null>(null)
  const saved = useRef({ value, marks })

  useEffect(() => {
    const current = { late, incomplete }
    saved.current = { value, marks: current }
    setDraft(formatScore(value, current))
    setError(null)
  }, [value, late, incomplete])

  const commit = async (): Promise<boolean> => {
    const parsed = parseScoreInput(draft, max)
    if (!parsed.ok) {
      setError(parsed.error)
      return false
    }
    setError(null)
    if (parsed.value === saved.current.value && sameMarks(parsed.marks, saved.current.marks)) {
      setDraft(formatScore(parsed.value, parsed.marks))
      return true
    }
    const previous = saved.current
    saved.current = { value: parsed.value, marks: parsed.marks }
    try {
      await onCommit(parsed.value, parsed.marks)
      return true
    } catch (e) {
      saved.current = previous
      setError(e instanceof Error ? e.message : 'Could not save.')
      return false
    }
  }

  const focusCell = (r: number, c: number) =>
    document.querySelector<HTMLInputElement>(`input[data-cell="${r}-${c}"]`)?.focus()

  return (
    <td className={`score-cell ${markClass(value, marks)}${error ? ' has-error' : ''}`}>
      <input
        data-cell={`${row}-${col}`}
        value={draft}
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        disabled={readOnly}
        autoFocus={autoFocus}
        aria-label={value === null ? `${label} (empty)` : label}
        title={scoreTitle(value, marks, 'No grade entered. Enter a score (add L if late, I if incomplete), M (missing) or E (exempt).')}
        aria-invalid={error ? true : undefined}
        onChange={(e) => {
          setDraft(e.target.value)
          setError(null)
        }}
        onFocus={(e) => e.target.select()}
        onBlur={() => void commit().then(() => onFinish?.())}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            void commit().then((ok) => ok && (onFinish ? onFinish() : focusCell(row + 1, col)))
          } else if (e.key === 'Escape') {
            setDraft(formatScore(saved.current.value, saved.current.marks))
            setError(null)
            onFinish?.()
          } else if (onFinish) {
            return
          } else if (e.key === 'ArrowDown') {
            e.preventDefault()
            focusCell(row + 1, col)
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            focusCell(row - 1, col)
          }
        }}
      />
      {error && <span className="cell-error" role="alert">{error}</span>}
    </td>
  )
}

export function RawScoresGrid(props: {
  gb: CourseGradebook
  readOnly: boolean
  onEditAssignment: (a: GradebookAssignment) => void
  onSetScore: (assignmentId: number, studentId: number, rawScore: Score | null, marks: ScoreMarks) => Promise<void>
  onStudent: OnStudent
}) {
  const { gb, readOnly, onEditAssignment, onSetScore, onStudent } = props
  const idx = new ScoreIndex(gb.scores)
  const widths = useColumnWidths()
  const cols = assignmentCols(gb)
  const emptyCount = (aid: number) => gb.students.filter((s) => idx.get(s.id, aid) === null).length
  return (
    <div className="grid-scroll">
      <table className="grid" style={{ width: tableWidth(widths, cols) }}>
        <GridCols widths={widths} cols={cols} />
        <thead>
          <tr>
            <StudentHeader widths={widths} />
            {gb.assignments.map((a) => (
              <AssignmentHeader
                key={a.id} gb={gb} a={a} empty={emptyCount(a.id)} widths={widths} onEdit={readOnly ? undefined : onEditAssignment}
              />
            ))}
          </tr>
        </thead>
        <tbody>
          {gb.students.map((s, r) => (
            <tr key={s.id}>
              <StudentCell s={s} onStudent={onStudent} />
              {gb.assignments.map((a, c) => (
                <ScoreCell
                  key={a.id}
                  value={idx.get(s.id, a.id)}
                  marks={idx.marks(s.id, a.id)}
                  max={a.maxPoints}
                  row={r}
                  col={c}
                  readOnly={readOnly}
                  label={`${fullName(s)}, ${a.name}, out of ${formatNumber(a.maxPoints)}`}
                  onCommit={(v, marks) => onSetScore(a.id, s.id, v, marks)}
                />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function PowerSchoolGrid({ gb, fill, onStudent }: { gb: CourseGradebook; fill: FillControls; onStudent: OnStudent }) {
  const idx = new ScoreIndex(gb.scores)
  const widths = useColumnWidths()
  const cols = assignmentCols(gb)
  const emptyCount = (aid: number) => gb.students.filter((s) => idx.get(s.id, aid) === null).length
  return (
    <div className="grid-scroll">
      <table className="grid derived" style={{ width: tableWidth(widths, cols) }}>
        <GridCols widths={widths} cols={cols} />
        <thead>
          <tr>
            <StudentHeader widths={widths} />
            {gb.assignments.map((a) => (
              <AssignmentHeader
                key={a.id} gb={gb} a={a} empty={emptyCount(a.id)} widths={widths}
                action={<FillButton gb={gb} a={a} idx={idx} fill={fill} />}
              />
            ))}
          </tr>
        </thead>
        <tbody>
          {gb.students.map((s) => (
            <tr key={s.id}>
              <StudentCell s={s} onStudent={onStudent} />
              {gb.assignments.map((a) => {
                const score = idx.get(s.id, a.id)
                const grade = toPowerSchoolGrade(score, a.maxPoints)
                const marks = idx.marks(s.id, a.id)
                const cls = grade && score !== 'M' ? `value-cell g${grade}` : `value-cell ${markClass(score)}`
                return (
                  <td key={a.id} className={`${cls} ${markClass(score, marks)}`.trimEnd()} title={scoreTitle(score, marks, 'No grade entered')}>
                    {score === 'E' ? 'E' : score === 'M' ? '1 (M)' : formatGradeMarks(grade, marks)}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function StemAveragesGrid({ gb, decimals, onStudent }: { gb: CourseGradebook; decimals: AverageDecimals; onStudent: OnStudent }) {
  const idx = new ScoreIndex(gb.scores)
  const stemIds = gb.stems.map((s) => s.id)
  const widths = useColumnWidths()
  const cols = [{ key: STUDENT_COL, fallback: DEFAULT_STUDENT_WIDTH }, ...stemIds.map((id) => ({ key: stemCol(id), fallback: DEFAULT_STEM_WIDTH }))]
  return (
    <div className="grid-scroll">
      <table className="grid derived" style={{ width: tableWidth(widths, cols) }}>
        <GridCols widths={widths} cols={cols} />
        <thead>
          <tr>
            <StudentHeader widths={widths} />
            {gb.stems.map((s) => (
              <th key={s.id} scope="col" className="stem-col" title={`Weighted average of PowerSchool grades for ${s.name}. Ungraded work is ignored.`}>
                {s.name}
                {!s.active && <span className="muted small"> (inactive)</span>}
                <ResizeHandle colKey={stemCol(s.id)} current={widths.widthOf(stemCol(s.id), DEFAULT_STEM_WIDTH)} widths={widths} label={s.name} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {gb.students.map((s) => {
            const avgs = stemAveragesForStudent(gb.assignments, stemIds, (aid) => idx.get(s.id, aid), decimals)
            return (
              <tr key={s.id}>
                <StudentCell s={s} onStudent={onStudent} />
                {stemIds.map((id) => (
                  <td key={id} className="value-cell">{formatAverage(avgs.get(id) ?? null, decimals)}</td>
                ))}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
