/**
 * dsh-mnemon-cleanup — Host half.
 *
 * A small, self-contained janitor for dsh-mnemon's internal sessions.
 * dsh-mnemon creates `mnemon-task-v1-*`, `mnemon-run-v1-*`,
 * `mnemon-review-owner-v1-*` and `mnemon-review-v1-*` sessions (plus nested
 * subagents) for background work; it archives them when done but never
 * deletes their files. This plugin runs once a day at a configured local
 * wall-clock time and removes those trees after their retention period.
 *
 * Safety gates before anything is deleted:
 *   - only dsh-mnemon ids and their subagent descendants are considered;
 *   - every member of a tree must be older than `retentionDays`;
 *   - pinned, live (agent/session), actively written or recently touched
 *     sessions are skipped;
 *   - descendants are deleted before ancestors, and ancestors are kept when a
 *     child could not be removed;
 *   - before unlinking, the artifact path is checked to live in a real
 *     session directory under `<DSH_HOME>/sessions`.
 *
 * Routes (same-origin):
 *   GET  /api/dsh-mnemon-cleanup/state
 *   POST /api/dsh-mnemon-cleanup/config
 *   POST /api/dsh-mnemon-cleanup/run       { dryRun?: boolean }
 */
import { readFileSync } from 'node:fs'
import {
  lstat,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  DEFAULT_CONFIG,
  applyConfigPatch,
  formatInZone,
  nextOccurrence,
  normalizeConfig,
  readConfig,
  readState,
  recentOccurrence,
  resolveDshHome,
  writeConfig,
  writeState,
} from './lib/config.js'
import { buildCleanupPlan, executePlan } from './lib/engine.js'

export const name = 'dsh-mnemon-cleanup'
export const ROUTE_PREFIX = '/api/dsh-mnemon-cleanup'
const STATE_PATH = `${ROUTE_PREFIX}/state`
const CONFIG_PATH = `${ROUTE_PREFIX}/config`
const RUN_PATH = `${ROUTE_PREFIX}/run`
const MAX_BODY_BYTES = 64 * 1024
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_TIMER_MS = 2_147_483_647

let PLUGIN_VERSION = '0.0.0'
try {
  PLUGIN_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? PLUGIN_VERSION
} catch { /* keep fallback */ }

function service(ctx, serviceName) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(serviceName) : undefined
  } catch {
    return undefined
  }
}

function log(ctx, level, ...args) {
  try {
    const logger = ctx?.logger ?? service(ctx, 'logger')
    const fn = logger?.[level]
    if (typeof fn === 'function') fn.apply(logger, args)
  } catch { /* logging must never break cleanup */ }
  if (level === 'warn' || level === 'error') {
    try { console.warn('[mnemon-cleanup]', ...args) } catch { /* ignore */ }
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function encodeFsSessionSegment(raw) {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (const ch of raw) {
    if (ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)) out += ch
    else out += `~${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

function liveSession(ctx, id) {
  try {
    const sessions = service(ctx, 'sessions')
    if (typeof sessions?.get === 'function' && sessions.get(id) !== undefined) return true
  } catch { /* ignore */ }
  try {
    const agents = service(ctx, 'agents')
    if (typeof agents?.get === 'function' && agents.get(id) !== undefined) return true
  } catch { /* ignore */ }
  return false
}

function activeWriterIds(persistence) {
  const ids = new Set()
  try {
    const writers = persistence?.tracker?.writers
    if (writers && typeof writers[Symbol.iterator] === 'function') {
      for (const entry of writers) {
        const id = Array.isArray(entry) ? entry[0] : entry?.id
        if (typeof id === 'string') ids.add(id)
      }
    }
  } catch { /* ignore */ }
  try {
    const handles = persistence?.tracker?.openHandles
    if (handles && typeof handles[Symbol.iterator] === 'function') {
      for (const handle of handles) {
        if (handle?.access === 'write' && typeof handle.id === 'string') ids.add(handle.id)
      }
    }
  } catch { /* ignore */ }
  return ids
}

function workspaceMemberIds(entity) {
  if (entity === null || entity === undefined) return []
  const record = entity.record
  if (record && Array.isArray(record.sessionIds)) return record.sessionIds
  const ids = entity.sessionIds
  if (Array.isArray(ids)) return ids
  if (typeof ids === 'function') {
    try {
      const value = ids()
      if (Array.isArray(value)) return value
    } catch { /* ignore */ }
  }
  return []
}

async function detachFromWorkspaces(ctx, id) {
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry || typeof registry.list !== 'function') return
  for (const entity of registry.list()) {
    if (!workspaceMemberIds(entity).includes(id)) continue
    if (typeof entity.detachSession === 'function') await entity.detachSession(id)
  }
}

function insideRoot(root, target) {
  return target === root || target.startsWith(root + sep)
}

async function sessionDirectoryFor(home, id, artifactPath) {
  if (typeof artifactPath !== 'string' || artifactPath === '') {
    throw new Error('会话没有可定位的持久化文件')
  }
  const configuredRoot = resolve(join(home, 'sessions'))
  let root = configuredRoot
  try { root = await realpath(configuredRoot) } catch { /* keep configured root */ }
  const dir = resolve(dirname(artifactPath))
  if (!insideRoot(root, dir) && !insideRoot(configuredRoot, dir)) {
    throw new Error('会话目录不在 sessions 根目录内')
  }
  const encoded = encodeFsSessionSegment(id)
  const base = basename(dir)
  if (base !== encoded && base !== id) {
    throw new Error('会话目录名与会话 id 不匹配')
  }
  const info = await lstat(dir)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('会话目录不是安全的普通目录')
  }
  // A parent segment could still be a symlink; resolve the real directory and
  // make sure it remains under the resolved sessions root before deleting it.
  const realDir = await realpath(dir).catch(() => dir)
  if (!insideRoot(root, realDir)) {
    throw new Error('会话目录的真实路径不在 sessions 根目录内')
  }
  return dir
}

async function removeRegularFile(file, expectedParent) {
  try {
    const parent = resolve(dirname(file))
    if (expectedParent !== undefined && !insideRoot(resolve(expectedParent), parent)) return
    const info = await lstat(file)
    if (info.isSymbolicLink() || !info.isFile()) return
    await unlink(file)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

async function removeLegacyProjectionCacheEntry(home, id) {
  const storages = resolve(join(home, 'storages'))
  const path = join(storages, 'session_projcache.json')
  let initial
  try {
    initial = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return
    return
  }
  const initialRecords = initial?.tables?.sessions
  if (initial?.unit?.name !== 'session_projcache'
    || !initialRecords || typeof initialRecords !== 'object' || Array.isArray(initialRecords)
    || !Object.hasOwn(initialRecords, id)) return

  const lockPath = join(storages, 'session_projcache.mnemon-cleanup.lock')
  const deadline = Date.now() + 3000
  let lock
  while (lock === undefined) {
    try {
      lock = await open(lockPath, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST' || Date.now() >= deadline) return
      await delay(25)
    }
  }
  try {
    let document
    try {
      document = JSON.parse(await readFile(path, 'utf8'))
    } catch {
      return
    }
    const records = document?.tables?.sessions
    if (document?.unit?.name !== 'session_projcache'
      || !records || typeof records !== 'object' || Array.isArray(records)
      || !Object.hasOwn(records, id)) return
    delete records[id]
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${JSON.stringify(document)}\n`, 'utf8')
    await rename(tmp, path)
  } finally {
    try { await lock.close() } catch { /* ignore */ }
    try { await rm(lockPath, { force: true }) } catch { /* ignore */ }
  }
}

async function deleteProjectionCache(ctx, home, id) {
  const cache = service(ctx, 'sessionProjectionCache')
  let table
  try {
    table = typeof cache?.requireTable === 'function' ? cache.requireTable() : cache?.table
  } catch { /* ignore */ }
  if (table && typeof table.delete === 'function') {
    try {
      await table.delete(id)
    } catch (error) {
      log(ctx, 'warn', `投影缓存删除失败 ${id}: ${errorText(error)}`)
    }
  }
  try {
    const perRecordDir = join(home, 'storages', 'session_projcache', 'sessions')
    await removeRegularFile(join(perRecordDir, `${id}.json`), perRecordDir)
  } catch (error) {
    log(ctx, 'warn', `投影缓存文件清理失败 ${id}: ${errorText(error)}`)
  }
  try {
    await removeLegacyProjectionCacheEntry(home, id)
  } catch (error) {
    log(ctx, 'warn', `旧版投影缓存清理失败 ${id}: ${errorText(error)}`)
  }
}

async function collectSnapshots(ctx) {
  const persistence = service(ctx, 'sessionPersistence')
  if (!persistence || typeof persistence.list !== 'function') {
    throw new Error('sessionPersistence 服务不可用')
  }
  const listed = await persistence.list()
  const snapshots = []
  for (const snapshot of listed) {
    const header = snapshot?.header
    const id = header?.id
    if (typeof id !== 'string' || id === '') continue
    const artifactPath = snapshot?.location?.path
    let mtimeMs
    if (typeof artifactPath === 'string' && artifactPath !== '') {
      try {
        const info = await stat(artifactPath)
        if (info.isFile()) mtimeMs = info.mtimeMs
      } catch { /* missing artifact -> plan treats it as no-artifact */ }
    }
    snapshots.push({
      header,
      path: typeof artifactPath === 'string' && artifactPath !== '' ? artifactPath : undefined,
      mtimeMs,
      sizeBytes: snapshot?.sizeBytes,
    })
  }
  return snapshots
}

async function buildPlan(ctx, home, config) {
  const snapshots = await collectSnapshots(ctx)
  const registry = service(ctx, 'workspaceRegistry')
  const persistence = service(ctx, 'sessionPersistence')
  const liveIds = []
  for (const snap of snapshots) {
    if (liveSession(ctx, snap.header.id)) liveIds.push(snap.header.id)
  }
  const plan = buildCleanupPlan({
    snapshots,
    now: Date.now(),
    retentionMs: config.retentionDays * DAY_MS,
    minAgeMs: config.minAgeMinutes * 60_000,
    pinnedSessionIds: registry?.pinnedSessionIds ?? [],
    liveSessionIds: liveIds,
    activeWriterIds: [...activeWriterIds(persistence)],
    archivedSessionIds: registry?.archivedSessionIds ?? [],
  })
  if (config.cleanStaleArchiveEntries === false) {
    plan.staleArchiveIds = []
    plan.summary.staleArchiveIds = 0
  }
  return plan
}

function planView(plan) {
  return {
    now: new Date(plan.now).toISOString(),
    cutoff: new Date(plan.cutoff).toISOString(),
    summary: plan.summary,
    trees: plan.trees.map((tree) => ({
      rootId: tree.rootId,
      count: tree.count,
      bytes: tree.bytes,
      createdAt: new Date(tree.createdAt).toISOString(),
      newestCreatedAt: new Date(tree.newestCreatedAt).toISOString(),
      sessionIds: tree.sessionIds,
    })),
    skipped: plan.skipped,
    staleArchiveIds: plan.staleArchiveIds,
  }
}

async function deleteSession(ctx, home, id) {
  if (liveSession(ctx, id)) throw new Error('会话正在运行')
  const registry = service(ctx, 'workspaceRegistry')
  if (Array.isArray(registry?.pinnedSessionIds) && registry.pinnedSessionIds.includes(id)) {
    throw new Error('会话已置顶')
  }
  const persistence = service(ctx, 'sessionPersistence')
  if (!persistence || typeof persistence.stat !== 'function') throw new Error('sessionPersistence 服务不可用')
  if (activeWriterIds(persistence).has(id)) throw new Error('会话仍有写入句柄')
  const snapshot = await persistence.stat(id)
  const artifactPath = snapshot?.location?.path
  const dir = await sessionDirectoryFor(home, id, artifactPath)

  await detachFromWorkspaces(ctx, id)
  if (Array.isArray(registry?.archivedSessionIds)
    && registry.archivedSessionIds.includes(id)
    && typeof registry.unarchiveSession === 'function') {
    try {
      await registry.unarchiveSession(id)
    } catch (error) {
      log(ctx, 'warn', `移除归档记录失败 ${id}: ${errorText(error)}`)
    }
  }
  await rm(dir, { recursive: true, force: true })
  await deleteProjectionCache(ctx, home, id)
  try {
    if (typeof ctx?.emit === 'function') ctx.emit('api-session/removed', id)
  } catch { /* client sync is best effort */ }
}

async function removeStaleArchive(ctx, home, id) {
  const registry = service(ctx, 'workspaceRegistry')
  await detachFromWorkspaces(ctx, id)
  if (Array.isArray(registry?.archivedSessionIds)
    && registry.archivedSessionIds.includes(id)
    && typeof registry.unarchiveSession === 'function') {
    await registry.unarchiveSession(id)
  }
  await deleteProjectionCache(ctx, home, id)
}

function compactResult(result) {
  if (!result || typeof result !== 'object') return null
  return {
    dryRun: result.dryRun === true,
    summary: result.summary ?? null,
    deleted: Array.isArray(result.deleted) ? result.deleted.slice(0, 100) : [],
    staleArchiveRemoved: Array.isArray(result.staleArchiveRemoved)
      ? result.staleArchiveRemoved.slice(0, 100)
      : [],
    failed: Array.isArray(result.failed) ? result.failed.slice(0, 20) : [],
    skipped: Array.isArray(result.skipped) ? result.skipped.slice(0, 50) : [],
  }
}

function createRunner(ctx, home, getConfig) {
  let inFlight = null
  const run = async ({ dryRun = false, reason = 'manual' } = {}) => {
    if (inFlight !== null) {
      return { ok: false, code: 'already-running', error: '清理正在执行' }
    }
    const promise = (async () => {
      const config = await getConfig()
      const plan = await buildPlan(ctx, home, config)
      if (dryRun) {
        return { ok: true, dryRun: true, reason, plan: planView(plan) }
      }
      const host = {
        checkBlocked(id) {
          if (liveSession(ctx, id)) return 'live'
          const registry = service(ctx, 'workspaceRegistry')
          if (Array.isArray(registry?.pinnedSessionIds) && registry.pinnedSessionIds.includes(id)) return 'pinned'
          const persistence = service(ctx, 'sessionPersistence')
          if (activeWriterIds(persistence).has(id)) return 'active-writer'
          return undefined
        },
        deleteSession: (id) => deleteSession(ctx, home, id),
        removeStaleArchive: (id) => removeStaleArchive(ctx, home, id),
      }
      const result = await executePlan(plan, host)
      return { ok: true, dryRun: false, reason, plan: planView(plan), result }
    })()
    inFlight = promise
    try {
      return await promise
    } catch (error) {
      return { ok: false, code: 'run-failed', error: errorText(error) }
    } finally {
      if (inFlight === promise) inFlight = null
    }
  }
  return { run, isRunning: () => inFlight !== null }
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function routeHandler(fn) {
  return async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      let body
      if (req.method === 'POST') {
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON: ${errorText(error)}` })
          return
        }
      }
      const reply = await fn({ req, url, body })
      sendJson(res, reply.status ?? 200, reply.body)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: errorText(error) })
    }
  }
}

export function apply(ctx, profileConfig) {
  if (!ctx || typeof ctx.inject !== 'function') return
  const home = resolveDshHome(ctx)
  const runner = createRunner(ctx, home, () => getConfig())
  const baseConfig = normalizeConfig(profileConfig, DEFAULT_CONFIG)

  let config = normalizeConfig(profileConfig, DEFAULT_CONFIG)
  let state = {}
  let readyPromise = null
  let timer
  let nextRunAt
  let stopped = false
  let stateWrite = Promise.resolve()

  const getConfig = async () => readConfig(home, baseConfig)

  const ensureReady = () => {
    if (readyPromise === null) {
      readyPromise = (async () => {
        state = await readState(home)
        config = await getConfig()
      })()
    }
    return readyPromise
  }

  const updateState = async (patch) => {
    state = { ...state, ...patch }
    const next = { ...state }
    stateWrite = stateWrite.then(() => writeState(home, next)).catch((error) => {
      log(ctx, 'warn', `写入状态失败: ${errorText(error)}`)
    })
    await stateWrite
    return state
  }

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const armNext = () => {
    clearTimer()
    if (stopped || !config.enabled) {
      nextRunAt = undefined
      return
    }
    const now = Date.now()
    const next = nextOccurrence(now, config.time, config.timezone)
    nextRunAt = next
    const delayMs = Math.min(Math.max(0, next - now), MAX_TIMER_MS)
    timer = setTimeout(() => { void onTimer(next) }, delayMs)
    timer.unref?.()
  }

  const onTimer = async (scheduledSlot) => {
    if (stopped) return
    clearTimer()
    const slot = Number.isFinite(scheduledSlot) ? scheduledSlot : Date.now()
    const result = await runner.run({ dryRun: false, reason: 'scheduled' })
    if (result?.ok === false && result.code === 'already-running') {
      timer = setTimeout(() => { void onTimer(slot) }, 60_000)
      timer.unref?.()
      return
    }
    const now = Date.now()
    const patch = {
      lastCompletedSlot: Math.max(Number(state.lastCompletedSlot) || 0, slot),
      lastScheduledSlot: slot,
      lastRunAt: new Date(now).toISOString(),
      lastRunReason: 'scheduled',
      lastResult: result?.ok === false
        ? { error: result.error ?? '未知错误' }
        : compactResult(result.result),
      lastError: result?.ok === false ? (result.error ?? '未知错误') : null,
    }
    await updateState(patch)
    if (result?.ok === false) {
      log(ctx, 'warn', `定时清理失败: ${result.error ?? '未知错误'}`)
    } else {
      log(ctx, 'info', `定时清理完成: 删除 ${result.result?.summary?.deleted ?? 0} 个会话，移除 ${result.result?.summary?.staleArchiveRemoved ?? 0} 条失效归档记录`)
    }
    armNext()
  }

  const startScheduler = async () => {
    await ensureReady()
    if (stopped) return
    if (!config.enabled) {
      nextRunAt = undefined
      return
    }
    const now = Date.now()
    const recent = recentOccurrence(now, config.time, config.timezone)
    const lastCompleted = Number(state.lastCompletedSlot)
    if (!Number.isFinite(lastCompleted)) {
      // First install: do not surprise the user with an immediate cleanup;
      // start counting from the current slot.
      await updateState({ lastCompletedSlot: recent })
      armNext()
      return
    }
    if (config.catchUp && lastCompleted < recent) {
      nextRunAt = recent
      timer = setTimeout(() => { void onTimer(recent) }, 3000)
      timer.unref?.()
      return
    }
    armNext()
  }

  const applyConfig = async (patch) => {
    await ensureReady()
    const previous = config
    const next = applyConfigPatch(previous, patch)
    config = next
    await writeConfig(home, next)
    const scheduleChanged = next.time !== previous.time || next.timezone !== previous.timezone
    if (!next.enabled) {
      clearTimer()
      nextRunAt = undefined
    } else {
      if (scheduleChanged || previous.enabled !== true) {
        const recent = recentOccurrence(Date.now(), next.time, next.timezone)
        await updateState({ lastCompletedSlot: recent })
      }
      clearTimer()
      armNext()
    }
    return next
  }

  const status = async () => {
    await ensureReady()
    return {
      ok: true,
      version: PLUGIN_VERSION,
      config,
      nextRunAt: Number.isFinite(nextRunAt) ? new Date(nextRunAt).toISOString() : null,
      nextRunAtMs: Number.isFinite(nextRunAt) ? nextRunAt : null,
      nextRunLabel: Number.isFinite(nextRunAt) ? formatInZone(nextRunAt, config.timezone) : null,
      lastRunAt: state.lastRunAt ?? null,
      lastRunReason: state.lastRunReason ?? null,
      lastCompletedSlot: state.lastCompletedSlot ?? null,
      lastScheduledSlot: state.lastScheduledSlot ?? null,
      lastResult: state.lastResult ?? null,
      lastError: state.lastError ?? null,
      running: runner.isRunning(),
      home,
    }
  }

  ctx.inject(['sessionPersistence', 'workspaceRegistry'], (scope) => {
    scope.effect(() => {
      stopped = false
      void startScheduler().catch((error) => {
        log(ctx, 'warn', `调度器启动失败: ${errorText(error)}`)
      })
      return () => {
        stopped = true
        clearTimer()
      }
    }, 'mnemon-cleanup: daily scheduler')
  })

  const stateHandler = routeHandler(async ({ req }) => {
    if (req.method !== 'GET') return { status: 405, body: { ok: false, error: 'method not allowed' } }
    return { body: await status() }
  })

  const configHandler = routeHandler(async ({ req, body }) => {
    if (req.method !== 'POST') return { status: 405, body: { ok: false, error: 'method not allowed' } }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return { status: 400, body: { ok: false, error: '请求体必须是 JSON 对象' } }
    }
    const next = await applyConfig(body)
    return { body: { ok: true, config: next, ...(await status()) } }
  })

  const runHandler = routeHandler(async ({ req, body }) => {
    if (req.method !== 'POST') return { status: 405, body: { ok: false, error: 'method not allowed' } }
    const dryRun = body?.dryRun === true
    const result = await runner.run({ dryRun, reason: 'manual' })
    if (result?.ok === false) {
      const statusCode = result.code === 'already-running' ? 409 : 500
      return { status: statusCode, body: result }
    }
    if (!dryRun) {
      const now = Date.now()
      await updateState({
        lastRunAt: new Date(now).toISOString(),
        lastRunReason: 'manual',
        lastResult: compactResult(result.result),
        lastError: null,
      })
    }
    return { body: result }
  })

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: STATE_PATH,
      handler: stateHandler,
    }), 'mnemon-cleanup: state route')
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: CONFIG_PATH,
      handler: configHandler,
    }), 'mnemon-cleanup: config route')
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: RUN_PATH,
      handler: runHandler,
    }), 'mnemon-cleanup: run route')
  })
}
