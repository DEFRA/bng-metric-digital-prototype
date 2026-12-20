const test = require('node:test')
const assert = require('node:assert/strict')
const {
  metric,
  SECTIONS,
  columnFilterChange,
  hiddenBaselineColumns,
  hiddenPostInterventionColumns,
  setHiddenPostInterventionColumns
} = require('../app/routes/project-dashboard-v4')

// Round 7 (project-dashboard-v4): the column filters, and the incomplete
// baseline rows' effect on the results and trading summary.

const area = SECTIONS['area-habitats']
const fakeRequest = (data = {}) => ({ session: { data } })
const near = (actual, expected) =>
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    `expected ${expected}, got ${actual}`
  )

test('columnFilterChange: "Show / hide" hides every unchecked column', () => {
  assert.deepEqual(
    columnFilterChange(
      { columnsApplied: 'true', columns: ['units', 'delay'] },
      'columns',
      ['status', 'units', 'delay'],
      []
    ),
    ['status']
  )
})

test('columnFilterChange: one checked column arrives as a string', () => {
  assert.deepEqual(
    columnFilterChange(
      { columnsApplied: 'true', columns: 'units' },
      'columns',
      ['status', 'units', 'delay'],
      []
    ),
    ['status', 'delay']
  )
})

test('columnFilterChange: nothing checked hides every column', () => {
  assert.deepEqual(
    columnFilterChange(
      { columnsApplied: 'true' },
      'columns',
      ['status', 'units'],
      []
    ),
    ['status', 'units']
  )
})

test('columnFilterChange: a tag shows that column again', () => {
  assert.deepEqual(
    columnFilterChange(
      { showColumn: 'units' },
      'columns',
      ['status', 'units', 'delay'],
      ['units', 'delay']
    ),
    ['delay']
  )
})

test('columnFilterChange: "Clear" shows every column', () => {
  assert.deepEqual(
    columnFilterChange(
      { showColumn: 'all' },
      'columns',
      ['status', 'units'],
      ['status', 'units']
    ),
    []
  )
})

test('columnFilterChange: any other request changes nothing', () => {
  assert.equal(columnFilterChange({}, 'columns', ['status'], ['status']), null)
})

test('hiddenBaselineColumns: maps the old split column keys, once each', () => {
  const req = fakeRequest({
    baselineHiddenColumns: {
      'area-habitats': [
        'retained-area',
        'retained-units',
        'lost-units',
        'status'
      ]
    }
  })
  assert.deepEqual(hiddenBaselineColumns(req, area), [
    'retained',
    'lost',
    'status'
  ])
})

test('hiddenBaselineColumns: nothing saved hides nothing', () => {
  assert.deepEqual(hiddenBaselineColumns(fakeRequest(), area), [])
})

test('post-intervention hidden columns are kept per section and tab', () => {
  const req = fakeRequest()
  setHiddenPostInterventionColumns(req, area, 'enhanced', ['delay'])
  setHiddenPostInterventionColumns(req, area, 'created', ['units'])
  setHiddenPostInterventionColumns(req, SECTIONS.hedgerows, 'created', [
    'status'
  ])
  assert.deepEqual(hiddenPostInterventionColumns(req, area, 'enhanced'), [
    'delay'
  ])
  assert.deepEqual(hiddenPostInterventionColumns(req, area, 'created'), [
    'units'
  ])
  assert.deepEqual(hiddenPostInterventionColumns(req, area, 'retained'), [])
  assert.deepEqual(
    hiddenPostInterventionColumns(req, SECTIONS.hedgerows, 'created'),
    ['status']
  )
})

test('incomplete baseline rows have no units and no condition flag', () => {
  for (const ref of ['AH-004', 'AH-016']) {
    const h = metric.area.baseline.find((row) => row.ref === ref)
    assert.equal(h.units, null, `${ref} units`)
    assert.equal(h.condition, '', `${ref} condition`)
  }
  assert.equal(
    metric.flags.some(
      (f) =>
        f.ref === 'AH-016' &&
        f.phase === 'Baseline' &&
        /condition/i.test(f.detail)
    ),
    false
  )
})

test('the trading summary no longer counts the incomplete rows', () => {
  const workbook = require('../app/data/project-dashboard-v2.json')
  const removed = ['AH-004', 'AH-016'].map(
    (ref) => workbook.area.baseline.find((row) => row.ref === ref).units
  )
  const before = workbook.area.tradingSummary.medium
  const after = metric.area.tradingSummary.medium

  // Both rows are Medium Heathland and shrub, so their losses come off
  // that broad habitat and the Medium band total.
  const heathland = (band) =>
    band.items
      .filter((i) => i.broadHabitat === 'Heathland and shrub')
      .reduce((total, i) => total + i.change, 0)
  near(heathland(after), heathland(before) + removed[0] + removed[1])

  // Together the itemised bands (Medium and Low) move by the same amount as
  // the net change on the result cards, so the two agree. Round 6's
  // incomplete enhanced rows, in both bands, move both as well.
  const bandsTotal = (ts) => ts.medium.total + ts.low.total
  near(
    bandsTotal(metric.area.tradingSummary) -
      bandsTotal(workbook.area.tradingSummary),
    metric.area.results.netUnitChange - workbook.area.results.netUnitChange
  )
  near(
    metric.area.results.netUnitChange,
    metric.area.results.postInterventionUnits -
      metric.area.results.baselineUnits
  )
})
