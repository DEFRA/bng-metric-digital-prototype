const test = require('node:test')
const assert = require('node:assert/strict')
const {
  commentKey,
  commentOf,
  isCreated,
  isServiceFeature,
  timingComplete
} = require('../app/lib/habitat-fields')

test('a created habitat is Lost in the Natural England template and Created in the BNG Service one', () => {
  assert.equal(isCreated('Lost'), true)
  assert.equal(isCreated('Created'), true)
  assert.equal(isCreated('Retained'), false)
  assert.equal(isCreated('Enhanced'), false)
  assert.equal(isCreated(null), false)
})

test('a BNG Service feature is one with a Habitat Ref', () => {
  assert.equal(isServiceFeature({ 'Habitat Ref': 'H1' }), true)
  assert.equal(isServiceFeature({ 'Parcel Ref': 'P1' }), false)
  assert.equal(isServiceFeature(undefined), false)
})

test('timing is complete with both fields, or one empty while the other is above zero', () => {
  assert.equal(timingComplete('0', '0'), true)
  assert.equal(timingComplete('4', null), true)
  assert.equal(timingComplete(null, '30+'), true)
  assert.equal(timingComplete(null, null), false)
  assert.equal(timingComplete('0', null), false)
  assert.equal(timingComplete(null, ''), false)
  assert.equal(timingComplete('soon', null), false)
})

test('a comment is read from Comment, or the Comments an earlier save wrote', () => {
  assert.equal(commentOf({ Comment: 'a' }), 'a')
  assert.equal(commentOf({ Comments: 'b' }), 'b')
  assert.equal(commentOf({ Comment: 'a', Comments: 'b' }), 'a')
  assert.equal(commentOf({}), '')
})

test('a comment is saved to Comment, unless the feature only has Comments', () => {
  assert.equal(commentKey({ Comment: null }), 'Comment')
  assert.equal(commentKey({}), 'Comment')
  assert.equal(commentKey({ Comments: 'b' }), 'Comments')
  assert.equal(commentKey({ Comment: 'a', Comments: 'b' }), 'Comment')
})
