const test = require('node:test')
const assert = require('node:assert/strict')
const { parseGeoPackage } = require('../app/lib/geopackage-parser')
const {
  registerOnSitePostInterventionRoutes
} = require('../app/routes/on-site-post-intervention')

// A BNG Service template file from the generator, read the way an upload is,
// and walked through the post-intervention summary and edit pages: Created
// habitats, a timing field left empty because the other is above zero,
// strategic significance of Low or High, and the Comment column are the
// template's own, and each must survive the pages as the file has them.

const POST_LAYER = 'Area Habitats Post-Intervention'
const SUMMARY = 'GET /on-site-post-intervention/habitats-summary'
const EDIT_PAGE = 'GET /on-site-post-intervention/habitat/:parcelRef/edit'
const EDIT = 'POST /on-site-post-intervention/habitat/:parcelRef/edit'
// A seed whose site has Created habitats with an empty timing field, and
// both Low and High strategic significance.
const SEED = 4

function handlers() {
  const captured = new Map()
  const record =
    (method) =>
    (routePath, ...chain) => {
      captured.set(`${method} ${routePath}`, chain.at(-1))
    }
  registerOnSitePostInterventionRoutes({
    get: record('GET'),
    post: record('POST')
  })
  return (key) => captured.get(key)
}

function fakeResponse() {
  return {
    statusCode: 200,
    status(code) {
      this.statusCode = code
      return this
    },
    send(body) {
      this.body = body
      return this
    },
    redirect(target) {
      this.redirectedTo = target
      return this
    },
    render(view, model) {
      this.model = model
      return this
    },
    json(body) {
      this.body = body
      return this
    }
  }
}

async function uploadedSession() {
  const { generateSyntheticGpkg } = await import('bng-library')
  const { buffer } = generateSyntheticGpkg({ numParcels: 30, seed: SEED })
  const { layers, geometries } = await parseGeoPackage(buffer)
  return {
    data: {
      geopackageLayersPostIntervention: layers,
      geopackageGeometriesPostIntervention: geometries,
      layersConfirmedPostIntervention: true
    },
    save: (callback) => callback()
  }
}

// The summary, and edit pages, name a parcel by its row: the BNG Service
// template's Habitat Ref is not a Parcel Ref.
const refOf = (index) => 'HP-' + String(index + 1).padStart(3, '0')

function summary(session) {
  const res = fakeResponse()
  handlers()(SUMMARY)({ session, query: {} }, res)
  return res.model.habitatParcels
}

test('every habitat of a generated BNG Service file is complete, and each Created one has units', async () => {
  const session = await uploadedSession()
  const features =
    session.data.geopackageGeometriesPostIntervention[POST_LAYER].features
  const parcels = summary(session)

  assert.equal(parcels.length, features.length)
  for (const parcel of parcels) {
    assert.equal(parcel.status, 'Complete', `${parcel.parcelId} is complete`)
  }
  const created = parcels.filter((p) => p.retentionCategory === 'Created')
  assert.ok(created.length > 0, 'the site has Created habitats')
  for (const parcel of created) {
    assert.ok(parcel.units > 0, `${parcel.parcelId} has creation units`)
  }
  // A Created habitat with one timing field left empty is among them.
  assert.ok(
    created.some(
      (p) => p.createdInAdvance === null || p.delayInStarting === null
    ),
    'a Created habitat has an empty timing field'
  )
})

test('an unrelated edit keeps a BNG Service habitat’s strategic significance and empty timing field', async () => {
  const session = await uploadedSession()
  const features =
    session.data.geopackageGeometriesPostIntervention[POST_LAYER].features
  const index = features.findIndex(
    (f) =>
      f.properties['Retention Category'] === 'Created' &&
      f.properties['Delay in starting habitat creation/years'] === null &&
      Number(f.properties['Habitat created in advance/years']) > 0
  )
  assert.ok(index >= 0, 'the site has a Created habitat created in advance')
  const feature = features[index]
  const before = { ...feature.properties }
  const ref = refOf(index)

  const page = fakeResponse()
  handlers()(EDIT_PAGE)({ params: { parcelRef: ref }, session }, page)
  const { habitat } = page.model

  assert.ok(['Low', 'High'].includes(habitat.strategic_significance))
  assert.ok(
    habitat.strategic_significance_options.some(
      (o) => o.value === habitat.strategic_significance
    ),
    'the select offers the stored value'
  )
  assert.equal(habitat.advance_or_delay, 'advance')

  // The form as the page fills it, with only the comment changed.
  const res = fakeResponse()
  handlers()(EDIT)(
    {
      params: { parcelRef: ref },
      body: {
        broad_habitat: habitat.broad_habitat,
        habitat_type: habitat.habitat_type,
        strategic_significance: habitat.strategic_significance,
        target_condition: habitat.target_condition,
        advance_or_delay: habitat.advance_or_delay,
        years_advance: habitat.years_advance,
        years_delay: habitat.years_delay,
        comments: 'Checked on site'
      },
      session
    },
    res
  )

  assert.equal(res.redirectedTo, '/on-site-post-intervention/habitats-summary')
  const after = feature.properties
  assert.equal(
    after['Proposed Strategic Significance'],
    before['Proposed Strategic Significance']
  )
  assert.equal(
    after['Habitat created in advance/years'],
    before['Habitat created in advance/years']
  )
  assert.equal(after['Delay in starting habitat creation/years'], null)
  assert.equal(after.Comment, 'Checked on site')
  assert.equal('Comments' in after, false)
  assert.ok(after.Units > 0, 'the edited Created habitat keeps its units')
  assert.equal(summary(session)[index].status, 'Complete')
})

test('the edit page shows a BNG Service habitat’s comment', async () => {
  const session = await uploadedSession()
  const features =
    session.data.geopackageGeometriesPostIntervention[POST_LAYER].features
  features[0].properties.Comment = 'Hedge to the north'

  const page = fakeResponse()
  handlers()(EDIT_PAGE)({ params: { parcelRef: refOf(0) }, session }, page)

  assert.equal(page.model.habitat.comments, 'Hedge to the north')
})
