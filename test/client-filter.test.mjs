import assert from 'node:assert/strict'
import test from 'node:test'

const EXISTING = 'mnemon-run-v1-11111111-1111-4111-8111-111111111111'
const MISSING = 'mnemon-run-v1-22222222-2222-4222-8222-222222222222'
const MISSING_REVIEW = 'mnemon-review-v1-33333333-3333-4333-8333-333333333333'
const NORMAL_SUBAGENT = '51a80c1f-a084-4b6c-b27f-888c3d0491f2'

test('client hides only missing Mnemon children from subagent catalogs', async () => {
  let registration
  globalThis.window = { __ModuleLoader__: { load(value) { registration = value } } }
  const React = {
    createElement: () => null,
    useState: (value) => [value, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useMemo: (fn) => fn(),
  }
  await import(`../client.js?filter=${Date.now()}`)
  assert.ok(registration)
  const plugin = registration.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  const store = { getSnapshot: () => snapshot }
  const disposers = []
  const ctx = {
    inject: (deps, callback) => {
      callback({ sessions: { list: store }, effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) } })
    },
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    slots: { inject: () => () => {} },
  }
  const snapshot = {
    ids: [EXISTING, NORMAL_SUBAGENT],
    byId: {
      [EXISTING]: { id: EXISTING, updatedAt: 1798000000000 },
      [NORMAL_SUBAGENT]: { id: NORMAL_SUBAGENT, updatedAt: 1798000000000 },
      [MISSING_REVIEW]: { id: MISSING_REVIEW, updatedAt: 0, origin: 'subagent' },
    },
    projectionsBySession: {
      parent: {
        state: 'ready',
        values: {
          subagentCatalog: [
            { id: EXISTING },
            { id: MISSING },
            { id: MISSING_REVIEW },
            { id: NORMAL_SUBAGENT },
            { id: 'external-task' },
          ],
        },
      },
    },
  }
  plugin.apply(ctx)
  const filtered = store.getSnapshot()
  assert.deepEqual(filtered.projectionsBySession.parent.values.subagentCatalog.map((entry) => entry.id), [
    EXISTING,
    NORMAL_SUBAGENT,
    'external-task',
  ])
  assert.equal(store.getSnapshot(), filtered, 'unchanged source snapshot is memoized')
  for (const dispose of disposers) dispose()
  assert.equal(store.getSnapshot(), snapshot, 'disposer restores the original store')
})
