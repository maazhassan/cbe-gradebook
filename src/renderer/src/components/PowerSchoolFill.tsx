import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { ScoreIndex } from '@shared/grading'
import { fillStatus } from '@shared/powerschool'
import type { FillStatus } from '@shared/powerschool'
import type { CourseGradebook, FillPhase, FillProgress, FillResult, GradebookAssignment } from '@shared/types'
import { errorMessage } from '../hooks'
import { Modal } from './Modal'
import { useStatus } from './Status'

interface FillApi {
  /** The assignment being filled right now, or null when no run is going. */
  progress: FillProgress | null
  running: boolean
  start: (courseId: number, assignmentIds: number[]) => void
  cancel: () => void
  /** Bumped each time a run ends, so pages can reload what it changed. */
  finishedRuns: number
}

const Ctx = createContext<FillApi | null>(null)
export const useFill = (): FillApi => {
  const v = useContext(Ctx)
  if (!v) throw new Error('FillProvider missing')
  return v
}

const PHASES: Record<FillPhase, string> = {
  opening: 'Opening the assignment',
  signin: 'Waiting for you to sign in to PowerSchool',
  checking: 'Checking the class list',
  typing: 'Typing',
  saving: 'Saving'
}

export function FillProvider({ children }: { children: ReactNode }) {
  const status = useStatus()
  const [progress, setProgress] = useState<FillProgress | null>(null)
  const [starting, setStarting] = useState(false)
  const [results, setResults] = useState<FillResult[] | null>(null)
  const [finishedRuns, setFinishedRuns] = useState(0)
  const [cancelling, setCancelling] = useState(false)

  useEffect(
    () =>
      window.onPowerSchoolEvent((e) => {
        if (e.kind === 'progress') {
          setStarting(false)
          setProgress(e.progress)
          return
        }
        setStarting(false)
        setProgress(null)
        setCancelling(false)
        setResults(e.results)
        setFinishedRuns((n) => n + 1)
      }),
    []
  )

  const start = useCallback(
    (courseId: number, assignmentIds: number[]) => {
      setStarting(true)
      window.api.startPowerSchoolFill({ courseId, assignmentIds }).catch((e: unknown) => {
        setStarting(false)
        status.fail(errorMessage(e))
      })
    },
    [status]
  )
  const cancel = useCallback(() => {
    setCancelling(true)
    void window.api.cancelPowerSchoolFill().catch((e: unknown) => status.fail(errorMessage(e)))
  }, [status])

  const value = useMemo(
    () => ({ progress, running: starting || progress !== null, start, cancel, finishedRuns }),
    [progress, starting, start, cancel, finishedRuns]
  )
  return (
    <Ctx.Provider value={value}>
      {children}
      {results && <FillResultsDialog results={results} onClose={() => setResults(null)} />}
      {progress === null && starting && <div className="fill-banner" role="status"><span>Starting PowerSchool fill…</span></div>}
      {progress && (
        <div className="fill-banner" role="status">
          <span>
            <strong>Filling PowerSchool</strong>
            {progress.total > 1 && <> · assignment {progress.index + 1} of {progress.total}</>} · {progress.label}: {PHASES[progress.phase]}
            {progress.phase === 'typing' && progress.rows ? ` (row ${progress.row ?? 0} of ${progress.rows})` : '…'}
            {progress.phase === 'signin' && ' in the PowerSchool window. Filling continues by itself afterwards.'}
          </span>
          {progress.phase === 'typing' && progress.rows ? (
            <progress max={progress.rows} value={progress.row ?? 0} aria-label="Rows typed" />
          ) : null}
          <button onClick={cancel} disabled={cancelling}>{cancelling ? 'Cancelling…' : 'Cancel'}</button>
        </div>
      )}
    </Ctx.Provider>
  )
}

const STATUS_LABEL: Record<FillResult['status'], string> = { done: '✓ Done', failed: '✕ Failed', cancelled: '■ Cancelled', skipped: '– Skipped' }

function FillResultsDialog({ results, onClose }: { results: FillResult[]; onClose: () => void }) {
  const done = results.filter((r) => r.status === 'done').length
  return (
    <Modal title="PowerSchool fill finished" onClose={onClose} wide>
      <p>
        {done} of {results.length} assignment{results.length === 1 ? '' : 's'} filled and saved in PowerSchool.
      </p>
      <table className="plain-table fill-results">
        <thead><tr><th>Assignment</th><th>Result</th><th>Details</th></tr></thead>
        <tbody>
          {results.map((r) => (
            <tr key={r.assignmentId} className={`fill-${r.status}`}>
              <td>{r.label}</td>
              <td className="nowrap">{STATUS_LABEL[r.status]}</td>
              <td>{r.message}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="form-actions">
        <button className="primary" onClick={onClose} autoFocus>Close</button>
      </div>
    </Modal>
  )
}

/** "Filled Dec 12" etc. for an ISO timestamp. */
export const formatFilledAt = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : ''

export function describeFillStatus(a: GradebookAssignment, status: FillStatus): string {
  if (status.kind === 'unlinked') return 'Not linked to PowerSchool'
  if (status.kind === 'incomplete') return `${status.empty} student${status.empty === 1 ? '' : 's'} without a grade`
  if (!a.psFilledSignature) return 'Not filled yet'
  return status.changed ? `Changed since filled ${formatFilledAt(a.psFilledAt)}` : `Filled ${formatFilledAt(a.psFilledAt)}, unchanged`
}

/** Choose which assignments of the course to fill, then start. */
export function FillDialog({ gb, onClose }: { gb: CourseGradebook; onClose: () => void }) {
  const fill = useFill()
  const idx = new ScoreIndex(gb.scores)
  const rows = gb.assignments.map((a) => ({ a, status: fillStatus(gb, a, idx) }))
  const ready = rows.filter((r) => r.status.kind === 'ready')
  const isNew = (r: (typeof rows)[number]) => r.status.kind === 'ready' && r.status.changed
  const [selected, setSelected] = useState<Set<number>>(() => new Set(ready.filter(isNew).map((r) => r.a.id)))
  const toggle = (id: number, on: boolean) =>
    setSelected((s) => {
      const next = new Set(s)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  const chosen = rows.filter((r) => selected.has(r.a.id) && r.status.kind === 'ready').map((r) => r.a.id)
  const unlinked = rows.filter((r) => r.status.kind === 'unlinked').length

  return (
    <Modal title={`Fill PowerSchool: ${gb.course.name}`} onClose={onClose} wide>
      <p className="hint">
        Each chosen assignment is opened in the PowerSchool window, typed in, checked and saved, one after another. You can cancel at any time; an
        assignment that is stopped part-way is not saved.
      </p>
      <div className="fill-quick">
        <span className="muted small">Select:</span>
        <button type="button" onClick={() => setSelected(new Set(ready.filter(isNew).map((r) => r.a.id)))}>New and changed</button>
        <button type="button" onClick={() => setSelected(new Set(ready.map((r) => r.a.id)))}>All ready</button>
        <button type="button" onClick={() => setSelected(new Set())}>None</button>
      </div>
      <ul className="fill-list">
        {rows.map(({ a, status }) => (
          <li key={a.id} className={status.kind === 'ready' ? '' : 'muted'}>
            <label className="check">
              <input type="checkbox" disabled={status.kind !== 'ready'} checked={selected.has(a.id) && status.kind === 'ready'} onChange={(e) => toggle(a.id, e.target.checked)} />
              <span className="fill-name">{a.name}</span>
              <span className={status.kind === 'ready' && status.changed ? 'fill-state changed' : 'fill-state'}>{describeFillStatus(a, status)}</span>
            </label>
          </li>
        ))}
      </ul>
      {unlinked > 0 && <p className="hint">Link an assignment to PowerSchool from its settings (click its name on the Raw Scores tab).</p>}
      <div className="form-actions">
        <button type="button" onClick={onClose}>Cancel</button>
        <button
          type="button" className="primary" disabled={chosen.length === 0 || fill.running}
          onClick={() => {
            fill.start(gb.course.id, chosen)
            onClose()
          }}
        >
          Fill {chosen.length} assignment{chosen.length === 1 ? '' : 's'}
        </button>
      </div>
    </Modal>
  )
}
