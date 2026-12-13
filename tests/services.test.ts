import { beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/main/db/connection'
import * as stems from '../src/main/services/stems'
import * as courses from '../src/main/services/courses'
import * as students from '../src/main/services/students'
import * as gb from '../src/main/services/gradebook'
import * as logs from '../src/main/services/logEntries'
import { ScoreIndex, stemAveragesForStudent, toPowerSchoolGrade } from '../src/shared/grading'
import { powerSchoolCsv, rawScoresCsv, stemAveragesCsv } from '../src/shared/export'
import { fillStatus } from '../src/shared/powerschool'
import { memoryDb, setup, stemId, subjectId } from './helpers'

let db: Db
let ctx: ReturnType<typeof setup>
beforeEach(() => {
  db = memoryDb()
  ctx = setup(db)
})

const derive = (courseId: number, studentId: number) => {
  const g = gb.getGradebook(db, courseId)
  const idx = new ScoreIndex(g.scores)
  return {
    grades: g.assignments.map((a) => toPowerSchoolGrade(idx.get(studentId, a.id), a.maxPoints)),
    averages: stemAveragesForStudent(g.assignments, g.stems.map((s) => s.id), (aid) => idx.get(studentId, aid))
  }
}
const newAssignment = (over: Partial<Parameters<typeof gb.createAssignment>[1]> = {}) =>
  gb.createAssignment(db, { courseId: ctx.ela.id, name: 'Essay', maxPoints: 10, weight: 1, dueDate: '2026-10-24', stemIds: [], ...over })

describe('seed data and stems', () => {
  it('seeds subjects and stems in order from the database', () => {
    const all = stems.listStems(db)
    const names = (subject: string) => all.filter((s) => s.subjectId === subjectId(db, subject)).map((s) => s.name)
    expect(names('ELA')).toEqual(['Reads', 'Writes', 'Manages', 'Speaks', 'Listens', 'Represents'])
    expect(names('Social Studies')).toEqual(['Understands', 'Explores', 'Inquires', 'Communicates'])
  })
  it('each course view shows its own subject stems', () => {
    expect(gb.getGradebook(db, ctx.ela.id).stems.map((s) => s.name)).toContain('Reads')
    expect(gb.getGradebook(db, ctx.social.id).stems.map((s) => s.name)).toEqual(['Understands', 'Explores', 'Inquires', 'Communicates'])
  })
  it('add, rename, reorder, deactivate; duplicate names rejected', () => {
    const sid = subjectId(db, 'ELA')
    stems.createStem(db, { subjectId: sid, name: 'Views' })
    expect(() => stems.createStem(db, { subjectId: sid, name: 'reads' })).toThrow(/already/)
    const reads = stemId(db, 'ELA', 'Reads')
    stems.moveStem(db, { id: reads, direction: 'down' })
    const order = stems.listStems(db).filter((s) => s.subjectId === sid).map((s) => s.name)
    expect(order.slice(0, 2)).toEqual(['Writes', 'Reads'])
    stems.renameStem(db, { id: reads, name: 'Reading' })
    expect(stems.listStems(db).find((s) => s.id === reads)?.name).toBe('Reading')
  })
  it('deactivated stems stay on existing assignments but cannot be added to new ones', () => {
    const reads = stemId(db, 'ELA', 'Reads')
    const a = newAssignment({ stemIds: [reads] })
    stems.setStemActive(db, { id: reads, active: false })
    expect(gb.getGradebook(db, ctx.ela.id).stems.map((s) => s.name)).toContain('Reads')
    expect(() => newAssignment({ stemIds: [reads] })).toThrow(/inactive/)
    // editing the existing assignment keeps the link
    const updated = gb.updateAssignment(db, { id: a.id, name: 'Essay 2', maxPoints: 10, weight: 1, dueDate: '2026-10-24', stemIds: [reads] })
    expect(updated.stemIds).toEqual([reads])
    // once unused anywhere, it disappears from the course view
    gb.updateAssignment(db, { id: a.id, name: 'Essay 2', maxPoints: 10, weight: 1, dueDate: '2026-10-24', stemIds: [] })
    expect(gb.getGradebook(db, ctx.ela.id).stems.map((s) => s.name)).not.toContain('Reads')
    expect(() => db.prepare('DELETE FROM stems WHERE id = ?').run(reads)).not.toThrow()
  })
  it('a used stem cannot be hard-deleted', () => {
    const reads = stemId(db, 'ELA', 'Reads')
    newAssignment({ stemIds: [reads] })
    expect(() => db.prepare('DELETE FROM stems WHERE id = ?').run(reads)).toThrow()
  })
  it('stems must belong to the course subject', () => {
    expect(() => newAssignment({ stemIds: [stemId(db, 'Social Studies', 'Explores')] })).toThrow(/subject/)
  })
})

describe('students and enrolment', () => {
  it('one student record can be in ELA and Social without duplication', () => {
    const count = db.prepare('SELECT COUNT(*) AS n FROM students WHERE first_name = ?').get('Ada') as { n: number }
    expect(count.n).toBe(1)
    expect(ctx.ada.enrollments.map((e) => e.courseName).sort()).toEqual(['ELA 8A', 'Social 8A'])
    expect(gb.getGradebook(db, ctx.social.id).students.map((s) => s.id)).toEqual([ctx.ada.id])
  })
  it('never duplicates an enrolment', () => {
    students.setEnrollment(db, { studentId: ctx.ada.id, courseId: ctx.ela.id, active: true })
    students.setEnrollment(db, { studentId: ctx.ada.id, courseId: ctx.ela.id, active: true })
    const n = db.prepare('SELECT COUNT(*) AS n FROM course_enrollments WHERE student_id = ? AND course_id = ?').get(ctx.ada.id, ctx.ela.id) as { n: number }
    expect(n.n).toBe(1)
  })
  it('missing counts as 0, exempt is excluded, and both round-trip', () => {
    const reads = stemId(db, 'ELA', 'Reads')
    const a = gb.createAssignment(db, { courseId: ctx.ela.id, name: 'ME', maxPoints: 10, weight: 1, dueDate: '2026-10-24', stemIds: [reads] })
    const b = gb.createAssignment(db, { courseId: ctx.ela.id, name: 'Full', maxPoints: 10, weight: 1, dueDate: '2026-10-24', stemIds: [reads] })
    gb.setRawScore(db, { assignmentId: b.id, studentId: ctx.ada.id, rawScore: 10 })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 'M' })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ben.id, rawScore: 'E' })
    gb.setRawScore(db, { assignmentId: b.id, studentId: ctx.ben.id, rawScore: 10 })
    const g = gb.getGradebook(db, ctx.ela.id)
    const idx = new ScoreIndex(g.scores)
    expect(idx.get(ctx.ada.id, a.id)).toBe('M')
    expect(idx.get(ctx.ben.id, a.id)).toBe('E')
    const avg = (sid: number) => stemAveragesForStudent(g.assignments, [reads], (id) => idx.get(sid, id)).get(reads)
    expect(avg(ctx.ada.id)).toBe(2.5) // (1 + 4) / 2
    expect(avg(ctx.ben.id)).toBe(4) // exempt ignored
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 7 })
    expect(new ScoreIndex(gb.getGradebook(db, ctx.ela.id).scores).get(ctx.ada.id, a.id)).toBe(7)
  })

  it('requires a valid due date and shows it in the exports', () => {
    for (const bad of ['', '2026-02-30', '24/10/2026', 'tomorrow']) {
      expect(() => newAssignment({ dueDate: bad })).toThrow(/[Dd]ue date/)
    }
    const a = newAssignment({ dueDate: '2026-11-03' })
    expect(a.dueDate).toBe('2026-11-03')
    expect(rawScoresCsv(gb.getGradebook(db, ctx.ela.id))).toContain('due Nov 3, 2026')
    expect(gb.updateAssignment(db, { id: a.id, name: 'Essay', maxPoints: 10, weight: 1, dueDate: '2026-12-01', stemIds: [] }).dueDate).toBe('2026-12-01')
  })
  it('validates names and comments, and persists comments', () => {
    expect(() => students.createStudent(db, { firstName: ' ', lastName: 'X', courseIds: [] })).toThrow()
    students.updateStudentComments(db, { id: ctx.ada.id, positiveComment1: 'a', positiveComment2: 'b', growthComment: 'c' })
    const s = students.getStudent(db, ctx.ada.id)
    expect([s.positiveComment1, s.positiveComment2, s.growthComment]).toEqual(['a', 'b', 'c'])
  })
  it('roster import: creates, reuses existing explicitly, enrols', () => {
    const r = students.importRoster(db, {
      rows: [{ action: 'create', firstName: 'Cy', lastName: 'Young' }, { action: 'existing', studentId: ctx.ada.id }],
      courseIds: [ctx.social.id]
    })
    expect(r).toEqual({ created: 1, matchedExisting: 1, enrolments: 2 })
    expect(gb.getGradebook(db, ctx.social.id).students).toHaveLength(2)
  })
})

describe('late scores', () => {
  const late = (a: { id: number }, studentId = ctx.ada.id) => {
    const g = gb.getGradebook(db, ctx.ela.id)
    return g.scores.find((s) => s.assignmentId === a.id && s.studentId === studentId)
  }
  it('stores a late score with its submitted date, which survives re-saving as late', () => {
    const a = newAssignment()
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8, late: true })
    expect(late(a)).toEqual({ assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8, late: true, submittedDate: null })
    gb.setSubmittedDate(db, { assignmentId: a.id, studentId: ctx.ada.id, submittedDate: '2026-10-27' })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 9, late: true })
    expect(late(a)).toMatchObject({ rawScore: 9, late: true, submittedDate: '2026-10-27' })
    expect(derive(ctx.ela.id, ctx.ada.id).grades).toEqual([4])
    expect(powerSchoolCsv(gb.getGradebook(db, ctx.ela.id))).toContain('"Lovelace, Ada",4 (L)')
    expect(rawScoresCsv(gb.getGradebook(db, ctx.ela.id))).toContain('"Lovelace, Ada",9L')
  })
  it('becoming on time, missing, exempt or blank clears the late mark and date', () => {
    const a = newAssignment()
    for (const next of [7, 'M', 'E', null] as const) {
      gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8, late: true })
      gb.setSubmittedDate(db, { assignmentId: a.id, studentId: ctx.ada.id, submittedDate: '2026-10-27' })
      gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: next })
      expect(late(a)?.late).toBeUndefined()
      expect(late(a)?.submittedDate).toBeUndefined()
    }
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8, late: true })
    expect(late(a)?.submittedDate).toBeNull()
  })
  it('rejects late without a numeric score, and submitted dates on on-time grades or before the due date', () => {
    const a = newAssignment()
    for (const bad of ['M', 'E', null] as const) {
      expect(() => gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: bad, late: true })).toThrow(/numeric score/)
    }
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8 })
    expect(() => gb.setSubmittedDate(db, { assignmentId: a.id, studentId: ctx.ada.id, submittedDate: '2026-10-27' })).toThrow(/late/)
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8, late: true })
    expect(() => gb.setSubmittedDate(db, { assignmentId: a.id, studentId: ctx.ada.id, submittedDate: '2026-10-23' })).toThrow(/before the due date/)
    expect(() => gb.setSubmittedDate(db, { assignmentId: a.id, studentId: ctx.ada.id, submittedDate: '2026-02-30' })).toThrow()
    gb.setSubmittedDate(db, { assignmentId: a.id, studentId: ctx.ada.id, submittedDate: '2026-10-25' })
    gb.setSubmittedDate(db, { assignmentId: a.id, studentId: ctx.ada.id, submittedDate: null })
    expect(late(a)?.submittedDate).toBeNull()
  })
  it('incomplete marks a numeric score, alone or with late, and is cleared like late', () => {
    const a = newAssignment()
    const mark = (assignmentId: number) => gb.getGradebook(db, ctx.ela.id).scores.find((s) => s.assignmentId === assignmentId && s.studentId === ctx.ada.id)
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 6, incomplete: true })
    expect(mark(a.id)).toEqual({ assignmentId: a.id, studentId: ctx.ada.id, rawScore: 6, incomplete: true })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 6, late: true, incomplete: true })
    expect(mark(a.id)).toMatchObject({ rawScore: 6, late: true, incomplete: true })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 6 })
    expect(mark(a.id)).toEqual({ assignmentId: a.id, studentId: ctx.ada.id, rawScore: 6 })
    for (const bad of ['M', 'E', null] as const) {
      expect(() => gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: bad, incomplete: true })).toThrow(/numeric score/)
    }
    // Incomplete doesn't change the grade: the score counts as entered.
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 9, incomplete: true })
    expect(powerSchoolCsv(gb.getGradebook(db, ctx.ela.id)).split('\r\n')[1]).toMatch(/^"Lovelace, Ada",4 \(I\)/)
    expect(rawScoresCsv(gb.getGradebook(db, ctx.ela.id)).split('\r\n')[1]).toMatch(/^"Lovelace, Ada",9I/)
  })

  it('shows on the student dashboard', () => {
    const a = newAssignment()
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8, late: true })
    expect(gb.getStudentDashboard(db, ctx.ada.id).courses[0]?.scores[0]).toMatchObject({ late: true, submittedDate: null })
  })
})

describe('assignments and scores', () => {
  it('new assignments appear with blank scores and keep existing scores when others are added', () => {
    const a = newAssignment()
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8 })
    const b = newAssignment({ name: 'Quiz' })
    const g = gb.getGradebook(db, ctx.ela.id)
    expect(g.assignments.map((x) => x.name)).toEqual(['Essay', 'Quiz'])
    expect(g.scores).toEqual([{ assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8 }])
    expect(derive(ctx.ela.id, ctx.ben.id).grades).toEqual([null, null])
    expect(b.sortOrder).toBeGreaterThan(a.sortOrder)
  })
  it('score equal to max is accepted; invalid rejected; blank differs from zero', () => {
    const a = newAssignment()
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 10 })
    for (const bad of [-1, 10.5, NaN, Infinity]) {
      expect(() => gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: bad })).toThrow()
    }
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ben.id, rawScore: 0 })
    expect(derive(ctx.ela.id, ctx.ben.id).grades).toEqual([1])
    expect(derive(ctx.ela.id, ctx.ada.id).grades).toEqual([4])
  })
  it('rejects invalid assignment max points and weights', () => {
    for (const maxPoints of [0, -5, NaN, Infinity]) expect(() => newAssignment({ maxPoints })).toThrow()
    for (const weight of [0, -1, 1.5]) expect(() => newAssignment({ weight })).toThrow()
    expect(() => newAssignment({ name: '  ' })).toThrow()
    expect(newAssignment({ maxPoints: 2.5, weight: 3 })).toMatchObject({ maxPoints: 2.5, weight: 3 })
  })
  it('clearing a score restores blank everywhere', () => {
    const reads = stemId(db, 'ELA', 'Reads')
    const a = newAssignment({ stemIds: [reads] })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 9 })
    expect(derive(ctx.ela.id, ctx.ada.id).averages.get(reads)).toBe(4)
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: null })
    const d = derive(ctx.ela.id, ctx.ada.id)
    expect(d.grades).toEqual([null])
    expect(d.averages.get(reads)).toBeNull()
  })
  it('changing max points recalculates grades and averages; cannot go below existing scores', () => {
    const reads = stemId(db, 'ELA', 'Reads')
    const a = newAssignment({ stemIds: [reads] })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8 })
    expect(derive(ctx.ela.id, ctx.ada.id).grades).toEqual([3])
    gb.updateAssignment(db, { id: a.id, name: 'Essay', maxPoints: 20, weight: 1, dueDate: '2026-10-24', stemIds: [reads] })
    expect(derive(ctx.ela.id, ctx.ada.id).grades).toEqual([1])
    expect(derive(ctx.ela.id, ctx.ada.id).averages.get(reads)).toBe(1)
    expect(() => gb.updateAssignment(db, { id: a.id, name: 'Essay', maxPoints: 5, weight: 1, dueDate: '2026-10-24', stemIds: [reads] })).toThrow(/higher/)
  })
  it('changing weight or stem links recalculates averages', () => {
    const reads = stemId(db, 'ELA', 'Reads')
    const writes = stemId(db, 'ELA', 'Writes')
    const a = newAssignment({ name: 'A', stemIds: [reads] })
    const b = newAssignment({ name: 'B', stemIds: [reads] })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 10 })
    gb.setRawScore(db, { assignmentId: b.id, studentId: ctx.ada.id, rawScore: 2 })
    expect(derive(ctx.ela.id, ctx.ada.id).averages.get(reads)).toBe(2.5)
    gb.updateAssignment(db, { id: b.id, name: 'B', maxPoints: 10, weight: 3, dueDate: '2026-10-24', stemIds: [reads] })
    expect(derive(ctx.ela.id, ctx.ada.id).averages.get(reads)).toBe(1.75)
    gb.updateAssignment(db, { id: b.id, name: 'B', maxPoints: 10, weight: 3, dueDate: '2026-10-24', stemIds: [writes] })
    const avgs = derive(ctx.ela.id, ctx.ada.id).averages
    expect(avgs.get(reads)).toBe(4)
    expect(avgs.get(writes)).toBe(1)
  })
  it('only actively enrolled students can receive scores; history is kept', () => {
    const a = newAssignment()
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ben.id, rawScore: 7 })
    students.setEnrollment(db, { studentId: ctx.ben.id, courseId: ctx.ela.id, active: false })
    expect(() => gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ben.id, rawScore: 8 })).toThrow(/enrolled/)
    expect(gb.getGradebook(db, ctx.ela.id).students.map((s) => s.id)).toEqual([ctx.ada.id])
    // never enrolled student
    const stranger = students.createStudent(db, { firstName: 'Zed', lastName: 'Zee', courseIds: [] })
    expect(() => gb.setRawScore(db, { assignmentId: a.id, studentId: stranger.id, rawScore: 8 })).toThrow()
    // DB-level guard also holds without the service check
    expect(() => db.prepare('INSERT INTO grades (assignment_id, student_id, raw_score) VALUES (?,?,?)').run(a.id, stranger.id, 1)).toThrow()
    expect(() => db.prepare('INSERT INTO grades (assignment_id, student_id, raw_score) VALUES (?,?,?)').run(a.id, ctx.ada.id, 99)).toThrow()
    // history still visible on the dashboard
    const dash = gb.getStudentDashboard(db, ctx.ben.id)
    expect(dash.courses[0]).toMatchObject({ enrollmentActive: false })
    expect(dash.courses[0]?.scores).toHaveLength(1)
  })
})

describe('archiving keeps history', () => {
  it('archived student keeps grades and comments, leaves active rosters', () => {
    const a = newAssignment()
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ben.id, rawScore: 7 })
    students.updateStudentComments(db, { id: ctx.ben.id, positiveComment1: 'kind', positiveComment2: '', growthComment: '' })
    students.setStudentArchived(db, { id: ctx.ben.id, archived: true })
    expect(gb.getGradebook(db, ctx.ela.id).students.map((s) => s.id)).toEqual([ctx.ada.id])
    expect(() => gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ben.id, rawScore: 9 })).toThrow()
    const dash = gb.getStudentDashboard(db, ctx.ben.id)
    expect(dash.student.positiveComment1).toBe('kind')
    expect(dash.courses[0]?.scores[0]?.rawScore).toBe(7)
    expect(() => students.setEnrollment(db, { studentId: ctx.ben.id, courseId: ctx.social.id, active: true })).toThrow()
    students.setStudentArchived(db, { id: ctx.ben.id, archived: false })
    expect(gb.getGradebook(db, ctx.ela.id).students).toHaveLength(2)
  })
  it('archived course keeps data, is read-only, appears in dashboards', () => {
    const a = newAssignment()
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 7 })
    courses.setCourseArchived(db, { id: ctx.ela.id, archived: true })
    expect(() => gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8 })).toThrow(/archived/)
    const dash = gb.getStudentDashboard(db, ctx.ada.id)
    expect(dash.courses.find((c) => c.course.id === ctx.ela.id)?.course.archived).toBe(true)
    expect(gb.getGradebook(db, ctx.ela.id).scores).toHaveLength(1)
    courses.setCourseArchived(db, { id: ctx.ela.id, archived: false })
    expect(() => gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 8 })).not.toThrow()
  })
  it('archived assignments leave views but keep their scores', () => {
    const a = newAssignment()
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 7 })
    gb.archiveAssignment(db, a.id)
    expect(gb.getGradebook(db, ctx.ela.id).assignments).toEqual([])
    const row = db.prepare('SELECT COUNT(*) AS n FROM grades').get() as { n: number }
    expect(row.n).toBe(1)
  })
  it('course subject cannot change', () => {
    expect(() => db.prepare('UPDATE courses SET subject_id = 2 WHERE id = ?').run(ctx.ela.id)).toThrow()
  })
})

describe('dashboard and exports agree with the gradebook', () => {
  it('shows identical values in all views', () => {
    const reads = stemId(db, 'ELA', 'Reads')
    const a = newAssignment({ name: 'Essay, "final"', stemIds: [reads] })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 9 })
    const g = gb.getGradebook(db, ctx.ela.id)
    expect(rawScoresCsv(g)).toContain('"Lovelace, Ada",9')
    expect(rawScoresCsv(g)).toContain('"Okafor, Ben",\r\n')
    expect(powerSchoolCsv(g)).toContain('"Lovelace, Ada",4')
    expect(stemAveragesCsv(g).split('\r\n')[1]).toBe('"Lovelace, Ada",4.00,4,,,,,,,,,,')
    const dash = gb.getStudentDashboard(db, ctx.ada.id)
    const d = dash.courses.find((c) => c.course.id === ctx.ela.id)!
    const idx = new ScoreIndex(d.scores)
    expect(stemAveragesForStudent(d.assignments, d.stems.map((s) => s.id), (id) => idx.get(ctx.ada.id, id)).get(reads)).toBe(4)
  })
})

describe('log entries', () => {
  it('creates entries, lists them per student newest first, and archives/unarchives', () => {
    const first = logs.createLogEntry(db, { studentId: ctx.ada.id, title: ' Late essay ', body: ' Talked after class. ' })
    const second = logs.createLogEntry(db, { studentId: ctx.ada.id, title: 'Parent call', body: '' })
    logs.createLogEntry(db, { studentId: ctx.ben.id, title: 'Other student', body: 'x' })
    expect(first).toMatchObject({ title: 'Late essay', body: 'Talked after class.', studentLastName: 'Lovelace', archived: false })
    expect(logs.listLogEntries(db, { archived: false, studentId: ctx.ada.id }).map((e) => e.id)).toEqual([second.id, first.id])
    expect(logs.listLogEntries(db, { archived: false })).toHaveLength(3)

    logs.setLogEntryArchived(db, { id: first.id, archived: true })
    expect(logs.listLogEntries(db, { archived: false, studentId: ctx.ada.id }).map((e) => e.id)).toEqual([second.id])
    expect(logs.listLogEntries(db, { archived: true }).map((e) => e.id)).toEqual([first.id])
    logs.setLogEntryArchived(db, { id: first.id, archived: false })
    expect(logs.listLogEntries(db, { archived: true })).toEqual([])
  })
  it('validates input', () => {
    expect(() => logs.createLogEntry(db, { studentId: ctx.ada.id, title: '  ', body: 'x' })).toThrow(/title/)
    expect(() => logs.createLogEntry(db, { studentId: 9999, title: 't', body: '' })).toThrow(/not found/)
    expect(() => logs.setLogEntryArchived(db, { id: 9999, archived: true })).toThrow(/not found/)
  })
})

describe('PowerSchool links', () => {
  const url = (section: number, assignment: number) =>
    `https://sis.cbe.ab.ca/teachers/index.html#/classes/assignments/score_assignment?sectionId=${section}&assignmentId=${assignment}`

  it('links on create, sets the course section, and keeps the link on edits that leave it out', () => {
    const a = newAssignment({ powerSchoolUrl: url(11, 101) })
    expect(a.psAssignmentId).toBe(101)
    expect(courses.getCourse(db, ctx.ela.id).powerSchoolSectionId).toBe(11)
    const edited = gb.updateAssignment(db, { id: a.id, name: 'Essay 2', maxPoints: 10, weight: 1, dueDate: '2026-10-24', stemIds: [] })
    expect(edited.psAssignmentId).toBe(101)
  })

  it('rejects non-score-page links, other sections, and a PowerSchool assignment linked twice', () => {
    expect(() => newAssignment({ powerSchoolUrl: 'https://sis.cbe.ab.ca/teachers/index.html#/home' })).toThrow(/score page/)
    newAssignment({ powerSchoolUrl: url(11, 101) })
    expect(() => newAssignment({ name: 'Other', powerSchoolUrl: url(12, 102) })).toThrow(/different PowerSchool class/)
    expect(() => newAssignment({ name: 'Copy', powerSchoolUrl: url(11, 101) })).toThrow(/already linked to “Essay”/)
    // A failed link rolls back the whole create.
    expect(gb.getGradebook(db, ctx.ela.id).assignments.map((x) => x.name)).toEqual(['Essay'])
  })

  it('unlinking the only link lets the course move to another section; relinking forgets the last fill', () => {
    const a = newAssignment({ powerSchoolUrl: url(11, 101) })
    gb.recordPowerSchoolFill(db, { assignmentId: a.id, signature: 'abc' })
    let row = gb.getGradebook(db, ctx.ela.id).assignments[0]!
    expect(row.psFilledSignature).toBe('abc')
    expect(row.psFilledAt).toMatch(/^\d{4}-/)
    const base = { id: a.id, name: 'Essay', maxPoints: 10, weight: 1, dueDate: '2026-10-24', stemIds: [] }
    gb.updateAssignment(db, { ...base, powerSchoolUrl: url(11, 101) })
    expect(gb.getGradebook(db, ctx.ela.id).assignments[0]!.psFilledSignature).toBe('abc')
    gb.updateAssignment(db, { ...base, powerSchoolUrl: '' })
    row = gb.getGradebook(db, ctx.ela.id).assignments[0]!
    expect(row.psAssignmentId).toBeNull()
    expect(row.psFilledSignature).toBeNull()
    gb.updateAssignment(db, { ...base, powerSchoolUrl: url(12, 102) })
    expect(courses.getCourse(db, ctx.ela.id).powerSchoolSectionId).toBe(12)
  })

  it('an assignment is ready to fill once linked and fully graded, and "changed" until that exact sheet is filled', () => {
    const a = newAssignment()
    const status = () => {
      const g = gb.getGradebook(db, ctx.ela.id)
      return fillStatus(g, g.assignments[0]!)
    }
    expect(status().kind).toBe('unlinked')
    gb.updateAssignment(db, { id: a.id, name: 'Essay', maxPoints: 10, weight: 1, dueDate: '2026-10-24', stemIds: [], powerSchoolUrl: url(11, 101) })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ada.id, rawScore: 9 })
    expect(status()).toEqual({ kind: 'incomplete', empty: 1 })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ben.id, rawScore: 7, late: true })
    const ready = status()
    if (ready.kind !== 'ready') throw new Error('expected ready')
    expect(ready.values).toEqual([[ctx.ada.id, '4'], [ctx.ben.id, '3L']])
    expect(ready.changed).toBe(true)
    gb.recordPowerSchoolFill(db, { assignmentId: a.id, signature: ready.signature })
    expect(status()).toMatchObject({ kind: 'ready', changed: false })
    gb.setRawScore(db, { assignmentId: a.id, studentId: ctx.ben.id, rawScore: 'M' })
    expect(status()).toMatchObject({ kind: 'ready', changed: true })
  })

  it('remembers an accepted class-list difference per course', () => {
    expect(courses.getPowerSchoolRosterAck(db, ctx.ela.id)).toBeNull()
    courses.setPowerSchoolRosterAck(db, { courseId: ctx.ela.id, signature: 'sig' })
    expect(courses.getPowerSchoolRosterAck(db, ctx.ela.id)).toBe('sig')
    expect(courses.getPowerSchoolRosterAck(db, ctx.social.id)).toBeNull()
  })
})
