/**
 * Local layout of a DSH home, plus the two encodings the session store uses for
 * directory names.
 *
 * The encodings are a re-implementation of the shipped JSONL backend, not an
 * approximation: a wrong `projectKey` would put a pulled session under a
 * directory the Host never scans, and the session would look "lost" despite
 * being on disk. `~XXXX` escapes plus the 251-character bound are the exact
 * rules (`encodeSegment` / `projectKey` in dsh-session-persistence-jsonl).
 *
 * @module dsh-qiniu-sync/paths
 */

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'

/** Root of the installed DSH home (`DSH_HOME` is set by the launcher). */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.dsh')
}

/** Shared agent configuration root (`$DSH_AGENTS_HOME` or `~/.agents`). */
export function agentsHome() {
  const fromEnv = process.env.DSH_AGENTS_HOME
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.agents')
}

/** Name of the profile this process booted (`DSH_PROFILE`, else `desktop`). */
export function profileName() {
  const fromEnv = process.env.DSH_PROFILE
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : 'desktop'
}

/** Encode one raw string as a filesystem-safe path segment. */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index++) {
    const code = raw.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/** Readable, bounded directory key for one project path. */
export function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < cwd.length; index++) {
    const code = cwd.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/**
 * Stable, path-derived key for a workspace or output-file root.
 *
 * Two devices that keep the same project at the same absolute path derive the
 * same key, which is what lets a pulled skill or file land in the right place
 * without a mapping table; a device that keeps it elsewhere derives a different
 * key and gets the staged copy instead of a silent write into the wrong tree.
 * @param {string} path absolute path
 */
export function pathKey(path) {
  const normalized = toForwardSlashes(path).replace(/\/+$/, '')
  return createHash('sha256').update(normalized.toLowerCase()).digest('hex').slice(0, 12)
}

/** Every filesystem location the plugin reads or writes. */
export function layout(overrides = {}) {
  const home = overrides.home ?? dshHome()
  const profile = overrides.profile ?? profileName()
  const stateDir = join(home, 'storages', 'qiniu-sync')
  return {
    home,
    profile,
    agentsHome: overrides.agentsHome ?? agentsHome(),
    sessionsRoot: join(home, 'sessions'),
    storages: join(home, 'storages'),
    workspaceFile: join(home, 'storages', 'workspace.json'),
    attachments: join(home, 'attachments'),
    presets: join(home, '.agent-presets'),
    skills: join(home, 'skills'),
    credentials: join(home, '.credentials.yaml'),
    profileDir: join(home, 'profiles', profile),
    stateDir,
    preferencesFile: join(stateDir, 'preferences.json'),
    backupsDir: join(stateDir, 'backups'),
    stagingDir: join(stateDir, 'incoming'),
    downloadsDir: join(stateDir, 'downloads'),
    deviceFile: join(stateDir, 'device.json'),
  }
}

/** `/a/b` → `a/b`, without trailing separator noise. */
export function toForwardSlashes(path) {
  return sep === '/' ? path : path.split(sep).join('/')
}

/** The reverse: a forward-slash path in this platform's separator style. */
export function toNativeSlashes(path) {
  return sep === '/' ? String(path) : String(path).split('/').join(sep)
}

/** Strip one known root from an absolute path so the result is vault-relative. */
export function relativeTo(root, absolute) {
  const normalizedRoot = toForwardSlashes(root).replace(/\/+$/, '')
  const normalized = toForwardSlashes(absolute)
  if (normalized === normalizedRoot) return ''
  if (!normalized.startsWith(normalizedRoot + '/')) return undefined
  return normalized.slice(normalizedRoot.length + 1)
}

/** A path safe to embed in an object key segment. */
export function safeLabel(text, fallback = 'root') {
  const cleaned = String(text ?? '')
    .replace(/[\\/:*?"<>|~]/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return cleaned === '' ? fallback : cleaned
}

/**
 * Comparison form of a path: forward slashes, no trailing separator, lowercase.
 *
 * Windows paths are case-insensitive, and the same project reached through
 * `F:\Work` and `f:/work` must map to one identity — otherwise a mapping the
 * user typed by hand silently does nothing.
 * @param {string} path
 */
export function normalizePath(path) {
  return toForwardSlashes(String(path ?? ''))
    .replace(/\/+/g, '/')
    .replace(/(.)\/+$/, '$1')
    .toLowerCase()
}

/**
 * Clean one user-supplied path-map entry, or undefined when it is unusable.
 * @param {{from?: unknown, to?: unknown}} entry
 */
export function cleanPathMapEntry(entry) {
  // The user's own spelling is kept: a Windows path shown back with forward
  // slashes reads like a different path, even though comparisons normalize both.
  const from = String(entry?.from ?? '').trim().replace(/[\\/]+$/, '')
  const to = String(entry?.to ?? '').trim().replace(/[\\/]+$/, '')
  if (from === '' || to === '') return undefined
  if (normalizePath(from) === normalizePath(to)) return undefined
  if (from.length < 2 || to.length < 2) return undefined
  // A mapping between a drive root and a project would swallow every path on
  // the machine; require at least one separator beyond the root.
  if (!/.[/\\]./.test(from) || !/.[/\\]./.test(to)) return undefined
  return { from, to }
}

/**
 * Apply a path map in one direction.
 *
 * `pathMap` entries are `{from, to}`: `from` is the canonical (cloud) path,
 * `to` is the local one. `direction: 'canonical'` turns a local path into the
 * identity stored in the bucket; `direction: 'local'` turns a cloud path back
 * into this machine's path. A path outside every mapping is returned unchanged.
 * @param {string} path
 * @param {Array<{from: string, to: string}>|undefined} map
 * @param {'canonical'|'local'} direction
 */
export function applyPathMap(path, map, direction) {
  const text = toForwardSlashes(String(path ?? ''))
  if (Array.isArray(map) === false || map.length === 0) return text
  const source = direction === 'canonical' ? 'to' : 'from'
  const target = direction === 'canonical' ? 'from' : 'to'
  const haystack = normalizePath(text)
  let best
  for (const entry of map) {
    const needle = normalizePath(entry?.[source])
    if (needle === '' || haystack.startsWith(needle) === false) continue
    const boundary = haystack.charAt(needle.length)
    if (boundary !== '' && boundary !== '/') continue
    if (best === undefined || needle.length > best.needle.length) best = { entry, needle }
  }
  if (best === undefined) return text
  // The remainder is sliced from the raw path, so the prefix has to line up
  // character for character; a duplicate separator in the input would shift it.
  if (normalizePath(text.slice(0, best.needle.length)) !== best.needle) return text
  const remainder = text.slice(best.needle.length)
  return `${toForwardSlashes(best.entry[target])}${remainder}`
}

/** Local path → the canonical path stored in the vault. */
export function canonicalPath(path, map) {
  return applyPathMap(path, map, 'canonical')
}

/** Canonical (cloud) path → this machine's path. */
export function localPathFor(path, map) {
  return applyPathMap(path, map, 'local')
}

/** Does `path` lie inside one of the map's canonical (`from`) roots? */
export function isCanonicalRoot(path, map) {
  return underAnyRoot(path, map, 'from')
}

/** Does `path` lie inside one of the map's local (`to`) roots? */
export function isLocalRoot(path, map) {
  return underAnyRoot(path, map, 'to')
}

function underAnyRoot(path, map, key) {
  const haystack = normalizePath(path)
  for (const entry of Array.isArray(map) ? map : []) {
    const needle = normalizePath(entry?.[key])
    if (needle === '' || haystack.startsWith(needle) === false) continue
    const boundary = haystack.charAt(needle.length)
    if (boundary === '' || boundary === '/') return true
  }
  return false
}

