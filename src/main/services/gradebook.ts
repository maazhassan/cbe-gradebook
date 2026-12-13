import { AppError, transaction } from '../db/connection'
import type { Db } from '../db/connection'
import { validateDueDate, validateMaxPoints, validateRawScore, validateWeight } from '@shared/grading'
import { parseAssignmentUrl } from '@shared/powerschool'
import type { Score, ScoreRecord } from '@shared/grading'
import type { AssignmentInput, CourseGradebook, DashboardCourse, GradebookAssignment, RosterStudent, Stem, StudentDashboard } from '@shared/types'
import { getCourse } from './courses'
import { getStudent } from './students'

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')"

interface AssignmentRow {
  id: number; course_id: number; name: string; max_points: number; weight: number; due_date: string; sort_order: number; archived: number
  ps_assignment_id: number | null; ps_filled_signature: string | null; ps_filled_at: string | null
}

type GradeStatus = 'scored' | 'missing' | 'exempt'

function toScore(rawScore: number, status: GradeStatus): Score {
  return status === 'missing' ? 'M' : status === 'exempt' ? 'E' : rawScore
}

interface GradeRow { assignment_id: number; student_id: number; raw_score: number; status: GradeStatus; late: number; incomplete: number; submitted_date: string | null }

function toRecord(g: GradeRow): ScoreRecord {
  const record: ScoreRecord = { assignmentId: g.assignment_id, studentId: g.student_id, rawScore: toScore(g.raw_score, g.status) }
  if (g.late === 1) {
    record.late = true
    record.submittedDate = g.submitted_date
  }
  if (g.incomplete === 1) record.incomplete = true
  return record
}

function loadAssignments(db: Db, courseId: number, archived = 0): GradebookAssignment[] {
  const rows = db
    .prepare('SELECT * FROM assignments WHERE course_id = ? AND archived = ? ORDER BY sort_order, id')
    .all(courseId, archived) as unknown as AssignmentRow[]
  const links = db
    .prepare(`SELECT ast.assignment_id, ast.stem_id FROM assignment_stems ast
      JOIN assignments a ON a.id = ast.assignment_id WHERE a.course_id = ? AND a.archived = ?`)
    .all(courseId, archived) as { assignment_id: number; stem_id: number }[]
  return rows.map((r) => ({
    id: r.id, name: r.name, maxPoints: r.max_points, weight: r.weight, dueDate: r.due_date, sortOrder: r.sort_order,
    stemIds: links.filter((l) => l.assignment_id === r.id).map((l) => l.stem_id),
    psAssignmentId: r.ps_assignment_id, psFilledSignature: r.ps_filled_signature, psFilledAt: r.ps_filled_at
  }))
}

/** Active stems of the course's subject (in order), plus inactive ones that existing assignments still use. */
function loadCourseStems(db: Db, subjectId: number, assignments: GradebookAssignment[]): Stem[] {
  const used = new Set(assignments.flatMap((a) => a.stemIds))
  const rows = db
    .prepare('SELECT id, subject_id, name, display_order, active FROM stems WHERE subject_id = ? ORDER BY display_order, id')
    .all(subjectId) as { id: number; subject_id: number; name: string; display_order: number; active: number }[]
  return rows
    .filter((r) => r.active === 1 || used.has(r.id))
    .map((r) => ({ id: r.id, subjectId: r.subject_id, name: r.name, displayOrder: r.display_order, active: r.active === 1 }))
}

export function getGradebook(db: Db, courseId: number): CourseGradebook {
  const course = getCourse(db, courseId)
  const assignments = loadAssignments(db, courseId)
  const students = (
    db
      .prepare(`SELECT st.id, st.first_name, st.last_name FROM course_enrollments e JOIN students st ON st.id = e.student_id
        WHERE e.course_id = ? AND e.active = 1 AND st.archived = 0
        ORDER BY st.last_name COLLATE NOCASE, st.first_name COLLATE NOCASE, st.id`)
      .all(courseId) as { id: number; first_name: string; last_name: string }[]
  ).map((s): RosterStudent => ({ id: s.id, firstName: s.first_name, lastName: s.last_name }))
  const scores = (
    db
      .prepare(`SELECT g.assignment_id, g.student_id, g.raw_score, g.status, g.late, g.incomplete, g.submitted_date FROM grades g JOIN assignments a ON a.id = g.assignment_id
        WHERE a.course_id = ? AND a.archived = 0`)
      .all(courseId) as unknown as GradeRow[]
  ).map(toRecord)
  return { course, assignments, students, scores, stems: loadCourseStems(db, course.subjectId, assignments) }
}

function validateAssignmentInput(input: AssignmentInput): string {
  const name = input.name.trim()
  if (!name) throw new AppError('Assignment name is required.')
  if (name.length > 100) throw new AppError('Assignment name must be 100 characters or fewer.')
  const error = validateMaxPoints(input.maxPoints) ?? validateWeight(input.weight) ?? validateDueDate(input.dueDate)
  if (error) throw new AppError(error)
  return name
}

function getAssignmentRow(db: Db, id: number, archived = false): AssignmentRow {
  const row = db.prepare('SELECT * FROM assignments WHERE id = ?').get(id) as AssignmentRow | undefined
  if (!row || (row.archived === 1) !== archived) throw new AppError('Assignment not found.')
  return row
}

function assertCourseOpen(db: Db, courseId: number): void {
  if (getCourse(db, courseId).archived) throw new AppError('This course is archived and is read-only. Reactivate it to make changes.')
}

function setStemLinks(db: Db, assignmentId: number, subjectId: number, stemIds: number[], keepInactive: Set<number>): void {
  const wanted = [...new Set(stemIds)]
  for (const stemId of wanted) {
    const stem = db.prepare('SELECT subject_id, active FROM stems WHERE id = ?').get(stemId) as { subject_id: number; active: number } | undefined
    if (!stem || stem.subject_id !== subjectId) throw new AppError('A selected stem does not belong to this course’s subject.')
    if (!stem.active && !keepInactive.has(stemId)) throw new AppError('An inactive stem cannot be added to an assignment.')
  }
  db.prepare('DELETE FROM assignment_stems WHERE assignment_id = ?').run(assignmentId)
  const insert = db.prepare('INSERT INTO assignment_stems (assignment_id, stem_id) VALUES (?, ?)')
  for (const stemId of wanted) insert.run(assignmentId, stemId)
}

const NOT_A_SCORE_PAGE =
  'That isn’t a PowerSchool score page link. Open the assignment’s score page in PowerSchool and use its address (it contains “score_assignment”).'

/**
 * Links (or with ''/null unlinks) a PowerSchool assignment; undefined leaves the link alone. The first link sets the
 * course's PowerSchool section, and later links must be in the same section. A new link forgets the last fill.
 */
function applyPowerSchoolLink(db: Db, assignmentId: number, courseId: number, url: string | null | undefined): void {
  if (url === undefined) return
  const current = getAssignmentRow(db, assignmentId).ps_assignment_id
  const forget = 'ps_filled_signature = NULL, ps_filled_at = NULL'
  const text = (url ?? '').trim()
  if (!text) {
    if (current !== null) db.prepare(`UPDATE assignments SET ps_assignment_id = NULL, ${forget}, updated_at = ${NOW} WHERE id = ?`).run(assignmentId)
    return
  }
  const link = parseAssignmentUrl(text)
  if (!link) throw new AppError(NOT_A_SCORE_PAGE)
  const others = db
    .prepare('SELECT COUNT(*) AS n FROM assignments WHERE course_id = ? AND id != ? AND ps_assignment_id IS NOT NULL')
    .get(courseId, assignmentId) as { n: number }
  const section = (db.prepare('SELECT ps_section_id FROM courses WHERE id = ?').get(courseId) as { ps_section_id: number | null }).ps_section_id
  if (others.n > 0 && section !== null && section !== link.sectionId) {
    throw new AppError(
      `That link is for a different PowerSchool class (section ${link.sectionId}) than this course’s other linked assignments (section ${section}).`
    )
  }
  const taken = db
    .prepare(`SELECT a.name, c.name AS course_name FROM assignments a JOIN courses c ON c.id = a.course_id
      WHERE a.ps_assignment_id = ? AND a.id != ?`)
    .get(link.assignmentId, assignmentId) as { name: string; course_name: string } | undefined
  if (taken) throw new AppError(`That PowerSchool assignment is already linked to “${taken.name}” (${taken.course_name}).`)
  db.prepare(`UPDATE courses SET ps_section_id = ?, updated_at = ${NOW} WHERE id = ?`).run(link.sectionId, courseId)
  if (current !== link.assignmentId) {
    db.prepare(`UPDATE assignments SET ps_assignment_id = ?, ${forget}, updated_at = ${NOW} WHERE id = ?`).run(link.assignmentId, assignmentId)
  }
}

/** Records that `signature` (see fillSignature) was filled into PowerSchool and saved. */
export function recordPowerSchoolFill(db: Db, input: { assignmentId: number; signature: string }): void {
  getAssignmentRow(db, input.assignmentId)
  db.prepare(`UPDATE assignments SET ps_filled_signature = ?, ps_filled_at = ${NOW} WHERE id = ?`).run(input.signature, input.assignmentId)
}

export function createAssignment(db: Db, input: { courseId: number } & AssignmentInput): GradebookAssignment {
  const name = validateAssignmentInput(input)
  const course = getCourse(db, input.courseId)
  assertCourseOpen(db, input.courseId)
  const id = transaction(db, () => {
    const next = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM assignments WHERE course_id = ?').get(input.courseId) as { n: number }
    const { lastInsertRowid } = db
      .prepare('INSERT INTO assignments (course_id, name, max_points, weight, due_date, sort_order) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.courseId, name, input.maxPoints, input.weight, input.dueDate, next.n)
    setStemLinks(db, Number(lastInsertRowid), course.subjectId, input.stemIds, new Set())
    applyPowerSchoolLink(db, Number(lastInsertRowid), input.courseId, input.powerSchoolUrl)
    return Number(lastInsertRowid)
  })
  return loadAssignments(db, input.courseId).find((a) => a.id === id)!
}

export function updateAssignment(db: Db, input: { id: number } & AssignmentInput): GradebookAssignment {
  const name = validateAssignmentInput(input)
  const existing = getAssignmentRow(db, input.id)
  const course = getCourse(db, existing.course_id)
  assertCourseOpen(db, existing.course_id)
  transaction(db, () => {
    const tooHigh = db
      .prepare('SELECT COUNT(*) AS n FROM grades WHERE assignment_id = ? AND raw_score > ?')
      .get(input.id, input.maxPoints) as { n: number }
    if (tooHigh.n > 0) {
      throw new AppError(`${tooHigh.n} existing score${tooHigh.n === 1 ? ' is' : 's are'} higher than ${input.maxPoints}. Fix those scores before lowering the maximum.`)
    }
    db.prepare(`UPDATE assignments SET name = ?, max_points = ?, weight = ?, due_date = ?, updated_at = ${NOW} WHERE id = ?`).run(name, input.maxPoints, input.weight, input.dueDate, input.id)
    const linked = db.prepare('SELECT stem_id FROM assignment_stems WHERE assignment_id = ?').all(input.id) as { stem_id: number }[]
    setStemLinks(db, input.id, course.subjectId, input.stemIds, new Set(linked.map((l) => l.stem_id)))
    applyPowerSchoolLink(db, input.id, existing.course_id, input.powerSchoolUrl)
  })
  return loadAssignments(db, existing.course_id).find((a) => a.id === input.id)!
}

/** Archived assignments leave every view and calculation but their scores stay in the database. */
export function archiveAssignment(db: Db, id: number): void {
  const existing = getAssignmentRow(db, id)
  assertCourseOpen(db, existing.course_id)
  db.prepare(`UPDATE assignments SET archived = 1, updated_at = ${NOW} WHERE id = ?`).run(id)
}

export function listArchivedAssignments(db: Db, courseId: number): GradebookAssignment[] {
  getCourse(db, courseId)
  return loadAssignments(db, courseId, 1)
}

export function unarchiveAssignment(db: Db, id: number): void {
  const existing = getAssignmentRow(db, id, true)
  assertCourseOpen(db, existing.course_id)
  db.prepare(`UPDATE assignments SET archived = 0, updated_at = ${NOW} WHERE id = ?`).run(id)
}

/**
 * Late and incomplete marks (either or both) need a numeric score. Changing a score to on time (or to blank/M/E)
 * also drops the submitted date.
 */
export function setRawScore(db: Db, input: { assignmentId: number; studentId: number; rawScore: Score | null; late?: boolean; incomplete?: boolean }): void {
  transaction(db, () => {
    const assignment = getAssignmentRow(db, input.assignmentId)
    assertCourseOpen(db, assignment.course_id)
    const error = validateRawScore(input.rawScore, assignment.max_points)
    if (error) throw new AppError(error)
    const late = input.late === true
    const incomplete = input.incomplete === true
    if (late && typeof input.rawScore !== 'number') throw new AppError('A late mark needs a numeric score.')
    if (incomplete && typeof input.rawScore !== 'number') throw new AppError('An incomplete mark needs a numeric score.')
    const enrolled = db
      .prepare(`SELECT 1 FROM course_enrollments e JOIN students s ON s.id = e.student_id
        WHERE e.course_id = ? AND e.student_id = ? AND e.active = 1 AND s.archived = 0`)
      .get(assignment.course_id, input.studentId)
    if (!enrolled) throw new AppError('This student is not actively enrolled in the course, so scores cannot be entered.')
    if (input.rawScore === null) {
      db.prepare('DELETE FROM grades WHERE assignment_id = ? AND student_id = ?').run(input.assignmentId, input.studentId)
    } else {
      const status: GradeStatus = input.rawScore === 'M' ? 'missing' : input.rawScore === 'E' ? 'exempt' : 'scored'
      const raw = typeof input.rawScore === 'number' ? input.rawScore : 0
      db.prepare(
        `INSERT INTO grades (assignment_id, student_id, raw_score, status, late, incomplete) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (assignment_id, student_id) DO UPDATE SET raw_score = excluded.raw_score, status = excluded.status,
           late = excluded.late, incomplete = excluded.incomplete,
           submitted_date = CASE WHEN excluded.late = 1 THEN grades.submitted_date END, updated_at = ${NOW}`
      ).run(input.assignmentId, input.studentId, raw, status, late ? 1 : 0, incomplete ? 1 : 0)
    }
  })
}

/** Records (or clears, with null) the date a late assignment was handed in. Only late grades have one. */
export function setSubmittedDate(db: Db, input: { assignmentId: number; studentId: number; submittedDate: string | null }): void {
  const assignment = getAssignmentRow(db, input.assignmentId)
  assertCourseOpen(db, assignment.course_id)
  if (input.submittedDate !== null) {
    const error = validateDueDate(input.submittedDate)
    if (error) throw new AppError(error.replace('Due date', 'Submitted date'))
    if (input.submittedDate < assignment.due_date) throw new AppError('Submitted date cannot be before the due date.')
  }
  const { changes } = db
    .prepare(`UPDATE grades SET submitted_date = ?, updated_at = ${NOW} WHERE assignment_id = ? AND student_id = ? AND late = 1`)
    .run(input.submittedDate, input.assignmentId, input.studentId)
  if (changes === 0) throw new AppError('Only late assignments have a submitted date.')
}

export function getStudentDashboard(db: Db, studentId: number): StudentDashboard {
  const student = getStudent(db, studentId)
  const courses: DashboardCourse[] = student.enrollments.map((enrollment) => {
    const course = getCourse(db, enrollment.courseId)
    const assignments = loadAssignments(db, course.id)
    const scores = (
      db
        .prepare(`SELECT g.assignment_id, g.student_id, g.raw_score, g.status, g.late, g.incomplete, g.submitted_date FROM grades g JOIN assignments a ON a.id = g.assignment_id
          WHERE a.course_id = ? AND a.archived = 0 AND g.student_id = ?`)
        .all(course.id, studentId) as unknown as GradeRow[]
    ).map(toRecord)
    return { course, enrollmentActive: enrollment.active, assignments, scores, stems: loadCourseStems(db, course.subjectId, assignments) }
  })
  return { student, courses }
}
