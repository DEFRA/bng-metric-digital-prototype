/**
 * Test-data GeoPackage generator. Wraps bng-library's buffer API in a
 * simple form so testers can produce fixtures from a browser instead of
 * dropping to a shell.
 */

const multer = require('multer')
const { ZipArchive } = require('archiver')
const { PassThrough } = require('node:stream')
const { randomInt } = require('node:crypto')

const MAX_WORKBOOK_BYTES = 25 * 1024 * 1024

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_WORKBOOK_BYTES }
})

const DEFAULT_CENTRE_E = 530000
const DEFAULT_CENTRE_N = 180000
const DEFAULT_NUM_PARCELS = 50
const DEFAULT_COUNT = 1
const MAX_COUNT = 10
const MIN_COUNT = 1
const MIN_PARCELS = 1
const MAX_PARCELS = 500
// Default tree count when the field is blank/invalid. Any explicit count is
// honoured as-is; 0 yields an empty trees layer. Trees alternate urban/rural
// and cycle through the four size bands, so 8 covers every size × type
// combination — hence the default.
const DEFAULT_NUM_TREES = 8
const MIN_TREES = 0
const MAX_TREES = 500

// A random batch: how many files it may hold, and the ranges each file's
// settings are drawn from. Wide enough that files differ in size and content,
// small enough that a batch of the most still downloads in a few seconds.
const MIN_RANDOM_FILES = 1
const MAX_RANDOM_FILES = 200
const RANDOM_PARCELS = { min: 5, max: 150 }
const RANDOM_TREES = { min: 0, max: 40 }
const RANDOM_WORSE_PER_KIND = { min: 0, max: 3 }
// Exclusive upper bound for a file's seed: any 32-bit integer.
const SEED_LIMIT = 2 ** 31

// Lazy-load the generator so a failed install (or wrong Node version) is
// reported when the route is first hit, not at server startup.
let genPromise = null
function getGenerator() {
  if (!genPromise) {
    genPromise = import('bng-library')
  }
  return genPromise
}

function parseIntInRange(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, parsed))
}

function parseCentre(eastingRaw, northingRaw) {
  const easting = Number.parseFloat(eastingRaw)
  const northing = Number.parseFloat(northingRaw)
  if (!Number.isFinite(easting) || !Number.isFinite(northing)) {
    return [DEFAULT_CENTRE_E, DEFAULT_CENTRE_N]
  }
  return [easting, northing]
}

function normaliseFlawsField(value) {
  // govuk-prototype-kit checkbox groups inject a hidden "_unchecked" value
  // so an empty submission is distinguishable from a missing field.
  const isReal = (v) => Boolean(v) && v !== '_unchecked'
  if (Array.isArray(value)) return value.filter(isReal)
  if (typeof value === 'string' && isReal(value)) return [value]
  return []
}

// Each template format's name, as the form and its errors give it.
const FORMAT_NAMES = {
  legacy: 'Natural England template',
  'bng-service': 'BNG Service template'
}

// Prefixed to a flaw's error code in its hint; a flaw the service accepts
// carries a bracketed explanation in place of a code, so it reads on its own.
function triggers(errorCode) {
  return errorCode.startsWith('(') ? errorCode : `triggers ${errorCode}`
}

// What a flaw does and what the service makes of it, in each format when the
// two formats trigger different error codes.
function flawHint(legacy, service) {
  const flaw = legacy ?? service
  if (legacy && service && legacy.errorCode !== service.errorCode) {
    return `${flaw.description} — ${triggers(legacy.errorCode)} in the ${FORMAT_NAMES.legacy}, ${triggers(service.errorCode)} in the ${FORMAT_NAMES['bng-service']}`
  }
  return `${flaw.description} — ${triggers(flaw.errorCode)}`
}

// The format a flaw or purpose is limited to, or null when both have it.
function onlyIn(inLegacy, inService) {
  if (inLegacy && inService) return null
  return inLegacy ? FORMAT_NAMES.legacy : FORMAT_NAMES['bng-service']
}

function onlyInSuffix(inLegacy, inService) {
  const format = onlyIn(inLegacy, inService)
  return format ? ` (${format} only)` : ''
}

// Each flaw category's legend and hint on the form, in the order shown. A
// category the library adds later still gets a section, after these, named
// from its own label.
const FLAW_CATEGORIES = [
  {
    category: 'geometric',
    legend: 'Geometric flaws',
    hint: 'Each picks one invalid shape. Combinable, except where a flaw is marked standalone.'
  },
  {
    category: 'empty',
    legend: 'Empty-layer flaws',
    hint: 'Structurally valid file with one feature layer present but empty. Not combinable with geometric flaws.'
  },
  {
    category: 'attribute',
    legend: 'Attribute-override flaws',
    hint: 'File is geometrically valid; specific column values are pinned so a single attribute validator fires. Not combinable with geometric flaws.'
  },
  {
    category: 'lineage',
    legend: 'Lineage flaws',
    hint: "A post-intervention habitat's link to the baseline habitat it continues is missing or wrong."
  },
  {
    category: 'degrade',
    legend: 'Habitats that get worse',
    hint: 'A habitat or watercourse whose condition gets worse is recorded in a way the service refuses, or saves as Incomplete.'
  },
  {
    category: 'site-change',
    legend: 'Watercourses outside the red line',
    hint: "A re-meandered watercourse's new route, or a baseline watercourse with no type, runs outside the Red Line Boundary."
  },
  {
    category: 'version',
    legend: 'Template-version flaws',
    hint: 'The record naming the template version is missing, duplicated or names a version the service does not support.'
  }
]

function flawText(name, flaw, inLegacy, inService, groupOnlyIn) {
  const notes = []
  if (flaw.standalone) notes.push('standalone')
  const only = onlyIn(inLegacy, inService)
  if (only && only !== groupOnlyIn) notes.push(`${only} only`)
  if (flaw.baselineOnly) notes.push('baseline only')
  return notes.length > 0 ? `${name} (${notes.join(', ')})` : name
}

// One checkbox list for both formats, grouped by category, so the form need
// not change with the format chosen: a flaw only one format can write says so,
// and the POST refuses it in the other. A group whose flaws are all limited to
// one format says so in its legend instead. `selected` re-ticks the flaws a
// refused request asked for.
function groupFlaws(gen, selected = []) {
  const legacy = new Map(
    gen.listFlaws({ format: gen.FORMAT_LEGACY }).map((f) => [f.name, f])
  )
  const service = new Map(
    gen.listFlaws({ format: gen.FORMAT_BNG_SERVICE }).map((f) => [f.name, f])
  )
  const byCategory = new Map()
  for (const name of new Set([...legacy.keys(), ...service.keys()])) {
    const flaw = legacy.get(name) ?? service.get(name)
    if (!byCategory.has(flaw.category)) byCategory.set(flaw.category, [])
    byCategory.get(flaw.category).push({ name, flaw })
  }

  const known = FLAW_CATEGORIES.map((c) => c.category)
  const sections = [
    ...FLAW_CATEGORIES.filter((c) => byCategory.has(c.category)),
    ...[...byCategory.keys()]
      .filter((category) => !known.includes(category))
      .map((category) => ({
        category,
        legend: `${byCategory.get(category)[0].flaw.categoryLabel} flaws`
      }))
  ]
  return sections.map(({ category, legend, hint }) => {
    const flaws = byCategory.get(category)
    const limits = new Set(
      flaws.map(({ name }) => onlyIn(legacy.has(name), service.has(name)))
    )
    const groupOnlyIn = limits.size === 1 ? [...limits][0] : null
    return {
      category,
      legend: groupOnlyIn ? `${legend} (${groupOnlyIn} only)` : legend,
      hint,
      items: flaws.map(({ name, flaw }) => ({
        value: name,
        text: flawText(
          name,
          flaw,
          legacy.has(name),
          service.has(name),
          groupOnlyIn
        ),
        hint: { text: flawHint(legacy.get(name), service.get(name)) },
        checked: selected.includes(name)
      }))
    }
  })
}

function purposesIn(gen, format) {
  const { scenarios } = gen.generatePermutations({ format, manifestOnly: true })
  return new Set(scenarios.map((s) => s.purpose))
}

// The permutation purposes, each labelled with the format it is limited to.
function purposeOptions(gen) {
  const legacy = purposesIn(gen, gen.FORMAT_LEGACY)
  const service = purposesIn(gen, gen.FORMAT_BNG_SERVICE)
  return gen.PERMUTATION_PURPOSES.map((purpose) => ({
    value: purpose,
    text: purpose + onlyInSuffix(legacy.has(purpose), service.has(purpose))
  }))
}

function formOptions(gen, form = {}) {
  return {
    flawGroups: groupFlaws(gen, normaliseFlawsField(form.flaw)),
    purposes: purposeOptions(gen)
  }
}

// Re-render the form with an error, keeping the options and the user's input.
function renderFormError(res, gen, req, error) {
  return res.status(400).render('gen-gpkg/index', {
    ...formOptions(gen, req.body),
    error,
    form: req.body
  })
}

// The template format asked for: the BNG Service template when none was
// chosen, as in the library, and null for one the generator does not know.
function parseFormat(gen, value) {
  const format = value || gen.FORMAT_BNG_SERVICE
  return gen.VALID_FORMATS.has(format) ? format : null
}

function formatError(gen) {
  return `Format must be one of: ${[...gen.VALID_FORMATS].join(', ')}`
}

function sendBuffer(res, { buffer, filenameHint }) {
  res.set('Content-Type', 'application/geopackage+sqlite3')
  res.set('Content-Disposition', `attachment; filename="${filenameHint}"`)
  res.set('Content-Length', String(buffer.length))
  res.send(buffer)
}

function sendZip(res, files, zipFilename) {
  const archive = new ZipArchive({ zlib: { level: 9 } })
  const passthrough = new PassThrough()
  archive.pipe(passthrough)

  res.set('Content-Type', 'application/zip')
  res.set('Content-Disposition', `attachment; filename="${zipFilename}"`)
  passthrough.pipe(res)

  for (const file of files) {
    archive.append(file.buffer, { name: file.filenameHint })
  }
  archive.finalize()
}

async function handleSynthetic(req, res, gen) {
  const numParcels = parseIntInRange(
    req.body.numParcels,
    DEFAULT_NUM_PARCELS,
    MIN_PARCELS,
    MAX_PARCELS
  )
  const numTrees = parseIntInRange(
    req.body.numTrees,
    DEFAULT_NUM_TREES,
    MIN_TREES,
    MAX_TREES
  )
  const count = parseIntInRange(
    req.body.count,
    DEFAULT_COUNT,
    MIN_COUNT,
    MAX_COUNT
  )
  const centre = parseCentre(req.body.centreEasting, req.body.centreNorthing)
  const bad = req.body.bad === 'on' || req.body.bad === 'true'
  const flaws = normaliseFlawsField(req.body.flaw)
  const format = parseFormat(gen, req.body.format)
  if (!format) {
    return renderFormError(res, gen, req, formatError(gen))
  }

  const formatFlaws = new Map(gen.listFlaws({ format }).map((f) => [f.name, f]))
  const unavailable = flaws.filter((name) => !formatFlaws.has(name))
  if (unavailable.length > 0) {
    return renderFormError(
      res,
      gen,
      req,
      `The ${FORMAT_NAMES[format]} cannot be generated with: ${unavailable.join(', ')}. Choose the other template, or clear those flaws.`
    )
  }

  // The stage applies to the BNG Service template only, which holds both
  // stages in one file; a legacy synthetic file is always the one file.
  const stage =
    format === gen.FORMAT_BNG_SERVICE && req.body.stage === 'baseline'
      ? 'baseline'
      : undefined
  const baselineOnly = flaws.filter(
    (name) => formatFlaws.get(name).baselineOnly
  )
  if (baselineOnly.length > 0 && !stage) {
    return renderFormError(
      res,
      gen,
      req,
      `${baselineOnly.join(', ')} can only be written to a baseline file. Choose "Baseline only" under "Which stages", or clear those flaws.`
    )
  }

  // A flaw that cannot find what it changes, such as a lineage flaw on a
  // site too small to have the parcels it needs, is refused with a message
  // the tester can act on, rather than the kit's error page.
  let files
  try {
    files = generateSyntheticFiles(gen, count, {
      numParcels,
      numTrees,
      centre,
      bad,
      flaws,
      format,
      stage
    })
  } catch (err) {
    // The library throws these as plain errors, so any error from it is shown.
    if (err instanceof Error) {
      return renderFormError(res, gen, req, err.message)
    }
    throw err
  }

  // Single file: stream the gpkg directly.
  if (count === 1) {
    return sendBuffer(res, files[0])
  }
  return sendZip(res, files, `bng-test-data-bundle-${Date.now()}.zip`)
}

// `count` synthetic files from the same settings. Each call randomises the
// geometry, so the files differ, mirroring `--count` on the CLI. Each name
// takes the run index, as the second-resolution timestamp in it would
// otherwise collide within a batch.
function generateSyntheticFiles(gen, count, options) {
  if (count === 1) return [gen.generateSyntheticGpkg(options)]
  const pad = String(count).length
  return Array.from({ length: count }, (_, i) => {
    const out = gen.generateSyntheticGpkg(options)
    const indexSuffix = `-${String(i + 1).padStart(pad, '0')}`
    out.filenameHint = out.filenameHint.replace(
      /\.gpkg$/,
      `${indexSuffix}.gpkg`
    )
    return out
  })
}

async function handleWorkbook(req, res, gen) {
  if (!req.file) {
    return renderFormError(
      res,
      gen,
      req,
      'Upload a workbook (.xlsx or .xlsm) to use the workbook flow.'
    )
  }

  const mode = req.body.mode || gen.MODE_BOTH
  if (!gen.VALID_MODES.has(mode)) {
    return renderFormError(
      res,
      gen,
      req,
      `Mode must be one of: ${[...gen.VALID_MODES].join(', ')}`
    )
  }

  const format = parseFormat(gen, req.body.format)
  if (!format) {
    return renderFormError(res, gen, req, formatError(gen))
  }

  const strict = req.body.strict === 'on' || req.body.strict === 'true'
  const centre = parseCentre(req.body.centreEasting, req.body.centreNorthing)

  const result = gen.generateFromWorkbookBuffer({
    workbookBuffer: req.file.buffer,
    workbookFilename: req.file.originalname,
    mode,
    strict,
    centre,
    format
  })

  if (!result.success) {
    return res.status(422).render('gen-gpkg/result', {
      success: false,
      messages: result.messages
    })
  }

  // The BNG Service template holds the whole site, both stages, in one file.
  if (format === gen.FORMAT_BNG_SERVICE) {
    return sendBuffer(res, result)
  }

  const files = []
  if (result.baseline) files.push(result.baseline)
  if (result.postIntervention) files.push(result.postIntervention)

  if (files.length === 1) {
    return sendBuffer(res, files[0])
  }
  return sendZip(res, files, `bng-from-workbook-${Date.now()}.zip`)
}

// Flatten generated scenarios into the { buffer, filenameHint } entries sendZip
// expects, preserving the purpose/ folder layout, and append a manifest.json
// describing the set. A BNG Service template scenario is one GeoPackage; a
// legacy one is a baseline and post-intervention pair. Pure and exported so it
// can be unit-tested.
function permutationsZipFiles({ scenarios, manifest }) {
  const files = []
  for (const scenario of scenarios) {
    if (scenario.geoPackage) {
      files.push({
        buffer: scenario.geoPackage.buffer,
        filenameHint: scenario.geoPackage.path
      })
      continue
    }
    files.push({
      buffer: scenario.baseline.buffer,
      filenameHint: scenario.baseline.path
    })
    files.push({
      buffer: scenario.postIntervention.buffer,
      filenameHint: scenario.postIntervention.path
    })
  }
  files.push({
    buffer: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`),
    filenameHint: 'manifest.json'
  })
  return files
}

// Parse the optional seed field. Blank → undefined (non-deterministic);
// a valid integer → that seed; anything else → undefined (ignored).
function parseSeed(value) {
  if (value === undefined || value === null) {
    return undefined
  }
  const trimmed = String(value).trim()
  if (trimmed === '') {
    return undefined
  }
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isInteger(parsed) && String(parsed) === trimmed
    ? parsed
    : undefined
}

// A whole number from min to max inclusive.
function randomIn({ min, max }) {
  return randomInt(min, max + 1)
}

// A whole number from min to max, or null for anything else, so a value out of
// range is refused rather than quietly changed.
function parseWholeNumber(value, min, max) {
  const trimmed = String(value ?? '').trim()
  const parsed = Number(trimmed)
  if (trimmed === '' || !Number.isInteger(parsed)) return null
  return parsed >= min && parsed <= max ? parsed : null
}

// One file's settings, each drawn at random. The seed then drives every choice
// the generator makes inside the file (habitats, conditions, interventions and
// shapes), so the manifest's settings rebuild the same file. Files are kept
// valid: no flaws, and no irreplaceable habitat, which the service refuses.
function randomSettings(gen, format) {
  const settings = {
    seed: randomInt(SEED_LIMIT),
    numParcels: randomIn(RANDOM_PARCELS),
    numTrees: randomIn(RANDOM_TREES)
  }
  if (format !== gen.FORMAT_BNG_SERVICE) return settings

  // Habitats that get worse are drawn among the template's own features, so
  // only a file with them has any.
  const templateFeatures = randomInt(2) === 1
  if (!templateFeatures) {
    return { ...settings, templateFeatures, irreplaceableLayers: [] }
  }
  return {
    ...settings,
    templateFeatures,
    irreplaceableLayers: [],
    worseHabitatCounts: Object.fromEntries(
      gen.WORSE_KINDS.map((kind) => [kind, randomIn(RANDOM_WORSE_PER_KIND)])
    )
  }
}

// `count` files with random settings, numbered in the order generated, plus a
// manifest.json of each file's settings. Exported so it can be unit-tested.
function randomBatchFiles(gen, { count, format, centre }) {
  const pad = String(count).length
  const files = []
  const manifest = { format, centre, files: [] }
  for (let i = 1; i <= count; i += 1) {
    const settings = randomSettings(gen, format)
    const out = gen.generateSyntheticGpkg({ ...settings, centre, format })
    const filenameHint = `random-${String(i).padStart(pad, '0')}.gpkg`
    files.push({ buffer: out.buffer, filenameHint })
    manifest.files.push({ file: filenameHint, ...settings })
  }
  files.push({
    buffer: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`),
    filenameHint: 'manifest.json'
  })
  return files
}

async function handleRandom(req, res, gen) {
  const format = parseFormat(gen, req.body.format)
  if (!format) {
    return renderFormError(res, gen, req, formatError(gen))
  }

  const count = parseWholeNumber(
    req.body.randomCount,
    MIN_RANDOM_FILES,
    MAX_RANDOM_FILES
  )
  if (count === null) {
    return renderFormError(
      res,
      gen,
      req,
      `Enter how many GeoPackages to generate, as a whole number from ${MIN_RANDOM_FILES} to ${MAX_RANDOM_FILES}.`
    )
  }

  const centre = parseCentre(req.body.centreEasting, req.body.centreNorthing)
  const files = randomBatchFiles(gen, { count, format, centre })
  return sendZip(res, files, `bng-random-${Date.now()}.zip`)
}

async function handlePermutations(req, res, gen) {
  const centre = parseCentre(req.body.centreEasting, req.body.centreNorthing)
  const seed = parseSeed(req.body.seed)
  const requested = req.body.purpose
  const only =
    requested &&
    requested !== 'all' &&
    gen.PERMUTATION_PURPOSES.includes(requested)
      ? requested
      : undefined

  const format = parseFormat(gen, req.body.format)
  if (!format) {
    return renderFormError(res, gen, req, formatError(gen))
  }

  const result = gen.generatePermutations({ seed, only, centre, format })
  if (result.scenarios.length === 0) {
    return renderFormError(
      res,
      gen,
      req,
      `The ${FORMAT_NAMES[format]} has no ${only} scenarios. Choose the other template, or another purpose.`
    )
  }
  const files = permutationsZipFiles(result)
  return sendZip(res, files, `bng-permutations-${Date.now()}.zip`)
}

function registerGenGpkgRoutes(router) {
  router.get('/test-data/gen-gpkg', async function (req, res) {
    const gen = await getGenerator()
    res.render('gen-gpkg/index', formOptions(gen))
  })

  router.post(
    '/test-data/gen-gpkg',
    upload.single('workbook'),
    async function (req, res, next) {
      try {
        const gen = await getGenerator()
        const source = req.body.source
        if (source === 'workbook') {
          return await handleWorkbook(req, res, gen)
        }
        if (source === 'random') {
          return await handleRandom(req, res, gen)
        }
        if (source === 'permutations') {
          return await handlePermutations(req, res, gen)
        }
        return await handleSynthetic(req, res, gen)
      } catch (err) {
        // FlawSelectionError carries a user-facing message; re-render the form
        // with it. Everything else propagates to the kit's default handler.
        if (err && err.name === 'FlawSelectionError') {
          const gen = await getGenerator()
          return renderFormError(res, gen, req, err.message)
        }
        return next(err)
      }
    }
  )
}

module.exports = {
  registerGenGpkgRoutes,
  sendZip,
  permutationsZipFiles,
  randomBatchFiles
}
