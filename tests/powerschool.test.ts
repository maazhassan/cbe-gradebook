import { describe, expect, it } from 'vitest'
import {
  applyCellOp, assignmentUrl, cellMatches, cellTarget, describeCell, fillSignature, fillValue, finalCommitSteps, matchRoster, nextCellOp, opSteps,
  parseAssignmentUrl, returnSteps, rosterSignature
} from '../src/shared/powerschool'
import type { CellOp, CellState, CellTarget } from '../src/shared/powerschool'

const URL_ = 'https://sis.cbe.ab.ca/teachers/index.html#/classes/assignments/score_assignment?sectionId=1547299&assignmentId=3401745'

describe('PowerSchool links', () => {
  it('reads the section and assignment from a score page URL, and builds it back', () => {
    expect(parseAssignmentUrl(URL_)).toEqual({ sectionId: 1547299, assignmentId: 3401745 })
    expect(parseAssignmentUrl(`  ${URL_}  `)).toEqual({ sectionId: 1547299, assignmentId: 3401745 })
    expect(parseAssignmentUrl(URL_.replace('sectionId=1547299&assignmentId=3401745', 'assignmentId=3401745&sectionId=1547299'))).toEqual({
      sectionId: 1547299, assignmentId: 3401745
    })
    expect(assignmentUrl({ sectionId: 1547299, assignmentId: 3401745 })).toBe(URL_)
  })
  it('rejects other pages and other sites', () => {
    expect(parseAssignmentUrl('')).toBeNull()
    expect(parseAssignmentUrl('not a url')).toBeNull()
    expect(parseAssignmentUrl(URL_.replace('sis.cbe.ab.ca', 'sis.example.com'))).toBeNull()
    expect(parseAssignmentUrl(URL_.replace('https:', 'http:'))).toBeNull()
    expect(parseAssignmentUrl(URL_.replace('score_assignment', 'edit_assignment'))).toBeNull()
    expect(parseAssignmentUrl(URL_.replace('&assignmentId=3401745', ''))).toBeNull()
    expect(parseAssignmentUrl(URL_.replace('3401745', '0'))).toBeNull()
    expect(parseAssignmentUrl(URL_.replace('3401745', '34a'))).toBeNull()
  })
})

describe('fill values', () => {
  it('types the grade, a late grade, missing and exempt', () => {
    const none = { late: false, incomplete: false }
    expect(fillValue(9, none, 10)).toBe('4')
    expect(fillValue(7, { late: true, incomplete: false }, 10)).toBe('3L')
    expect(fillValue(5, { late: false, incomplete: true }, 10)).toBe('2I')
    expect(fillValue(5, { late: true, incomplete: true }, 10)).toBe('2LI')
    expect(fillValue('M', none, 10)).toBe('MI')
    expect(fillValue('E', none, 10)).toBe('EX')
  })
  it('signature ignores student order but not values, stems or the link', () => {
    const a = fillSignature(5, 2, [[1, '3'], [2, '4']])
    expect(fillSignature(5, 2, [[2, '4'], [1, '3']])).toBe(a)
    expect(fillSignature(5, 2, [[1, '3L'], [2, '4']])).not.toBe(a)
    expect(fillSignature(5, 3, [[1, '3'], [2, '4']])).not.toBe(a)
    expect(fillSignature(6, 2, [[1, '3'], [2, '4']])).not.toBe(a)
    expect(fillSignature(5, 2, [[1, '3']])).not.toBe(a)
  })
})

describe('roster matching', () => {
  const students = [
    { id: 1, firstName: 'Ada', lastName: 'Lovelace' },
    { id: 2, firstName: 'José', lastName: "O'Brien-Smith" },
    { id: 3, firstName: 'Mary', lastName: 'Chen' },
    { id: 4, firstName: 'Sam', lastName: 'Taylor' }
  ]
  it('matches "Last, First" ignoring case, accents and punctuation, in PowerSchool row order', () => {
    const m = matchRoster(['Chen, Mary', 'OBrien Smith, Jose', 'LOVELACE, ADA', 'Taylor, Sam'], students)
    expect(m.rowStudents).toEqual([3, 2, 1, 4])
    expect(m.extraInPowerSchool).toEqual([])
    expect(m.missingFromPowerSchool).toEqual([])
    expect(rosterSignature(m)).toBeNull()
  })
  it('falls back to the first word of the first name (middle names) when unambiguous', () => {
    expect(matchRoster(['Chen, Mary Anne'], students).rowStudents).toEqual([3])
    const twins = [{ id: 7, firstName: 'Mary', lastName: 'Chen' }, { id: 8, firstName: 'Mary', lastName: 'Chen' }]
    expect(matchRoster(['Chen, Mary Anne'], twins).rowStudents).toEqual([null])
  })
  it('reports students on either side only, and the signature changes with the differences', () => {
    const m = matchRoster(['Chen, Mary', 'Newkid, Nora', 'Lovelace, Ada'], students)
    expect(m.rowStudents).toEqual([3, null, 1])
    expect(m.extraInPowerSchool).toEqual(['Newkid, Nora'])
    expect(m.missingFromPowerSchool).toEqual(["O'Brien-Smith, José", 'Taylor, Sam'])
    const sig = rosterSignature(m)
    expect(sig).not.toBeNull()
    expect(rosterSignature(matchRoster(['Lovelace, Ada', 'Chen, Mary', 'Newkid, Nora'], students))).toBe(sig)
    expect(rosterSignature(matchRoster(['Chen, Mary', 'Other, Olive', 'Lovelace, Ada'], students))).not.toBe(sig)
  })
  it('pairs identical names one to one', () => {
    const twins = [{ id: 7, firstName: 'Mary', lastName: 'Chen' }, { id: 8, firstName: 'Mary', lastName: 'Chen' }]
    expect(matchRoster(['Chen, Mary', 'Chen, Mary'], twins).rowStudents).toEqual([7, 8])
    expect(matchRoster(['Chen, Mary', 'Chen, Mary', 'Chen, Mary'], twins).rowStudents).toEqual([null, null, null])
  })
})

const cell = (text: string, ...flags: CellState['flags']): CellState => ({ text, flags })
/** Runs the per-cell loop against a PowerSchool that behaves as modelled; returns the changes made. */
function settle(start: CellState, target: CellTarget): CellOp[] {
  const ops: CellOp[] = []
  let state = start
  for (let op = nextCellOp(state, target); op; op = nextCellOp(state, target)) {
    ops.push(op)
    state = applyCellOp(state, op)
    if (ops.length > 8) throw new Error('did not settle')
  }
  expect(cellMatches(state, target)).toBe(true)
  return ops
}

describe('score sheet cells', () => {
  it('targets: collected in the score column (not for missing); grade and flags in stem columns', () => {
    expect(cellTarget('4', true)).toEqual({ text: null, flags: { co: true } })
    expect(cellTarget('MI', true)).toEqual({ text: null, flags: { co: false } })
    expect(cellTarget('3L', false)).toEqual({ text: '3', flags: { la: true, mi: false, ex: false, ab: false, in: false } })
    expect(cellTarget('3I', false)).toEqual({ text: '3', flags: { la: false, mi: false, ex: false, ab: false, in: true } })
    expect(cellTarget('1LI', false)).toEqual({ text: '1', flags: { la: true, mi: false, ex: false, ab: false, in: true } })
    expect(cellTarget('1LI', true)).toEqual({ text: null, flags: { co: true } })
    expect(cellTarget('MI', false)).toEqual({ text: '1', flags: { la: false, mi: true, ex: false, ab: false, in: false } })
    expect(cellTarget('EX', false)).toEqual({ text: '', flags: { la: false, mi: false, ex: true, ab: false, in: false } })
  })

  it('on a blank sheet, types what the old macro typed: grade, then the marker', () => {
    expect(settle(cell(''), cellTarget('4', true))).toEqual([{ kind: 'toggle', flag: 'co' }])
    expect(settle(cell(''), cellTarget('MI', true))).toEqual([])
    expect(settle(cell(''), cellTarget('4', false))).toEqual([{ kind: 'type', text: '4' }])
    expect(settle(cell(''), cellTarget('3L', false))).toEqual([{ kind: 'type', text: '3' }, { kind: 'toggle', flag: 'la' }])
    expect(settle(cell(''), cellTarget('MI', false))).toEqual([{ kind: 'type', text: '1' }, { kind: 'toggle', flag: 'mi' }])
    expect(settle(cell(''), cellTarget('1LI', false))).toEqual([{ kind: 'type', text: '1' }, { kind: 'toggle', flag: 'la' }, { kind: 'toggle', flag: 'in' }])
  })

  it('leaves matching cells alone, so re-filling an unchanged sheet types nothing', () => {
    expect(settle(cell('', 'co'), cellTarget('4', true))).toEqual([])
    expect(settle(cell('3', 'la'), cellTarget('3L', false))).toEqual([])
    expect(settle(cell('3.0'), cellTarget('3', false))).toEqual([])
    expect(settle(cell('1', 'mi'), cellTarget('MI', false))).toEqual([])
  })

  it('changes only what differs, turning flags off before turning others on', () => {
    // 3 + late -> 4 on time: overwrite the score, then toggle late off.
    expect(settle(cell('3', 'la'), cellTarget('4', false))).toEqual([{ kind: 'type', text: '4' }, { kind: 'toggle', flag: 'la' }])
    // A collected student who is now missing.
    expect(settle(cell('', 'co'), cellTarget('MI', true))).toEqual([{ kind: 'toggle', flag: 'co' }])
    // 3 + late + absent -> exempt: clear the score, late and absent off, exempt on.
    expect(settle(cell('3', 'la', 'ab'), cellTarget('EX', false))).toEqual([
      { kind: 'clear', count: 1 }, { kind: 'toggle', flag: 'la' }, { kind: 'toggle', flag: 'ab' }, { kind: 'toggle', flag: 'ex' }
    ])
    // Exempt -> missing.
    expect(settle(cell('', 'ex'), cellTarget('MI', false))).toEqual([{ kind: 'type', text: '1' }, { kind: 'toggle', flag: 'ex' }, { kind: 'toggle', flag: 'mi' }])
    // Late + incomplete -> incomplete only; incomplete -> late + incomplete with a new score.
    expect(settle(cell('1', 'in', 'la'), cellTarget('1I', false))).toEqual([{ kind: 'toggle', flag: 'la' }])
    expect(settle(cell('1', 'in'), cellTarget('2LI', false))).toEqual([{ kind: 'type', text: '2' }, { kind: 'toggle', flag: 'la' }])
    // Flags PowerSchool keeps in the score column other than collected are not touched.
    expect(settle(cell('', 'co', 'la'), cellTarget('4', true))).toEqual([])
  })

  it('keystrokes for changes and for stepping off and back onto a cell', () => {
    expect(opSteps({ kind: 'type', text: '3' })).toEqual([{ text: '3' }])
    expect(opSteps({ kind: 'toggle', flag: 'la' })).toEqual([{ text: 'la' }])
    expect(opSteps({ kind: 'clear', count: 2 })).toEqual([{ key: 'Backspace' }, { key: 'Backspace' }])
    expect(returnSteps(0, 3, 1, 5)).toEqual([{ key: 'Enter' }, { key: 'Up' }])
    expect(returnSteps(2, 3, 1, 5)).toEqual([{ key: 'Up' }, { key: 'Down' }])
    expect(returnSteps(0, 1, 1, 5)).toEqual([{ key: 'Right' }, { key: 'Left' }])
    expect(returnSteps(0, 1, 4, 5)).toEqual([{ key: 'Left' }, { key: 'Right' }])
    expect(returnSteps(0, 1, 0, 1)).toEqual([])
    expect(finalCommitSteps(3, 5)).toEqual([{ key: 'Left' }])
    expect(finalCommitSteps(3, 1)).toEqual([{ key: 'Up' }])
  })

  it('describes cells for error messages', () => {
    expect(describeCell(cell('3', 'la'))).toBe('3 + late')
    expect(describeCell(cell(''))).toBe('blank')
    expect(describeCell(cellTarget('EX', false))).toBe('blank + exempt')
    expect(describeCell(cellTarget('4', true))).toBe('collected')
  })
})
