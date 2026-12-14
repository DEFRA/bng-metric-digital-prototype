// How the two templates record the same things on a habitat feature. The
// Natural England template marks a created habitat "Lost" (its baseline lost,
// a new habitat in its place) and keeps "Parcel Ref"; the BNG Service template
// marks it "Created", keeps "Habitat Ref", and leaves the timing field that
// does not apply empty when the other is above zero.

const CREATED_CATEGORIES = new Set(['Lost', 'Created'])

// A BNG Service template feature names itself by Habitat Ref, which the
// Natural England template does not have.
function isServiceFeature(properties) {
  return Boolean(properties) && 'Habitat Ref' in properties
}

// Whether a post-intervention habitat is a newly created one, in either
// template, and so priced as a creation.
function isCreated(retentionCategory) {
  return CREATED_CATEGORIES.has(retentionCategory)
}

function timingYears(value) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return null
  }
  if (String(value).trim() === '30+') {
    return 30
  }
  const years = Number(value)
  return Number.isNaN(years) ? null : years
}

// Whether the advance and delay fields together say when the habitat is
// created: both given, or one empty while the other is above zero, as the
// BNG Service template records it.
function timingComplete(createdInAdvance, delayInStarting) {
  const advance = timingYears(createdInAdvance)
  const delay = timingYears(delayInStarting)
  if (advance !== null && delay !== null) {
    return true
  }
  return (advance === null && delay > 0) || (delay === null && advance > 0)
}

// The feature's comment, from the template's Comment column, or the
// Comments property an earlier save of this prototype wrote.
function commentOf(properties) {
  return (properties && (properties.Comment ?? properties.Comments)) || ''
}

// Where to save a comment: the template's Comment column, unless the feature
// only has the Comments property an earlier save wrote.
function commentKey(properties) {
  return properties && 'Comments' in properties && !('Comment' in properties)
    ? 'Comments'
    : 'Comment'
}

module.exports = {
  commentKey,
  commentOf,
  isCreated,
  isServiceFeature,
  timingComplete,
  timingYears
}
