import { describe, expect, it } from 'bun:test'
import { computeGridWindow } from './media-grid-view'

describe('computeGridWindow', () => {
  const pitch = 226
  const height = 800

  it('renders everything when unmeasured (rowPitch 0)', () => {
    const w = computeGridWindow({ count: 500, columns: 4, rowPitch: 0, viewportTop: 0, viewportHeight: height })
    expect(w.virtualized).toBe(false)
    expect(w.startIndex).toBe(0)
    expect(w.endIndex).toBe(500)
  })

  it('renders everything below the virtualization threshold', () => {
    const w = computeGridWindow({ count: 48, columns: 4, rowPitch: pitch, viewportTop: 0, viewportHeight: height })
    expect(w.virtualized).toBe(false)
    expect(w.endIndex).toBe(48)
  })

  it('windows the top of a large grid with overscan', () => {
    const w = computeGridWindow({ count: 400, columns: 4, rowPitch: pitch, viewportTop: 0, viewportHeight: height })
    expect(w.virtualized).toBe(true)
    expect(w.startRow).toBe(0)
    // ceil(800/226)=4 visible rows + 2 overscan = 6 rows = 24 items
    expect(w.endIndex).toBe(24)
    expect(w.totalRows).toBe(100)
  })

  it('windows the middle of the grid', () => {
    const w = computeGridWindow({
      count: 400,
      columns: 4,
      rowPitch: pitch,
      viewportTop: pitch * 20,
      viewportHeight: height,
    })
    expect(w.startRow).toBe(18)
    expect(w.startIndex).toBe(72)
    // ceil((4520+800)/226)=24 rows visible end + 2 overscan = row 26
    expect(w.endRow).toBe(26)
    expect(w.endIndex).toBe(104)
  })

  it('clamps at the bottom of the grid', () => {
    const w = computeGridWindow({
      count: 400,
      columns: 4,
      rowPitch: pitch,
      viewportTop: pitch * 500,
      viewportHeight: height,
    })
    expect(w.endRow).toBe(100)
    expect(w.endIndex).toBe(400)
  })

  it('respects column count for index math', () => {
    const w = computeGridWindow({
      count: 400,
      columns: 2,
      rowPitch: pitch,
      viewportTop: pitch * 20,
      viewportHeight: height,
    })
    expect(w.startIndex).toBe(36)
    expect(w.totalRows).toBe(200)
  })
})
