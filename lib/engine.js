/**
 * Pure planning + execution logic for dsh-mnemon-cleanup.
 *
 * Ownership is intentionally narrow: a session belongs to this cleanup only
 * when its id matches a dsh-mnemon id (`mnemon-task-v1-*`, `mnemon-run-v1-*`,
 * `mnemon-review-owner-v1-*`, `mnemon-review-v1-*`) or when it is a subagent
 * (`origin: "subagent"`) descending from one of those roots. Ordinary forks,
 * side conversations and rewind children are never swept up.
 */

export const MNEMON_SESSION_ID_RE = /^mnemon-(?:task|run|review-owner|review)-v\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export function isMnemonSessionId(id) {
  return typeof id === 'string' && MNEMON_SESSION_ID_RE.test(id)
}

function isSubagent(header) {
  return header?.origin === 'subagent' && typeof header.parentSession === 'string' && header.parentSession !== ''
}

/**
 * Build a deterministic plan from persistence snapshots.
 *
 * @param {object} options
 * @param {Array<{header: object, path?: string, mtimeMs?: number, sizeBytes?: number}>} options.snapshots
 * @param {number} options.now
 * @param {number} options.retentionMs
 * @param {number} [options.minAgeMs]
 * @param {string[]} [options.pinnedSessionIds]
 * @param {string[]} [options.liveSessionIds]
 * @param {string[]} [options.activeWriterIds]
 * @param {string[]} [options.archivedSessionIds]
 */
export function buildCleanupPlan(options) {
  const now = Number.isFinite(options?.now) ? options.now : Date.now()
  const retentionMs = Number.isFinite(options?.retentionMs) ? options.retentionMs : 24 * 60 * 60 * 1000
  const minAgeMs = Number.isFinite(options?.minAgeMs) ? Math.max(0, options.minAgeMs) : 0
  const cutoff = now - retentionMs
  const mtimeCutoff = now - minAgeMs
  const pinned = new Set(Array.isArray(options?.pinnedSessionIds) ? options.pinnedSessionIds : [])
  const live = new Set(Array.isArray(options?.liveSessionIds) ? options.liveSessionIds : [])
  const writers = new Set(Array.isArray(options?.activeWriterIds) ? options.activeWriterIds : [])
  const archived = Array.isArray(options?.archivedSessionIds) ? options.archivedSessionIds : []

  const byId = new Map()
  for (const snap of Array.isArray(options?.snapshots) ? options.snapshots : []) {
    const id = snap?.header?.id
    if (typeof id === 'string' && id !== '') byId.set(id, snap)
  }

  const ownedMemo = new Map()
  const isOwned = (id, stack = new Set()) => {
    if (typeof id !== 'string' || id === '') return false
    if (isMnemonSessionId(id)) return true
    if (ownedMemo.has(id)) return ownedMemo.get(id)
    const snap = byId.get(id)
    if (snap === undefined || !isSubagent(snap.header)) {
      ownedMemo.set(id, false)
      return false
    }
    if (stack.has(id)) return false
    stack.add(id)
    const result = isOwned(snap.header.parentSession, stack)
    stack.delete(id)
    ownedMemo.set(id, result)
    return result
  }

  const children = new Map()
  for (const snap of byId.values()) {
    if (!isSubagent(snap.header)) continue
    const parent = snap.header.parentSession
    const list = children.get(parent) ?? []
    list.push(snap.header.id)
    children.set(parent, list)
  }

  const roots = []
  for (const [id, snap] of byId) {
    if (!isOwned(id)) continue
    if (isSubagent(snap.header) && isOwned(snap.header.parentSession)) continue
    roots.push(id)
  }
  roots.sort()

  const trees = []
  const skipped = []
  for (const rootId of roots) {
    const members = []
    const seen = new Set()
    const walk = (id) => {
      if (seen.has(id)) return
      seen.add(id)
      members.push(id)
      for (const child of [...(children.get(id) ?? [])].sort()) {
        if (isOwned(child)) walk(child)
      }
    }
    walk(rootId)

    const headers = members.map((id) => byId.get(id).header)
    const blocked = treeBlockReason(members, headers, { pinned, live, writers })
    if (blocked !== undefined) {
      skipped.push({ rootId, reason: blocked.reason, detail: blocked.detail, sessionIds: members })
      continue
    }
    if (!headers.every((header) => Number.isFinite(header?.createdAt))) {
      skipped.push({ rootId, reason: 'unknown-created-at', detail: 'missing createdAt', sessionIds: members })
      continue
    }
    const newest = Math.max(...headers.map((header) => header.createdAt))
    if (newest > cutoff) {
      skipped.push({
        rootId,
        reason: 'not-old-enough',
        detail: `newest ${new Date(newest).toISOString()} > cutoff ${new Date(cutoff).toISOString()}`,
        sessionIds: members,
      })
      continue
    }
    const artifacts = members.map((id) => byId.get(id))
    if (!artifacts.every((snap) => typeof snap?.path === 'string' && snap.path !== '')) {
      skipped.push({ rootId, reason: 'no-artifact', detail: 'session is still pending or has no location', sessionIds: members })
      continue
    }
    if (minAgeMs > 0) {
      const touched = artifacts.filter((snap) => Number.isFinite(snap.mtimeMs) && snap.mtimeMs > mtimeCutoff)
      if (touched.length > 0) {
        skipped.push({
          rootId,
          reason: 'recent-activity',
          detail: `recently touched: ${touched.map((snap) => snap.header.id).join(', ')}`,
          sessionIds: members,
        })
        continue
      }
      if (!artifacts.every((snap) => Number.isFinite(snap.mtimeMs))) {
        skipped.push({ rootId, reason: 'no-artifact', detail: 'artifact mtime is unavailable', sessionIds: members })
        continue
      }
    }

    const nodes = members.map((id) => {
      const parent = byId.get(id).header.parentSession
      return { id, parent: seen.has(parent) ? parent : null }
    })
    const bytes = artifacts.reduce((sum, snap) => sum + (Number.isFinite(snap.sizeBytes) ? snap.sizeBytes : 0), 0)
    trees.push({
      rootId,
      count: members.length,
      bytes,
      createdAt: Math.min(...headers.map((header) => header.createdAt)),
      newestCreatedAt: newest,
      sessionIds: members,
      nodes,
    })
  }

  const liveOrKnown = byId
  const staleArchiveIds = [...new Set(archived)]
    .filter((id) => isMnemonSessionId(id) && !liveOrKnown.has(id) && !live.has(id))
    .sort()

  return {
    now,
    cutoff,
    retainedUntil: cutoff,
    trees,
    skipped,
    staleArchiveIds,
    summary: {
      roots: trees.length,
      sessions: trees.reduce((sum, tree) => sum + tree.count, 0),
      skippedRoots: skipped.length,
      staleArchiveIds: staleArchiveIds.length,
      bytes: trees.reduce((sum, tree) => sum + tree.bytes, 0),
    },
  }
}

function treeBlockReason(members, headers, sets) {
  for (const id of members) if (sets.pinned.has(id)) return { reason: 'pinned', detail: id }
  for (const id of members) if (sets.live.has(id)) return { reason: 'live', detail: id }
  for (const id of members) if (sets.writers.has(id)) return { reason: 'active-writer', detail: id }
  return undefined
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Execute a plan through a host adapter:
 *   host.checkBlocked(id) -> string | undefined
 *   host.deleteSession(id, node) -> Promise<void>
 *   host.removeStaleArchive(id) -> Promise<void>
 *
 * Descendants are deleted before their parent; if any child cannot be
 * deleted, its ancestors are left in place (never orphaned).
 */
export async function executePlan(plan, host, options = {}) {
  const dryRun = options.dryRun === true
  if (dryRun) {
    return {
      dryRun: true,
      deleted: [],
      failed: [],
      skipped: [],
      staleArchiveRemoved: [],
      wouldDelete: plan.trees.flatMap((tree) => tree.sessionIds),
      wouldRemoveStaleArchive: [...plan.staleArchiveIds],
    }
  }
  const deleted = []
  const failed = []
  const skipped = []
  const staleArchiveRemoved = []
  for (const tree of plan.trees) {
    const notDeleted = new Set()
    const nodes = [...tree.nodes].reverse()
    for (const node of nodes) {
      const children = tree.nodes.filter((candidate) => candidate.parent === node.id).map((candidate) => candidate.id)
      if (children.some((id) => notDeleted.has(id))) {
        notDeleted.add(node.id)
        skipped.push({ id: node.id, reason: 'child-not-deleted' })
        continue
      }
      const blocked = host.checkBlocked(node.id)
      if (blocked !== undefined) {
        notDeleted.add(node.id)
        skipped.push({ id: node.id, reason: blocked })
        continue
      }
      try {
        await host.deleteSession(node.id, node)
        deleted.push(node.id)
      } catch (error) {
        notDeleted.add(node.id)
        failed.push({ id: node.id, error: errorText(error), kind: 'session' })
      }
    }
  }
  for (const id of plan.staleArchiveIds) {
    try {
      await host.removeStaleArchive(id)
      staleArchiveRemoved.push(id)
    } catch (error) {
      failed.push({ id, error: errorText(error), kind: 'stale-archive' })
    }
  }
  return {
    dryRun: false,
    deleted,
    failed,
    skipped,
    staleArchiveRemoved,
    summary: {
      deleted: deleted.length,
      failed: failed.length,
      skipped: skipped.length,
      staleArchiveRemoved: staleArchiveRemoved.length,
    },
  }
}
