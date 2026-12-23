const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { Writable } = require('node:stream')
const Database = require('better-sqlite3')
const XLSX = require('xlsx')
const {
  hasAreaShortfall,
  sendZip,
  permutationsZipFiles,
  randomBatchFiles,
  registerGenGpkgRoutes
} = require('../app/routes/gen-gpkg')
const { BARE_GROUND, makeWorkbookBuffer } = require('./helpers/metric-workbook')

// Capture the POST handler the route registers, so a test can drive it with a
// fake req/res without standing up the whole prototype-kit server (and its
// auth / https / CSRF middleware, which are the kit's, not ours).
function getPostHandler() {
  let handler
  const router = {
    get() {},
    post(_path, ...rest) {
      handler = rest[rest.length - 1]
    }
  }
  registerGenGpkgRoutes(router)
  return handler
}

// Local-file-header signature that begins every zip: "PK\x03\x04".
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04])

// Minimal Express-like response: a writable sink (sendZip pipes into it) that
// also records the headers sendZip sets.
function makeFakeRes() {
  const chunks = []
  const res = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk))
      cb()
    }
  })
  res.headers = {}
  res.set = (key, value) => {
    res.headers[key] = value
    return res
  }
  res.send = (body) => res.end(body)
  res.body = () => Buffer.concat(chunks)
  return res
}

// Every GeoPackage is a SQLite database, and starts with its header string.
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0')

// Post a workbook through the route and collect the response. Without a file,
// it posts the small synthetic workbook.
async function postWorkbook(
  body,
  file = { buffer: makeWorkbookBuffer(), originalname: 'metric.xlsx' }
) {
  const handler = getPostHandler()
  const res = makeFakeRes()
  const finished = new Promise((resolve) => res.on('finish', resolve))
  const req = {
    body: { source: 'workbook', ...body },
    file
  }

  await handler(req, res, (err) => {
    if (err) throw err
  })
  await finished
  return res
}

function countRows(gpkg, table) {
  const db = new Database(gpkg)
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n
  } finally {
    db.close()
  }
}

// Guards the archiver contract sendZip depends on. archiver 8 (ESM-only)
// dropped the callable `archiver('zip', ...)` factory for the `ZipArchive`
// class; this test fails fast if a future bump changes that API again — the
// exact regression that shipped when archiver was auto-bumped 7 -> 8.
test('sendZip streams a valid multi-entry zip and sets download headers', async () => {
  const res = makeFakeRes()
  const files = [
    {
      buffer: Buffer.from('baseline gpkg bytes'),
      filenameHint: 'site-baseline.gpkg'
    },
    {
      buffer: Buffer.from('post-intervention gpkg bytes'),
      filenameHint: 'site-post-intervention.gpkg'
    }
  ]

  const finished = new Promise((resolve) => res.on('finish', resolve))
  sendZip(res, files, 'bundle.zip')
  await finished

  const out = res.body()
  assert.deepEqual(out.subarray(0, 4), ZIP_MAGIC, 'output should be a zip')
  assert.ok(
    out.length > files[0].buffer.length,
    'zip should contain the entries'
  )
  assert.equal(res.headers['Content-Type'], 'application/zip')
  assert.equal(
    res.headers['Content-Disposition'],
    'attachment; filename="bundle.zip"'
  )
})

test('permutationsZipFiles maps each scenario to two gpkgs plus a manifest', async () => {
  const gen = await import('bng-library')
  const result = gen.generatePermutations({
    only: 'net-gain',
    seed: 1,
    format: gen.FORMAT_LEGACY
  })
  const files = permutationsZipFiles(result)

  // two GeoPackages per scenario, plus a single manifest.json.
  assert.equal(files.length, result.scenarios.length * 2 + 1)
  assert.ok(
    files.every((f) => Buffer.isBuffer(f.buffer)),
    'every entry carries a buffer'
  )
  assert.ok(
    files.some((f) => f.filenameHint === 'manifest.json'),
    'a manifest is included'
  )
  assert.ok(
    files.some((f) =>
      f.filenameHint.startsWith('net-gain/net-gain-met-baseline.gpkg')
    ),
    'entries keep the purpose/ folder layout'
  )
})

test('permutations bundle streams as a valid zip', async () => {
  const gen = await import('bng-library')
  const result = gen.generatePermutations({
    only: 'net-gain',
    seed: 1,
    format: gen.FORMAT_LEGACY
  })
  const files = permutationsZipFiles(result)

  const res = makeFakeRes()
  const finished = new Promise((resolve) => res.on('finish', resolve))
  sendZip(res, files, 'bng-permutations.zip')
  await finished

  assert.deepEqual(res.body().subarray(0, 4), ZIP_MAGIC)
  assert.equal(res.headers['Content-Type'], 'application/zip')
})

test('generatePermutations is byte-reproducible for the same seed', async () => {
  const gen = await import('bng-library')
  const a = gen.generatePermutations({
    only: 'net-gain',
    seed: 5,
    format: gen.FORMAT_LEGACY
  })
  const b = gen.generatePermutations({
    only: 'net-gain',
    seed: 5,
    format: gen.FORMAT_LEGACY
  })
  assert.equal(
    Buffer.compare(
      a.scenarios[0].postIntervention.buffer,
      b.scenarios[0].postIntervention.buffer
    ),
    0
  )
})

test('POST source=permutations streams a zip through the route', async () => {
  const handler = getPostHandler()
  const res = makeFakeRes()
  const finished = new Promise((resolve) => res.on('finish', resolve))
  const req = {
    body: {
      source: 'permutations',
      purpose: 'net-gain',
      seed: '3',
      centreEasting: '530000',
      centreNorthing: '180000'
    }
  }

  await handler(req, res, (err) => {
    if (err) throw err
  })
  await finished

  assert.deepEqual(res.body().subarray(0, 4), ZIP_MAGIC, 'a zip is streamed')
  assert.equal(res.headers['Content-Type'], 'application/zip')
  assert.match(res.headers['Content-Disposition'], /bng-permutations-\d+\.zip/)
})

test('POST source=workbook refuses a format the generator does not know', async () => {
  const handler = getPostHandler()
  const rendered = {}
  const res = {
    status(code) {
      rendered.status = code
      return res
    },
    render(view, data) {
      rendered.view = view
      rendered.data = data
    }
  }
  const req = {
    body: { source: 'workbook', format: 'shapefile', mode: 'both' },
    file: { buffer: Buffer.from('not read'), originalname: 'metric.xlsm' }
  }

  await handler(req, res, (err) => {
    if (err) throw err
  })

  assert.equal(rendered.status, 400)
  assert.equal(rendered.view, 'gen-gpkg/index')
  assert.match(rendered.data.error, /legacy, bng-service/)
  assert.deepEqual(rendered.data.form, req.body, 'the form values are kept')
  assert.ok(rendered.data.purposes.length > 0, 'the purposes are listed')
  assert.ok(
    rendered.data.flawGroups.some((g) => g.category === 'geometric'),
    'flaws are listed'
  )
})

test('POST source=workbook format=bng-service downloads one GeoPackage with both stages', async () => {
  const res = await postWorkbook({ format: 'bng-service', mode: 'both' })

  const out = res.body()
  assert.deepEqual(out.subarray(0, SQLITE_MAGIC.length), SQLITE_MAGIC)
  assert.equal(res.headers['Content-Type'], 'application/geopackage+sqlite3')
  assert.match(
    res.headers['Content-Disposition'],
    /^attachment; filename="metric-bng-service-[\d-]+\.gpkg"$/
  )
  assert.equal(res.headers['Content-Length'], String(out.length))
  assert.equal(countRows(out, 'Area Habitats Baseline'), 1)
  assert.equal(countRows(out, 'Area Habitats Post-Intervention'), 1)
})

test('POST source=workbook format=bng-service mode=baseline leaves the post-intervention layers empty', async () => {
  const res = await postWorkbook({ format: 'bng-service', mode: 'baseline' })

  const out = res.body()
  assert.deepEqual(out.subarray(0, SQLITE_MAGIC.length), SQLITE_MAGIC)
  assert.match(
    res.headers['Content-Disposition'],
    /filename="metric-bng-service-baseline-[\d-]+\.gpkg"/
  )
  assert.equal(countRows(out, 'Area Habitats Baseline'), 1)
  assert.equal(countRows(out, 'Area Habitats Post-Intervention'), 0)
})

test('POST source=workbook with no format downloads one BNG Service template GeoPackage', async () => {
  const res = await postWorkbook({ mode: 'both' })

  const out = res.body()
  assert.deepEqual(out.subarray(0, SQLITE_MAGIC.length), SQLITE_MAGIC)
  assert.match(
    res.headers['Content-Disposition'],
    /filename="metric-bng-service-[\d-]+\.gpkg"/
  )
})

test('POST source=workbook format=legacy keeps the baseline and post-intervention zip', async () => {
  const res = await postWorkbook({ format: 'legacy', mode: 'both' })

  assert.deepEqual(res.body().subarray(0, 4), ZIP_MAGIC, 'a zip is streamed')
  assert.equal(res.headers['Content-Type'], 'application/zip')
  assert.match(res.headers['Content-Disposition'], /bng-from-workbook-\d+\.zip/)
})

// Green walls take no ground: the Metric leaves them out of the site area.
// So a workbook whose created ground uses all the lost ground, as a correct
// one's does, can still create walls, and the GeoPackage must hold them.
test('POST source=workbook keeps the green walls a workbook creates on a site with no spare ground', async () => {
  const wall = (type) => ({
    broad: 'Urban',
    type,
    area: 0.25,
    distinctiveness: 'Low',
    condition: 'Moderate'
  })
  const res = await postWorkbook(
    { format: 'bng-service', mode: 'both' },
    {
      buffer: makeWorkbookBuffer({
        createdHabitats: [
          BARE_GROUND,
          wall('Facade-bound green wall'),
          wall('Ground based green wall')
        ]
      }),
      originalname: 'metric.xlsx'
    }
  )

  const db = new Database(res.body())
  try {
    const walls = db
      .prepare(
        `SELECT "Retention Category" AS retention, "Proposed Habitat Type" AS type,
                Area AS area, parent_uuid AS parent
           FROM "Vertical Area Habitats Post-Intervention" ORDER BY fid`
      )
      .all()
    assert.deepEqual(walls, [
      {
        retention: 'Created',
        type: 'Facade-bound green wall',
        area: 0.25,
        parent: null
      },
      {
        retention: 'Created',
        type: 'Ground based green wall',
        area: 0.25,
        parent: null
      }
    ])
  } finally {
    db.close()
  }
  assert.equal(countRows(res.body(), 'Area Habitats Post-Intervention'), 1)
})

// UAT #18: a 1 km hedgerow with 0.6 km retained and 0.8 km enhanced, made to
// test that the service catches parts longer than their hedgerow, came out
// with the enhanced part cut to 0.4 km, so there was nothing to catch. Each
// part now keeps the length the metric gives it, linked to its hedgerow.
test("POST source=workbook keeps a hedgerow's retained and enhanced lengths when they are longer than it", async () => {
  const res = await postWorkbook(
    { format: 'bng-service', mode: 'both' },
    {
      buffer: makeWorkbookBuffer({
        retained: 1,
        createdHabitats: [],
        baselineHedgerow: { km: 1, retainedKm: 0.6, enhancedKm: 0.8 }
      }),
      originalname: 'metric.xlsx'
    }
  )

  const db = new Database(res.body())
  try {
    const parent = db
      .prepare('SELECT feature_uuid AS uuid FROM "Hedgerows Baseline"')
      .get().uuid
    const parts = db
      .prepare(
        `SELECT "Habitat Ref" AS ref, "Retention Category" AS retention,
                ROUND(Length, 3) AS length, parent_uuid AS parent
           FROM "Hedgerows Post-Intervention" ORDER BY fid`
      )
      .all()
    assert.deepEqual(parts, [
      { ref: 'HG001a', retention: 'Retained', length: 600, parent },
      { ref: 'HG001b', retention: 'Enhanced', length: 800, parent }
    ])
  } finally {
    db.close()
  }
})

test('POST source=workbook names the rows it could not place, and gives no file', async () => {
  const handler = getPostHandler()
  const rendered = {}
  const res = {
    status(code) {
      rendered.status = code
      return res
    },
    render(view, data) {
      rendered.view = view
      rendered.data = data
    }
  }
  // The baseline habitat is all kept, so the created one has no ground.
  const req = {
    body: { source: 'workbook', format: 'bng-service', mode: 'both' },
    file: {
      buffer: makeWorkbookBuffer({
        retained: 1,
        createdHabitats: [{ ...BARE_GROUND, area: 0.5 }]
      }),
      originalname: 'metric.xlsx'
    }
  }

  await handler(req, res, (err) => {
    if (err) throw err
  })

  assert.equal(rendered.status, 422)
  assert.equal(rendered.view, 'gen-gpkg/result')
  assert.equal(rendered.data.success, false)
  assert.deepEqual(rendered.data.missing, [
    'Area Habitats Post-Intervention H002'
  ])
  assert.equal(rendered.data.areaShortfall, true)
})

test('POST source=workbook names a created habitat the lost ground is too small for, with the hint', async () => {
  const handler = getPostHandler()
  const rendered = {}
  const res = {
    status(code) {
      rendered.status = code
      return res
    },
    render(view, data) {
      rendered.view = view
      rendered.data = data
    }
  }
  // Half the 1 ha baseline is lost, and 0.7 ha is created on it.
  const req = {
    body: { source: 'workbook', format: 'bng-service', mode: 'both' },
    file: {
      buffer: makeWorkbookBuffer({
        retained: 0.5,
        createdHabitats: [{ ...BARE_GROUND, area: 0.7 }]
      }),
      originalname: 'metric.xlsx'
    }
  }

  await handler(req, res, (err) => {
    if (err) throw err
  })

  assert.equal(rendered.status, 422)
  assert.equal(rendered.data.success, false)
  assert.equal(rendered.data.missing.length, 1)
  assert.match(
    rendered.data.missing[0],
    /^Area Habitats Post-Intervention H\d{3}, .*created as 0\.7 ha .*but only 0\.5 ha could be drawn, 0\.2 ha \(2,000 m²\) short: the metric creates more area habitat than it loses/
  )
  assert.equal(rendered.data.areaShortfall, true)
})

test('blames a want of lost area only for an area habitat row with no shape', () => {
  assert.equal(hasAreaShortfall(['Area Habitats Post-Intervention H002']), true)
  assert.equal(hasAreaShortfall(['Area Habitats Baseline H001']), true)
  assert.equal(
    hasAreaShortfall([
      'Hedgerows Post-Intervention HG001',
      'Watercourses Baseline R001',
      'Individual Trees Post-Intervention T001-2',
      'Vertical Area Habitats Post-Intervention V002',
      'Area Habitats Post-Intervention H001, enhanced into Facade-bound green wall, a vertical area habitat'
    ]),
    false
  )
  assert.equal(hasAreaShortfall([]), false)
})

test('blames a want of lost area for an area habitat drawn short of its metric area', () => {
  assert.equal(
    hasAreaShortfall([
      'Area Habitats Post-Intervention H004, Other neutral grassland created as 0.75 ha (A-2 Ref 1), but only 0.3 ha could be drawn, 0.45 ha (4,500 m²) short: the metric creates more area habitat than it loses, so reduce the created area by that much. The metric\'s own check allows up to 0.01 ha between them, so it may still say "Area Acceptable"'
    ]),
    true
  )
  assert.equal(
    hasAreaShortfall([
      'Area Habitats Post-Intervention H002, a 0.30005 ha piece of the Other neutral grassland created as 0.80005 ha (A-2 Ref 1), split across lost parcels, but only 0.3 ha could be drawn, 0.00005 ha (0.5 m²) short: the metric creates more area habitat than it loses, so reduce the created area by that much.'
    ]),
    true
  )
})

// UAT #22 (BMD-1281): a hedgerow far longer than the 1 ha site holds was left
// out of the file without a word. Generation now fails in either template,
// naming the hedgerow, its length and the site's area, and no file is sent.
for (const format of ['bng-service', 'legacy']) {
  test(`POST source=workbook format=${format} refuses a hedgerow too long for the site`, async () => {
    const handler = getPostHandler()
    const rendered = {}
    const res = {
      status(code) {
        rendered.status = code
        return res
      },
      render(view, data) {
        rendered.view = view
        rendered.data = data
      }
    }
    const req = {
      body: { source: 'workbook', format, mode: 'both' },
      file: {
        buffer: makeWorkbookBuffer({
          createdHedgerowOnly: true,
          createdHedgerowKm: 23
        }),
        originalname: 'metric.xlsx'
      }
    }

    await handler(req, res, (err) => {
      if (err) throw err
    })

    assert.equal(rendered.status, 422)
    assert.equal(rendered.view, 'gen-gpkg/result')
    assert.equal(rendered.data.success, false)
    assert.ok(
      rendered.data.messages.some((m) =>
        m.message.includes(
          'Hedgerows Post-Intervention HG001, 23 km long, too long to fit inside the 1 ha site, which holds a line of at most 10 km'
        )
      ),
      'the message names the hedgerow, its length and the site area'
    )
    // The result page lists it, with why, and gives no lost-area advice.
    assert.deepEqual(rendered.data.missing, [
      'Hedgerows Post-Intervention HG001, 23 km long, too long to fit inside the 1 ha site, which holds a line of at most 10 km'
    ])
    assert.equal(rendered.data.areaShortfall, false)
  })
}

// The Statutory Metric workbooks Defra published on GOV.UK (macro-disabled),
// each filled in for the same whole site and saved by Excel with its values
// calculated, as a user's own workbook would be. bng-library's
// workbookFromGeoPackage wrote the site into the published file, from the
// harness's example-files/service-template/valid/default-site.gpkg, and Excel
// recalculated and saved it. Only the input cells were changed: the sheets,
// header rows and formulas are Defra's. These are the two releases the upload
// hint names.
//
// They must be saved by Excel, not LibreOffice. Excel keeps the ranges Defra's
// sheets declare, which reach about 16,000 columns (A-1 in 1.0.4; B-1, B-3,
// C-1 and C-3 in 1.1.1); LibreOffice trims them. Reading those ranges cell by
// cell took over 20 seconds for 1.1.1 and timed the upload out at the gateway.
const METRIC_RELEASES = [
  {
    version: '1.0.4',
    wideSheet: 'A-1 On-Site Habitat Baseline',
    wideRange: 'A1:XFA265'
  },
  {
    version: '1.1.1',
    wideSheet: 'B-1 On-Site Hedge Baseline',
    wideRange: 'B1:XEZ366'
  }
]

// Well over the 2 or 3 seconds a read takes, and well under the 20 or more a
// 1.1.1 read took before the reader trimmed the ranges.
const MAX_READ_MS = 15000

function readMetricFixture(version) {
  return fs.readFileSync(
    path.join(__dirname, 'fixtures', `statutory-metric-${version}.xlsx`)
  )
}

// What the site in the fixtures holds, row by row.
const FIXTURE_ROW_COUNTS = {
  habitats: 55,
  habitatsCreated: 31,
  habitatsEnhanced: 19,
  hedgerows: 13,
  hedgerowsCreated: 7,
  hedgerowsEnhanced: 3,
  watercourses: 6,
  watercoursesCreated: 3,
  watercoursesEnhanced: 1,
  trees: 24,
  treesCreated: 1
}

function rowCounts(workbook) {
  return {
    habitats: workbook.habitats.baseline.length,
    habitatsCreated: workbook.habitats.created.length,
    habitatsEnhanced: workbook.habitats.enhancements.length,
    hedgerows: workbook.hedgerows.baseline.length,
    hedgerowsCreated: workbook.hedgerows.created.length,
    hedgerowsEnhanced: workbook.hedgerows.enhancements.length,
    watercourses: workbook.watercourses.baseline.length,
    watercoursesCreated: workbook.watercourses.created.length,
    watercoursesEnhanced: workbook.watercourses.enhancements.length,
    trees: workbook.trees.baseline.length,
    treesCreated: workbook.trees.created.length
  }
}

function assertWithinTimeLimit(started, what) {
  const elapsed = performance.now() - started
  assert.ok(
    elapsed < MAX_READ_MS,
    `${what} took ${Math.round(elapsed)} ms, more than ${MAX_READ_MS} ms`
  )
}

for (const { version, wideSheet, wideRange } of METRIC_RELEASES) {
  const fileName = `statutory-metric-${version}.xlsx`

  test(`the ${version} fixture is the published Statutory Metric ${version}`, () => {
    const workbook = XLSX.read(readMetricFixture(version), {
      type: 'buffer',
      sheets: ['Version History']
    })
    const versions = XLSX.utils
      .sheet_to_json(workbook.Sheets['Version History'], { header: 1 })
      .map((row) => row[0])
      .filter((cell) => /^Version \d/.test(cell))

    assert.equal(versions.at(-1), `Version ${version}`)
  })

  test(`the ${version} fixture keeps the wide range Excel saves`, () => {
    const workbook = XLSX.read(readMetricFixture(version), {
      type: 'buffer',
      sheets: [wideSheet]
    })

    assert.equal(workbook.Sheets[wideSheet]['!ref'], wideRange)
  })

  test(`the workbook reader reads every row of a Statutory Metric ${version} workbook`, async () => {
    const gen = await import('bng-library')
    const buffer = readMetricFixture(version)
    const started = performance.now()
    const workbook = gen.readMetricWorkbookFromBuffer(buffer, fileName)

    assertWithinTimeLimit(started, 'reading')
    assert.deepEqual(workbook.summary, { warnings: [], skipped: [] })
    assert.deepEqual(rowCounts(workbook), FIXTURE_ROW_COUNTS)
    // Distinctiveness is a formula in the metric, so it reads only from a
    // workbook saved with its values calculated.
    for (const habitat of workbook.habitats.baseline) {
      assert.ok(
        habitat.distinctiveness,
        `habitat ${habitat.ref} distinctiveness`
      )
    }
  })

  test(`POST source=workbook converts a Statutory Metric ${version} workbook to one BNG Service GeoPackage`, async () => {
    const buffer = readMetricFixture(version)
    const started = performance.now()
    const res = await postWorkbook(
      { format: 'bng-service', mode: 'both' },
      { buffer, originalname: fileName }
    )

    assertWithinTimeLimit(started, 'the upload')
    const out = res.body()
    assert.deepEqual(out.subarray(0, SQLITE_MAGIC.length), SQLITE_MAGIC)
    assert.ok(
      res.headers['Content-Disposition'].startsWith(
        `attachment; filename="statutory-metric-${version}-bng-service-`
      ),
      res.headers['Content-Disposition']
    )
    assert.equal(countRows(out, 'Red Line Boundary'), 1)
    // Of the 55 A-1 rows, 5 are green walls or hard structures, which take no
    // ground: they are drawn as lines on the vertical layers. One is kept,
    // one enhanced and three lost, and A-2 creates two more walls.
    assert.equal(countRows(out, 'Area Habitats Baseline'), 50)
    assert.equal(countRows(out, 'Vertical Area Habitats Baseline'), 5)
    assert.equal(countRows(out, 'Vertical Area Habitats Post-Intervention'), 4)
    assert.equal(countRows(out, 'Hedgerows Baseline'), 13)
    assert.equal(countRows(out, 'Watercourses Baseline'), 6)
    assert.equal(countRows(out, 'Individual Trees Baseline'), 24)
    for (const layer of [
      'Area Habitats Post-Intervention',
      'Vertical Area Habitats Post-Intervention',
      'Hedgerows Post-Intervention',
      'Watercourses Post-Intervention',
      'Individual Trees Post-Intervention'
    ]) {
      assert.ok(countRows(out, layer) > 0, `${layer} has features`)
    }
  })
}

// Post a form through the route, expecting it to re-render the form.
async function postExpectingForm(body) {
  const handler = getPostHandler()
  const rendered = {}
  const res = {
    status(code) {
      rendered.status = code
      return res
    },
    render(view, data) {
      rendered.view = view
      rendered.data = data
    }
  }

  await handler({ body }, res, (err) => {
    if (err) throw err
  })
  return rendered
}

// Post a form through the route and collect the download.
async function postExpectingDownload(body) {
  const handler = getPostHandler()
  const res = makeFakeRes()
  const finished = new Promise((resolve) => res.on('finish', resolve))

  await handler({ body }, res, (err) => {
    if (err) throw err
  })
  await finished
  return res
}

test('permutationsZipFiles maps each BNG Service template scenario to one gpkg plus a manifest', async () => {
  const gen = await import('bng-library')
  const result = gen.generatePermutations({
    only: 'net-gain',
    seed: 1,
    format: gen.FORMAT_BNG_SERVICE
  })
  const files = permutationsZipFiles(result)

  assert.equal(files.length, result.scenarios.length + 1)
  assert.ok(
    files.some((f) => f.filenameHint === 'net-gain/net-gain-met.gpkg'),
    'one GeoPackage per scenario, in its purpose/ folder'
  )
  assert.ok(files.some((f) => f.filenameHint === 'manifest.json'))
})

test('POST source=permutations format=bng-service streams a zip of BNG Service template files', async () => {
  const res = await postExpectingDownload({
    source: 'permutations',
    format: 'bng-service',
    purpose: 'vertical-area',
    seed: '3'
  })

  assert.deepEqual(res.body().subarray(0, 4), ZIP_MAGIC, 'a zip is streamed')
  assert.match(res.headers['Content-Disposition'], /bng-permutations-\d+\.zip/)
})

test('POST source=permutations refuses a purpose the chosen template has no scenarios for', async () => {
  const rendered = await postExpectingForm({
    source: 'permutations',
    format: 'legacy',
    purpose: 'vertical-area'
  })

  assert.equal(rendered.status, 400)
  assert.match(
    rendered.data.error,
    /Natural England template has no vertical-area scenarios/
  )
})

test('POST source=permutations refuses a format the generator does not know', async () => {
  const rendered = await postExpectingForm({
    source: 'permutations',
    format: 'shapefile'
  })

  assert.equal(rendered.status, 400)
  assert.match(rendered.data.error, /legacy, bng-service/)
})

test('POST source=synthetic format=bng-service downloads one BNG Service template GeoPackage', async () => {
  const res = await postExpectingDownload({
    source: 'synthetic',
    format: 'bng-service',
    numParcels: '5',
    flaw: ['_unchecked', 'lineage-parent-missing']
  })

  const out = res.body()
  assert.deepEqual(out.subarray(0, SQLITE_MAGIC.length), SQLITE_MAGIC)
  assert.match(
    res.headers['Content-Disposition'],
    /filename="bng-service-test-data-lineage-parent-missing-[\d-]+\.gpkg"/
  )
  assert.ok(countRows(out, 'Area Habitats Post-Intervention') > 0)
})

test('POST source=synthetic format=bng-service zips several files', async () => {
  const res = await postExpectingDownload({
    source: 'synthetic',
    format: 'bng-service',
    numParcels: '5',
    count: '2'
  })

  assert.deepEqual(res.body().subarray(0, 4), ZIP_MAGIC, 'a zip is streamed')
  assert.match(
    res.headers['Content-Disposition'],
    /bng-test-data-bundle-\d+\.zip/
  )
})

test('POST source=synthetic refuses a flaw the chosen template cannot write', async () => {
  const rendered = await postExpectingForm({
    source: 'synthetic',
    format: 'legacy',
    flaw: ['lineage-parent-missing', 'no-trees']
  })

  assert.equal(rendered.status, 400)
  assert.match(
    rendered.data.error,
    /Natural England template cannot be generated with: lineage-parent-missing\./
  )
})

test('POST source=synthetic refuses a format the generator does not know', async () => {
  const rendered = await postExpectingForm({
    source: 'synthetic',
    format: 'shapefile'
  })

  assert.equal(rendered.status, 400)
  assert.match(rendered.data.error, /legacy, bng-service/)
})

test('the form labels the flaws and purposes only one template has', async () => {
  const rendered = await postExpectingForm({
    source: 'synthetic',
    format: 'shapefile'
  })
  const { flawGroups, purposes } = rendered.data
  const group = (category) => flawGroups.find((g) => g.category === category)
  const flaw = (category, name) =>
    group(category).items.find((f) => f.value === name)

  assert.equal(
    group('lineage').legend,
    'Lineage flaws (BNG Service template only)'
  )
  assert.equal(
    flaw('lineage', 'lineage-parent-missing').text,
    'lineage-parent-missing',
    'the legend says the template once, not each item again'
  )
  assert.equal(
    flaw('site-change', 'untyped-watercourse-outside-at-limit').text,
    'untyped-watercourse-outside-at-limit (baseline only)'
  )
  assert.equal(group('attribute').legend, 'Attribute-override flaws')
  assert.match(
    flaw('attribute', 'tree-count-not-whole').text,
    /\(Natural England template only\)$/
  )
  assert.equal(flaw('geometric', 'parcel-too-small').text, 'parcel-too-small')
  assert.match(
    flaw('geometric', 'iggi-outside').hint.text,
    /triggers GPKG_UNEXPECTED_FEATURE_LAYER in the Natural England template, triggers VERTICAL_HABITATS_OUTSIDE_REDLINE in the BNG Service template$/
  )
  assert.deepEqual(
    purposes.find((p) => p.value === 'vertical-area'),
    {
      value: 'vertical-area',
      text: 'vertical-area (BNG Service template only)'
    }
  )
  assert.deepEqual(
    purposes.find((p) => p.value === 'net-gain'),
    {
      value: 'net-gain',
      text: 'net-gain'
    }
  )
})

test('randomBatchFiles numbers each file and records its random settings', async () => {
  const gen = await import('bng-library')
  const files = randomBatchFiles(gen, {
    count: 3,
    format: gen.FORMAT_BNG_SERVICE,
    centre: [530000, 180000]
  })

  assert.deepEqual(
    files.map((f) => f.filenameHint),
    ['random-1.gpkg', 'random-2.gpkg', 'random-3.gpkg', 'manifest.json']
  )
  for (const file of files.slice(0, 3)) {
    assert.deepEqual(file.buffer.subarray(0, SQLITE_MAGIC.length), SQLITE_MAGIC)
  }

  const manifest = JSON.parse(files[3].buffer.toString())
  assert.equal(manifest.format, gen.FORMAT_BNG_SERVICE)
  assert.equal(manifest.files.length, 3)
  for (const entry of manifest.files) {
    assert.ok(Number.isInteger(entry.seed))
    assert.ok(entry.numParcels >= 5 && entry.numParcels <= 150)
    assert.ok(entry.numTrees >= 0 && entry.numTrees <= 40)
    assert.deepEqual(entry.irreplaceableLayers, [])
    assert.equal(typeof entry.templateFeatures, 'boolean')
    if (entry.templateFeatures) {
      assert.deepEqual(Object.keys(entry.worseHabitatCounts), gen.WORSE_KINDS)
    } else {
      assert.equal(entry.worseHabitatCounts, undefined)
    }
  }
})

test('a random file is rebuilt byte for byte from its manifest settings', async () => {
  const gen = await import('bng-library')
  const centre = [530000, 180000]
  const files = randomBatchFiles(gen, {
    count: 1,
    format: gen.FORMAT_BNG_SERVICE,
    centre
  })
  const { file, ...settings } = JSON.parse(files[1].buffer.toString()).files[0]

  const again = gen.generateSyntheticGpkg({
    ...settings,
    centre,
    format: gen.FORMAT_BNG_SERVICE
  })
  assert.equal(file, 'random-1.gpkg')
  assert.equal(Buffer.compare(again.buffer, files[0].buffer), 0)
})

test('randomBatchFiles writes the Natural England template when asked', async () => {
  const gen = await import('bng-library')
  const files = randomBatchFiles(gen, {
    count: 2,
    format: gen.FORMAT_LEGACY,
    centre: [530000, 180000]
  })

  const manifest = JSON.parse(files[2].buffer.toString())
  assert.equal(manifest.format, gen.FORMAT_LEGACY)
  assert.equal(manifest.files[0].worseHabitatCounts, undefined)
  assert.deepEqual(
    files[0].buffer.subarray(0, SQLITE_MAGIC.length),
    SQLITE_MAGIC
  )
})

test('POST source=random streams a zip of the number of files asked for', async () => {
  const res = await postExpectingDownload({
    source: 'random',
    randomCount: '12'
  })

  assert.deepEqual(res.body().subarray(0, 4), ZIP_MAGIC, 'a zip is streamed')
  assert.match(res.headers['Content-Disposition'], /bng-random-\d+\.zip/)
  const entries = res
    .body()
    .toString('latin1')
    .match(/random-\d+\.gpkg/g)
  assert.deepEqual(
    [...new Set(entries)].sort(),
    Array.from(
      { length: 12 },
      (_, i) => `random-${String(i + 1).padStart(2, '0')}.gpkg`
    )
  )
})

for (const randomCount of ['0', '201', '2.5', 'ten', '']) {
  test(`POST source=random refuses ${JSON.stringify(randomCount)} as the number of files`, async () => {
    const rendered = await postExpectingForm({ source: 'random', randomCount })

    assert.equal(rendered.status, 400)
    assert.match(rendered.data.error, /whole number from 1 to 200/)
    assert.equal(rendered.data.form.randomCount, randomCount)
  })
}

test('every flaw category the library lists gets a section on the form', async () => {
  const gen = await import('bng-library')
  const rendered = await postExpectingForm({
    source: 'synthetic',
    format: 'shapefile'
  })
  const categories = new Set(
    [gen.FORMAT_LEGACY, gen.FORMAT_BNG_SERVICE].flatMap((format) =>
      gen.listFlaws({ format }).map((f) => f.category)
    )
  )

  assert.deepEqual(
    new Set(rendered.data.flawGroups.map((g) => g.category)),
    categories
  )
  for (const group of rendered.data.flawGroups) {
    assert.ok(group.legend, `${group.category} has a legend`)
  }
})

test('a refused request re-ticks the flaws it asked for', async () => {
  const rendered = await postExpectingForm({
    source: 'synthetic',
    format: 'legacy',
    flaw: ['_unchecked', 'lineage-parent-missing', 'no-trees']
  })
  const ticked = rendered.data.flawGroups
    .flatMap((g) => g.items)
    .filter((item) => item.checked)
    .map((item) => item.value)

  assert.deepEqual(ticked.sort(), ['lineage-parent-missing', 'no-trees'])
  assert.equal(rendered.data.form.source, 'synthetic')
})

test('POST source=synthetic shows a flaw the site cannot carry as a form error', async () => {
  const rendered = await postExpectingForm({
    source: 'synthetic',
    format: 'bng-service',
    numParcels: '1',
    flaw: 'lineage-parent-wrong'
  })

  assert.equal(rendered.status, 400)
  // Which check the one random parcel fails first depends on what it draws.
  assert.match(
    rendered.data.error,
    /lineage-parent-wrong needs at least two|a lineage flaw needs a Retained or Enhanced/
  )
})

test('POST source=synthetic refuses a baseline-only flaw without the baseline stage', async () => {
  const rendered = await postExpectingForm({
    source: 'synthetic',
    format: 'bng-service',
    flaw: 'untyped-watercourse-outside-at-limit'
  })

  assert.equal(rendered.status, 400)
  assert.match(
    rendered.data.error,
    /untyped-watercourse-outside-at-limit can only be written to a baseline file/
  )
})

test('POST source=synthetic stage=baseline writes a baseline-only flaw', async () => {
  const res = await postExpectingDownload({
    source: 'synthetic',
    format: 'bng-service',
    stage: 'baseline',
    numParcels: '5',
    flaw: 'untyped-watercourse-outside-at-limit'
  })

  const out = res.body()
  assert.deepEqual(out.subarray(0, SQLITE_MAGIC.length), SQLITE_MAGIC)
  assert.match(
    res.headers['Content-Disposition'],
    /untyped-watercourse-outside-at-limit-baseline-[\d-]+\.gpkg/
  )
  assert.equal(countRows(out, 'Area Habitats Post-Intervention'), 0)
})

test('POST source=random flaws the number of files asked for', async () => {
  const gen = await import('bng-library')
  const files = randomBatchFiles(gen, {
    count: 10,
    flawedCount: 4,
    format: gen.FORMAT_BNG_SERVICE,
    centre: [530000, 180000]
  })
  const manifest = JSON.parse(files.at(-1).buffer.toString())
  const flawed = manifest.files.filter((entry) => entry.flaws)

  assert.equal(flawed.length, 4)
  for (const entry of flawed) {
    assert.match(entry.file, new RegExp(`-${entry.flaws[0]}\\.gpkg$`))
    assert.match(entry.expectedError, /^[A-Z_]+$/)
  }
  assert.deepEqual(
    files.slice(0, -1).map((f) => f.filenameHint),
    manifest.files.map((e) => e.file)
  )
})

test('POST source=random with flawedCount streams a zip with the flawed files named', async () => {
  const res = await postExpectingDownload({
    source: 'random',
    randomCount: '6',
    flawedCount: '6'
  })

  assert.deepEqual(res.body().subarray(0, 4), ZIP_MAGIC, 'a zip is streamed')
  const names = res
    .body()
    .toString('latin1')
    .match(/random-\d+-[a-z-]+\.gpkg/g)
  assert.equal(new Set(names).size, 6, 'every file is named for its flaw')
})

test('POST source=random with a blank flawedCount gives valid files only', async () => {
  const res = await postExpectingDownload({
    source: 'random',
    randomCount: '3',
    flawedCount: ''
  })

  const names = new Set(
    res
      .body()
      .toString('latin1')
      .match(/random-\d+[a-z-]*\.gpkg/g)
  )
  assert.deepEqual([...names].sort(), [
    'random-1.gpkg',
    'random-2.gpkg',
    'random-3.gpkg'
  ])
})

for (const flawedCount of ['-1', '11', '2.5', 'some']) {
  test(`POST source=random refuses ${JSON.stringify(flawedCount)} flawed files out of 10`, async () => {
    const rendered = await postExpectingForm({
      source: 'random',
      randomCount: '10',
      flawedCount
    })

    assert.equal(rendered.status, 400)
    assert.match(
      rendered.data.error,
      /how many of the 10 GeoPackages should contain flaws, as a whole number from 0 to 10/
    )
    assert.equal(rendered.data.form.flawedCount, flawedCount)
  })
}

test('randomBatchFiles keeps each file’s warnings in its manifest entry', () => {
  const gen = {
    generateRandomBatch: () => ({
      files: [
        {
          buffer: Buffer.from('one'),
          filenameHint: 'random-1.gpkg',
          messages: [
            { level: 'info', message: 'drawn' },
            { level: 'warn', message: 'a value the template does not offer' }
          ]
        },
        {
          buffer: Buffer.from('two'),
          filenameHint: 'random-2.gpkg',
          messages: [{ level: 'info', message: 'drawn' }]
        }
      ],
      manifest: {
        files: [{ file: 'random-1.gpkg' }, { file: 'random-2.gpkg' }]
      }
    })
  }

  const files = randomBatchFiles(gen, { count: 2 })
  const manifest = JSON.parse(files.at(-1).buffer.toString())

  assert.deepEqual(manifest.files[0].warnings, [
    'a value the template does not offer'
  ])
  assert.equal('warnings' in manifest.files[1], false)
})

// Shown on the form either way, but logged only when it is not a choice the
// tester made: a FlawSelectionError says what to change.
for (const [label, body, logged] of [
  [
    'a flaw the site cannot carry',
    {
      source: 'synthetic',
      format: 'bng-service',
      numParcels: '1',
      flaw: 'lineage-parent-wrong'
    },
    true
  ],
  [
    'a flaw selection the library refuses',
    {
      source: 'synthetic',
      format: 'legacy',
      numTrees: '0',
      flaw: 'tree-count-not-whole'
    },
    false
  ]
]) {
  test(`POST source=synthetic with ${label} shows it on the form, logged: ${logged}`, async (t) => {
    const errors = t.mock.method(console, 'error', () => {})
    const rendered = await postExpectingForm(body)

    assert.equal(rendered.status, 400)
    assert.ok(rendered.data.error)
    assert.equal(errors.mock.callCount() > 0, logged)
  })
}
