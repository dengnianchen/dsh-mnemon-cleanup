/**
 * Configuration, state-file and daily-time helpers for dsh-mnemon-cleanup.
 *
 * The plugin deliberately keeps its own small JSON files under
 * `<DSH_HOME>/storages/dsh-mnemon-cleanup/` instead of editing the profile
 * patch: Settings can change the schedule without rewriting cordis.patch.yml,
 * and a profile row still supplies the defaults when no file exists yet.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const STORAGE_SUBDIR = 'storages/dsh-mnemon-cleanup'
export const CONFIG_FILENAME = 'config.json'
export const STATE_FILENAME = 'state.json'
export const MIN_RETENTION_DAYS = 1 / 24
export const MAX_RETENTION_DAYS = 365
export const MIN_AGE_MINUTES = 0
export const MAX_AGE_MINUTES = 1440

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  time: '04:00',
  timezone: '',
  retentionDays: 1,
  minAgeMinutes: 10,
  cleanStaleArchiveEntries: true,
  catchUp: true,
})

const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/u

export class ConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ConfigError'
    this.code = 'invalid-config'
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clampNumber(value, fallback, min, max) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export function isValidTime(value) {
  return typeof value === 'string' && TIME_RE.test(value)
}

export function isValidTimeZone(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '') return true
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(0)
    return true
  } catch {
    return false
  }
}

/** Coerce any persisted/loaded value into a complete, safe configuration. */
export function normalizeConfig(raw, base = DEFAULT_CONFIG) {
  const input = isObject(raw) ? raw : {}
  const safeBase = { ...DEFAULT_CONFIG, ...(isObject(base) ? base : {}) }
  const merged = { ...safeBase, ...input }
  return {
    enabled: merged.enabled !== false,
    time: isValidTime(merged.time) ? merged.time : safeBase.time,
    timezone: isValidTimeZone(merged.timezone) ? String(merged.timezone).trim() : safeBase.timezone,
    retentionDays: clampNumber(
      merged.retentionDays,
      safeBase.retentionDays,
      MIN_RETENTION_DAYS,
      MAX_RETENTION_DAYS,
    ),
    minAgeMinutes: clampNumber(
      merged.minAgeMinutes,
      safeBase.minAgeMinutes,
      MIN_AGE_MINUTES,
      MAX_AGE_MINUTES,
    ),
    cleanStaleArchiveEntries: merged.cleanStaleArchiveEntries !== false,
    catchUp: merged.catchUp !== false,
  }
}

/** Strictly validate a Settings POST; throws ConfigError on bad input. */
export function applyConfigPatch(current, patch) {
  if (!isObject(patch)) throw new ConfigError('配置必须是对象')
  const next = normalizeConfig(current, DEFAULT_CONFIG)
  if ('enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') throw new ConfigError('enabled 必须是布尔值')
    next.enabled = patch.enabled
  }
  if ('time' in patch) {
    if (!isValidTime(patch.time)) throw new ConfigError('执行时刻格式应为 HH:MM')
    next.time = patch.time
  }
  if ('timezone' in patch) {
    if (!isValidTimeZone(patch.timezone)) throw new ConfigError('timezone 不是有效的 IANA 时区')
    next.timezone = String(patch.timezone).trim()
  }
  if ('retentionDays' in patch) {
    const n = Number(patch.retentionDays)
    if (!Number.isFinite(n) || n < MIN_RETENTION_DAYS || n > MAX_RETENTION_DAYS) {
      throw new ConfigError(`retentionDays 应在 ${MIN_RETENTION_DAYS} 到 ${MAX_RETENTION_DAYS} 之间`)
    }
    next.retentionDays = n
  }
  if ('minAgeMinutes' in patch) {
    const n = Number(patch.minAgeMinutes)
    if (!Number.isFinite(n) || n < MIN_AGE_MINUTES || n > MAX_AGE_MINUTES) {
      throw new ConfigError(`minAgeMinutes 应在 ${MIN_AGE_MINUTES} 到 ${MAX_AGE_MINUTES} 之间`)
    }
    next.minAgeMinutes = n
  }
  for (const key of ['cleanStaleArchiveEntries', 'catchUp']) {
    if (key in patch) {
      if (typeof patch[key] !== 'boolean') throw new ConfigError(`${key} 必须是布尔值`)
      next[key] = patch[key]
    }
  }
  return normalizeConfig(next, DEFAULT_CONFIG)
}

export function resolveDshHome(ctx) {
  try {
    const served = typeof ctx?.get === 'function' ? ctx.get('dshHomePath') : undefined
    if (typeof served === 'function') {
      const path = served()
      if (typeof path === 'string' && isAbsolute(path)) return resolve(path)
    }
  } catch { /* fall through */ }
  const env = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  if (env !== '') return resolve(env)
  return join(homedir(), '.dsh')
}

export function configPath(home) {
  return join(home, STORAGE_SUBDIR, CONFIG_FILENAME)
}

export function statePath(home) {
  return join(home, STORAGE_SUBDIR, STATE_FILENAME)
}

export function storageDir(home) {
  return join(home, STORAGE_SUBDIR)
}

export async function readJsonFile(path) {
  try {
    const raw = await readFile(path, 'utf8')
    return JSON.parse(raw)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

export async function writeJsonFileAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  const text = `${JSON.stringify(value, null, 2)}\n`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, path)
}

/**
 * Effective config = defaults <- profile row <- Settings file.
 * A corrupt file is ignored so one hand-edited byte cannot stop the timer
 * from starting; the next save repairs it.
 */
export async function readConfig(home, profileConfig) {
  let fileConfig
  try {
    fileConfig = await readJsonFile(configPath(home))
  } catch {
    fileConfig = undefined
  }
  return normalizeConfig({ ...(isObject(profileConfig) ? profileConfig : {}), ...(isObject(fileConfig) ? fileConfig : {}) }, DEFAULT_CONFIG)
}

export async function writeConfig(home, config) {
  const normalized = normalizeConfig(config, DEFAULT_CONFIG)
  await writeJsonFileAtomic(configPath(home), normalized)
  return normalized
}

export async function readState(home) {
  try {
    const value = await readJsonFile(statePath(home))
    return isObject(value) ? value : {}
  } catch {
    return {}
  }
}

export async function writeState(home, state) {
  await writeJsonFileAtomic(statePath(home), isObject(state) ? state : {})
  return state
}

function parseTime(time) {
  if (!isValidTime(time)) throw new ConfigError('执行时刻格式应为 HH:MM')
  const [hour, minute] = time.split(':').map(Number)
  return { hour, minute }
}

function zonedParts(ms, timeZone) {
  if (typeof timeZone !== 'string' || timeZone.trim() === '') {
    const date = new Date(ms)
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
    }
  }
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const parts = {}
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  }
}

function wallTimeToEpoch(parts, timeZone) {
  const { year, month, day, hour, minute } = parts
  if (typeof timeZone !== 'string' || timeZone.trim() === '') {
    return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
  }
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  let ts = guess
  for (let i = 0; i < 4; i += 1) {
    const local = zonedParts(ts, timeZone)
    const asUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, 0, 0)
    const offset = asUtc - ts
    const next = guess - offset
    if (next === ts) break
    ts = next
  }
  return ts
}

function addDays(parts, days) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days))
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  }
}

/**
 * Next instant strictly after `afterMs` whose wall clock in `timeZone`
 * (or the host zone when empty) equals `time`.
 */
export function nextOccurrence(afterMs, time, timeZone = '') {
  const { hour, minute } = parseTime(time)
  const zone = isValidTimeZone(timeZone) ? String(timeZone).trim() : ''
  const today = zonedParts(afterMs, zone)
  let date = { year: today.year, month: today.month, day: today.day }
  let candidate = wallTimeToEpoch({ ...date, hour, minute }, zone)
  for (let i = 0; i < 4 && candidate <= afterMs; i += 1) {
    date = addDays(date, 1)
    candidate = wallTimeToEpoch({ ...date, hour, minute }, zone)
  }
  return candidate
}

/** Most recent instant at or before `nowMs` whose wall clock equals `time`. */
export function recentOccurrence(nowMs, time, timeZone = '') {
  const { hour, minute } = parseTime(time)
  const zone = isValidTimeZone(timeZone) ? String(timeZone).trim() : ''
  const today = zonedParts(nowMs, zone)
  let date = { year: today.year, month: today.month, day: today.day }
  let candidate = wallTimeToEpoch({ ...date, hour, minute }, zone)
  for (let i = 0; i < 4 && candidate > nowMs; i += 1) {
    date = addDays(date, -1)
    candidate = wallTimeToEpoch({ ...date, hour, minute }, zone)
  }
  return candidate
}

export function formatInZone(ms, timeZone = '') {
  if (!Number.isFinite(ms)) return null
  const zone = isValidTimeZone(timeZone) && String(timeZone).trim() !== '' ? String(timeZone).trim() : undefined
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      ...(zone === undefined ? {} : { timeZone: zone }),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms))
  } catch {
    return new Date(ms).toISOString()
  }
}
