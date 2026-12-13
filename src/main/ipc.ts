import { z } from 'zod'
import { ipcMain } from 'electron'
import type { Api, ApiEnvelope, ApiMethod } from '@shared/types'
import { API_METHODS } from '@shared/types'
import { AppError } from './db/connection'

const id = z.number().int().positive()
const text = (max: number) => z.string().max(max)
const name = text(200)
const stemIds = z.array(id).max(100)
const assignment = {
  name, maxPoints: z.number().finite(), weight: z.number().finite(), dueDate: z.string(), stemIds,
  powerSchoolUrl: z.string().max(2000).nullable().optional()
}
const comments = { positiveComment1: text(5000), positiveComment2: text(5000), growthComment: text(5000) }

/** Input schemas, one per channel. Every handler parses its arguments through these. */
export const schemas = {
  getAppInfo: z.tuple([]),
  listSubjects: z.tuple([]),
  listStems: z.tuple([]),
  createStem: z.tuple([z.object({ subjectId: id, name })]),
  renameStem: z.tuple([z.object({ id, name })]),
  setStemActive: z.tuple([z.object({ id, active: z.boolean() })]),
  moveStem: z.tuple([z.object({ id, direction: z.enum(['up', 'down']) })]),
  listCourses: z.tuple([]),
  createCourse: z.tuple([z.object({ name, subjectId: id })]),
  updateCourse: z.tuple([z.object({ id, name })]),
  setCourseArchived: z.tuple([z.object({ id, archived: z.boolean() })]),
  listStudents: z.tuple([]),
  getStudent: z.tuple([id]),
  createStudent: z.tuple([z.object({ firstName: name, lastName: name, courseIds: z.array(id).max(100) })]),
  updateStudent: z.tuple([z.object({ id, firstName: name, lastName: name })]),
  setStudentArchived: z.tuple([z.object({ id, archived: z.boolean() })]),
  updateStudentComments: z.tuple([z.object({ id, ...comments })]),
  setEnrollment: z.tuple([z.object({ studentId: id, courseId: id, active: z.boolean() })]),
  importRoster: z.tuple([
    z.object({
      rows: z
        .array(
          z.discriminatedUnion('action', [
            z.object({ action: z.literal('create'), firstName: name, lastName: name }),
            z.object({ action: z.literal('existing'), studentId: id })
          ])
        )
        .max(5000),
      courseIds: z.array(id).max(100)
    })
  ]),
  getGradebook: z.tuple([id]),
  createAssignment: z.tuple([z.object({ courseId: id, ...assignment })]),
  updateAssignment: z.tuple([z.object({ id, ...assignment })]),
  archiveAssignment: z.tuple([id]),
  unarchiveAssignment: z.tuple([id]),
  listArchivedAssignments: z.tuple([id]),
  setRawScore: z.tuple([z.object({ assignmentId: id, studentId: id, rawScore: z.union([z.number().finite(), z.enum(['M', 'E'])]).nullable(), late: z.boolean().optional(), incomplete: z.boolean().optional() })]),
  setSubmittedDate: z.tuple([z.object({ assignmentId: id, studentId: id, submittedDate: z.string().max(10).nullable() })]),
  enrollStudents: z.tuple([z.object({ courseId: id, studentIds: z.array(id).max(500) })]),
  getStudentDashboard: z.tuple([id]),
  listLogEntries: z.tuple([z.object({ archived: z.boolean(), studentId: id.optional() })]),
  createLogEntry: z.tuple([z.object({ studentId: id, title: text(200), body: text(20_000) })]),
  updateLogEntry: z.tuple([z.object({ id, studentId: id, title: text(200), body: text(20_000) })]),
  setLogEntryArchived: z.tuple([z.object({ id, archived: z.boolean() })]),
  createBackup: z.tuple([]),
  restoreBackup: z.tuple([]),
  saveTextFile: z.tuple([z.object({ defaultName: text(200), content: text(20_000_000) })]),
  pickRosterFile: z.tuple([]),
  openPowerSchool: z.union([z.tuple([]), z.tuple([z.object({ sectionId: id, assignmentId: id })])]),
  getPowerSchoolPage: z.tuple([]),
  startPowerSchoolFill: z.tuple([z.object({ courseId: id, assignmentIds: z.array(id).min(1).max(500) })]),
  cancelPowerSchoolFill: z.tuple([]),
  getPowerSchoolSignIn: z.tuple([]),
  savePowerSchoolSignIn: z.tuple([z.object({ username: text(200), password: text(500) })]),
  forgetPowerSchoolSignIn: z.tuple([]),
  signOutOfPowerSchool: z.tuple([])
} satisfies Record<ApiMethod, z.ZodType>

export type Handlers = { [K in ApiMethod]: (...args: Parameters<Api[K]>) => ReturnType<Api[K]> | Awaited<ReturnType<Api[K]>> }

export function registerIpc(handlers: Handlers): void {
  for (const method of API_METHODS) {
    ipcMain.handle(`api:${method}`, async (_event, ...args: unknown[]): Promise<ApiEnvelope<unknown>> => {
      try {
        const parsed = schemas[method].safeParse(args)
        if (!parsed.success) throw new AppError('Invalid request.')
        const fn = handlers[method] as (...a: unknown[]) => unknown
        return { ok: true, data: await fn(...(parsed.data as unknown[])) }
      } catch (error) {
        if (!(error instanceof AppError)) console.error(`[ipc ${method}]`, error)
        return { ok: false, error: error instanceof AppError ? error.message : 'Something went wrong. Your data was not changed.' }
      }
    })
  }
}
