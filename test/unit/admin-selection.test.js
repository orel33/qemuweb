// Select-all of the Sessions tab of /admin (public/admin-selection.js, pure rules).
const test = require('node:test');
const assert = require('node:assert/strict');
const rules = () => import('../../public/admin-selection.js');

test('the header selects every selectable session, and clears them on the second click', async () => {
  const {applySelectAll, allSelected} = await rules();
  const selected = new Set(['zoe']), selectable = ['alice', 'bob', 'carol'];
  applySelectAll(selected, selectable, true);
  assert.deepEqual([...selected].sort(), ['alice', 'bob', 'carol', 'zoe']);
  assert.equal(allSelected(selected, selectable), true);
  applySelectAll(selected, selectable, false);
  assert.deepEqual([...selected], ['zoe']);
  assert.equal(allSelected(selected, selectable), false);
});

test('the header reflects the rows: partial selection or no selectable row is unchecked', async () => {
  const {allSelected} = await rules();
  assert.equal(allSelected(new Set(['alice']), ['alice', 'bob']), false);
  assert.equal(allSelected(new Set(['alice', 'bob']), ['alice', 'bob']), true);
  assert.equal(allSelected(new Set(), []), false);
});
