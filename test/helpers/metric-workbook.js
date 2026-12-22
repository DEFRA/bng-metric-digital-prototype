const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const XLSX = require('xlsx')

// The one habitat the small workbook creates by default: 1 ha of Bare ground,
// on the 1 ha its baseline habitat loses.
const BARE_GROUND = {
  broad: 'Urban',
  type: 'Bare ground',
  area: 1,
  distinctiveness: 'Low',
  condition: 'Moderate'
}

// A small metric workbook: one 1 ha baseline habitat, lost, and one created
// habitat. It has only the sheets and columns the workbook reader needs.
// With createdHedgerowOnly, a created hedgerow replaces the created habitat;
// createdHedgerowKm sets its length. createdHabitats replaces the created
// habitat with those given, and retained keeps that much of the baseline
// habitat, losing the rest.
function makeWorkbookBuffer({
  createdHedgerowOnly = false,
  createdHedgerowKm = 0.1,
  createdHabitats = [BARE_GROUND],
  retained = 0
} = {}) {
  const significance =
    'Area/compensation not in local strategy/ no local strategy'
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([
      [
        'Ref',
        'Broad Habitat',
        'Habitat Type',
        'Area (hectares)',
        'Distinctiveness',
        'Condition',
        'Strategic significance',
        'Area retained',
        'Area enhanced',
        'Area habitat lost'
      ],
      [],
      [
        '1',
        'Urban',
        'Artificial unvegetated, unsealed surface',
        1,
        'V.Low',
        'N/A - Other',
        significance,
        retained,
        0,
        1 - retained
      ]
    ]),
    'A-1 On-Site Habitat Baseline'
  )
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([
      [
        'Ref',
        'Broad Habitat',
        'Proposed habitat',
        'Habitat',
        'Area (hectares)',
        'Distinctiveness',
        'Condition',
        'Strategic significance'
      ],
      [],
      ...(createdHedgerowOnly
        ? []
        : createdHabitats.map((h, i) => [
            String(i + 1),
            h.broad,
            h.type,
            `${h.broad} - ${h.type}`,
            h.area,
            h.distinctiveness,
            h.condition,
            significance
          ]))
    ]),
    'A-2 On-Site Habitat Creation'
  )
  if (createdHedgerowOnly) {
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([
        [
          'Ref',
          'Habitat type',
          'Length (km)',
          'Distinctiveness',
          'Condition',
          'Strategic significance'
        ],
        [],
        [
          '1',
          'Native hedgerow',
          createdHedgerowKm,
          'Low',
          'Moderate',
          significance
        ]
      ]),
      'B-2 On-Site Hedge Creation'
    )
  }
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' })
}

// Generate a BNG Service GeoPackage from the small workbook, and write it to a
// temporary file. The file holds both stages; mode "baseline" leaves the
// post-intervention layers empty.
async function writeBngServiceFile(mode = 'both', workbookOptions = {}) {
  const gen = await import('bng-library')
  const result = gen.generateFromWorkbookBuffer({
    workbookBuffer: makeWorkbookBuffer(workbookOptions),
    workbookFilename: 'metric.xlsx',
    mode,
    format: gen.FORMAT_BNG_SERVICE
  })
  if (!result.success) {
    throw new Error(`could not generate the file: ${result.messages}`)
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bng-service-'))
  const target = path.join(dir, 'bng-service.gpkg')
  fs.writeFileSync(target, result.buffer)
  return target
}

module.exports = { BARE_GROUND, makeWorkbookBuffer, writeBngServiceFile }
