import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_CONFIG,
  applyConfigPatch,
  nextOccurrence,
  normalizeConfig,
  recentOccurrence,
} from '../lib/config.js'
import { buildCleanupPlan, executePlan } from '../lib/engine.js'

const DAY = 24 * 60 * 60 * 1000

function header(id, createdAt, extra = {}) {
  return { id, createdAt, version: 4, isSeeded: false, ...extra }
}

function snapshot(id, createdAt, extra = {}, options = {}) {
  return {
    header: header(id, createdAt, extra),
    path: options.path ?? `/tmp/dsh/sessions/--proj--/${id}/session.v4.jsonl.zstd`,
    mtimeMs: options.mtimeMs ?? createdAt + 1000,
    sizeBytes: options.sizeBytes ?? 100,
  }
}

const ROOT_A = 'mnemon-task-v1-11111111-1111-4111-8111-111111111111'
const RUN_A = 'mnemon-run-v1-22222222-2222-4222-8222-222222222222'
const NESTED_A = 'session-33333333-3333-4333-8333-333333333333'
const FORK_A = 'session-44444444-4444-4444-8444-444444444444'
const ROOT_B = 'mnemon-task-v1-55555555-5555-4555-8555-555555555555'
const CHILD_B = 'mnemon-run-v1-66666666-6666-4666-8666-666666666666'
const NORMAL = 'session-77777777-7777-4777-8777-777777777777'
const STALE = 'mnemon-review-owner-v1-88888888-8888-4888-8888-888888888888'

test('config defaults and strict patch validation', () => {
  assert.deepEqual(normalizeConfig({}, DEFAULT_CONFIG), DEFAULT_CONFIG)
  assert.throws(() => applyConfigPatch(DEFAULT_CONFIG, { time: '25:00' }), /HH:MM/)
  assert.throws(() => applyConfigPatch(DEFAULT_CONFIG, { retentionDays: 0 }), /retentionDays/)
  assert.throws(() => applyConfigPatch(DEFAULT_CONFIG, { timezone: 'Not/AZone' }), /timezone/)
  const next = applyConfigPatch(DEFAULT_CONFIG, { time: '03:30', retentionDays: 2, enabled: false })
  assert.equal(next.time, '03:30')
  assert.equal(next.retentionDays, 2)
  assert.equal(next.enabled, false)
})

test('nextOccurrence/recentOccurrence respect an explicit time zone', () => {
  // 2026-01-01T00:00:00Z = 2026-01-01 08:00 Asia/Shanghai: 04:00 today has
  // already passed, so the next occurrence is tomorrow; the most recent is today's.
  const after = Date.UTC(2026, 0, 1, 0, 0, 0)
  assert.equal(nextOccurrence(after, '04:00', 'Asia/Shanghai'), Date.UTC(2026, 0, 1, 20, 0, 0))
  assert.equal(recentOccurrence(after, '04:00', 'Asia/Shanghai'), Date.UTC(2025, 11, 31, 20, 0, 0))
  // After 04:00 local, next is the following day.
  const later = Date.UTC(2026, 0, 1, 21, 0, 0) // 2026-01-02 05:00 local
  assert.equal(nextOccurrence(later, '04:00', 'Asia/Shanghai'), Date.UTC(2026, 0, 2, 20, 0, 0))
  assert.equal(recentOccurrence(later, '04:00', 'Asia/Shanghai'), Date.UTC(2026, 0, 1, 20, 0, 0))
})

test('plan selects only old Mnemon roots and their subagents', () => {
  const now = Date.now()
  const old = now - 2 * DAY
  const fresh = now - 60 * 60 * 1000
  const snapshots = [
    snapshot(ROOT_A, old, {}, { sizeBytes: 10 }),
    snapshot(RUN_A, old + 1000, { origin: 'subagent', parentSession: ROOT_A }, { sizeBytes: 20 }),
    snapshot(NESTED_A, old + 2000, { origin: 'subagent', parentSession: RUN_A }, { sizeBytes: 30 }),
    snapshot(FORK_A, old + 3000, { parentSession: ROOT_A }, { sizeBytes: 40 }),
    snapshot(ROOT_B, old, {}, { sizeBytes: 50 }),
    snapshot(CHILD_B, fresh, { origin: 'subagent', parentSession: ROOT_B }, { sizeBytes: 60 }),
    snapshot(NORMAL, old, {}, { sizeBytes: 70 }),
  ]
  const plan = buildCleanupPlan({
    snapshots,
    now,
    retentionMs: DAY,
    minAgeMs: 10 * 60 * 1000,
    archivedSessionIds: [STALE, ROOT_A, NORMAL, 'not-a-session'],
    pinnedSessionIds: [],
    liveSessionIds: [],
    activeWriterIds: [],
  })
  assert.equal(plan.trees.length, 1)
  assert.equal(plan.trees[0].rootId, ROOT_A)
  assert.deepEqual(plan.trees[0].sessionIds, [ROOT_A, RUN_A, NESTED_A])
  assert.equal(plan.trees[0].bytes, 60)
  assert.deepEqual(plan.skipped.map((item) => [item.rootId, item.reason]), [[ROOT_B, 'not-old-enough']])
  assert.deepEqual(plan.staleArchiveIds, [STALE])
  assert.equal(plan.summary.sessions, 3)
  assert.equal(plan.summary.roots, 1)
})

test('plan skips pinned, live, active-writer and recently touched trees', () => {
  const now = Date.now()
  const old = now - 2 * DAY
  const recent = now - 60 * 1000
  const snapshots = [
    snapshot(ROOT_A, old),
    snapshot(ROOT_B, old, {}, { mtimeMs: recent }),
  ]
  const plan = buildCleanupPlan({
    snapshots,
    now,
    retentionMs: DAY,
    minAgeMs: 10 * 60 * 1000,
    pinnedSessionIds: [ROOT_A],
    liveSessionIds: [],
    activeWriterIds: [],
  })
  assert.equal(plan.trees.length, 0)
  assert.deepEqual(plan.skipped.map((item) => [item.rootId, item.reason]), [
    [ROOT_A, 'pinned'],
    [ROOT_B, 'recent-activity'],
  ])
})

test('executePlan deletes descendants first and keeps ancestors when a child fails', async () => {
  const now = Date.now()
  const old = now - 2 * DAY
  const plan = buildCleanupPlan({
    snapshots: [
      snapshot(ROOT_A, old),
      snapshot(RUN_A, old, { origin: 'subagent', parentSession: ROOT_A }),
      snapshot(NESTED_A, old, { origin: 'subagent', parentSession: RUN_A }),
    ],
    now,
    retentionMs: DAY,
    minAgeMs: 0,
  })
  const calls = []
  const host = {
    checkBlocked: () => undefined,
    deleteSession: async (id) => {
      calls.push(id)
      if (id === RUN_A) throw new Error('boom')
    },
    removeStaleArchive: async () => {},
  }
  const result = await executePlan(plan, host)
  assert.deepEqual(calls, [NESTED_A, RUN_A])
  assert.deepEqual(result.deleted, [NESTED_A])
  assert.deepEqual(result.failed, [{ id: RUN_A, error: 'boom', kind: 'session' }])
  assert.deepEqual(result.skipped, [{ id: ROOT_A, reason: 'child-not-deleted' }])
})

test('executePlan dry-run performs no host mutations', async () => {
  const now = Date.now()
  const old = now - 2 * DAY
  const plan = buildCleanupPlan({
    snapshots: [snapshot(ROOT_A, old)],
    now,
    retentionMs: DAY,
    minAgeMs: 0,
    archivedSessionIds: [STALE],
  })
  const calls = []
  const result = await executePlan(plan, {
    checkBlocked: () => { calls.push('check'); return undefined },
    deleteSession: async () => { calls.push('delete') },
    removeStaleArchive: async () => { calls.push('stale') },
  }, { dryRun: true })
  assert.deepEqual(calls, [])
  assert.deepEqual(result.wouldDelete, [ROOT_A])
  assert.deepEqual(result.wouldRemoveStaleArchive, [STALE])
})
