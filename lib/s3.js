/**
 * Qiniu Kodo transport over the S3 protocol (AWS Signature V4).
 *
 * The vault used to live in a git repository, where one push was one commit of
 * many blobs. Object storage has no commits, so the same guarantee is built from
 * the layout instead:
 *
 *   <prefix>vault.json                  the manifest: every path → sha256
 *   <prefix>sessions/…                  session artifacts, byte for byte
 *   <prefix>skills/…                    skill bundles
 *   <prefix>presets/…  profile/…  …
 *   <prefix>files/<device>/…            workspace output files, per device
 *
 * `vault.json` is written **last**, so an interrupted push leaves the manifest
 * pointing at the previous state and the next push simply re-uploads the
 * remaining objects. Because the manifest carries a content hash per object, a
 * second push compares hashes and uploads nothing — the object-store equivalent
 * of "the commit is empty".
 *
 * Why not the AWS SDK: this plugin must work in a Desktop build with no network
 * access to npm at install time. SigV4 for path-style S3 is a few dozen lines of
 * HMAC, and Qiniu's S3 gateway accepts exactly that.
 *
 * @module dsh-qiniu-sync/s3
 */

import { createHash, createHmac } from 'node:crypto'
import { md5Base64, retry, sha256 } from './util.js'

/** Vault-relative path of the manifest object. */
export const MANIFEST_PATH = 'vault.json'

/** Largest object this client uploads in one PUT (S3 single-PUT ceiling is 5 GB). */
export const MAX_OBJECT_BYTES = 4 * 1024 * 1024 * 1024

/** Region id → S3 endpoint, as Qiniu documents them. */
export const QINIU_REGIONS = {
  'cn-east-1': 's3.cn-east-1.qiniucs.com',
  'cn-east-2': 's3.cn-east-2.qiniucs.com',
  'cn-north-1': 's3.cn-north-1.qiniucs.com',
  'cn-south-1': 's3.cn-south-1.qiniucs.com',
  'us-north-1': 's3.us-north-1.qiniucs.com',
  'ap-southeast-1': 's3.ap-southeast-1.qiniucs.com',
  'ap-southeast-2': 's3.ap-southeast-2.qiniucs.com',
  'ap-southeast-3': 's3.ap-southeast-3.qiniucs.com',
}

/** A transport failure carrying the HTTP status and the store's own code. */
export class S3Error extends Error {
  constructor(status, message, code) {
    super(message)
    this.name = 'S3Error'
    this.status = status
    this.code = code
  }
}

/** RFC 3986 encoding: `encodeURIComponent` leaves `!'()*` alone, AWS does not. */
export function rfc3986(text) {
  return encodeURIComponent(String(text)).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** Encode an object key, keeping `/` as a separator. */
export function encodeKey(key) {
  return String(key)
    .split('/')
    .map((segment) => rfc3986(segment))
    .join('/')
}

const hmac = (key, text) => createHmac('sha256', key).update(text, 'utf8').digest()
const hex = (buffer) => createHash('sha256').update(buffer).digest('hex')

/** `20261129T101500Z` plus the matching date stamp. */
export function amzDates(at = new Date()) {
  const iso = at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  return { amzDate: iso, dateStamp: iso.slice(0, 8) }
}

/**
 * Sign one request with AWS Signature V4.
 *
 * Exported because the correctness of this function is the whole transport: the
 * test suite checks it against AWS's published `get-vanilla` vector rather than
 * against itself.
 * @param {{method: string, url: string, headers?: Record<string,string>, body?: Buffer|string, accessKey: string, secretKey: string, region: string, service?: string, at?: Date, payloadHash?: string}} input
 * @returns {{headers: Record<string,string>, authorization: string, canonicalRequest: string, stringToSign: string, signature: string}}
 */
export function signRequest(input) {
  const method = String(input.method ?? 'GET').toUpperCase()
  const parsed = new URL(input.url)
  const { amzDate, dateStamp } = amzDates(input.at ?? new Date())
  const service = input.service ?? 's3'
  const region = input.region
  const body = input.body === undefined ? Buffer.alloc(0) : Buffer.from(input.body)
  const payloadHash = input.payloadHash ?? hex(body)

  const headers = {}
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    if (value === undefined || value === null) continue
    headers[String(name).toLowerCase()] = String(value).trim()
  }
  headers.host = parsed.host
  headers['x-amz-content-sha256'] = payloadHash
  headers['x-amz-date'] = amzDate

  const names = Object.keys(headers).sort()
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]}\n`).join('')
  const signedHeaders = names.join(';')

  // The URI is signed exactly as it is sent: callers build the path with
  // `encodeKey`, and `URL` keeps that encoding, so client and signer cannot drift.
  const canonicalUri = parsed.pathname === '' ? '/' : parsed.pathname
  const queryPairs = parsed.search.replace(/^\?/, '') === ''
    ? []
    : parsed.search.replace(/^\?/, '').split('&').filter((pair) => pair !== '').map((pair) => {
        const index = pair.indexOf('=')
        return index === -1 ? [pair, ''] : [pair.slice(0, index), pair.slice(index + 1)]
      })
  queryPairs.sort((left, right) => (left[0] === right[0] ? (left[1] < right[1] ? -1 : 1) : left[0] < right[0] ? -1 : 1))
  const canonicalQuery = queryPairs.map(([key, value]) => `${key}=${value}`).join('&')

  const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${dateStamp}/${region}/${service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, hex(canonicalRequest)].join('\n')
  const kDate = hmac(`AWS4${input.secretKey}`, dateStamp)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, service)
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')
  const authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const out = { ...headers, authorization }
  return { headers: out, authorization, canonicalRequest, stringToSign, signature }
}

/** Minimal XML field reader: `<Key>…</Key>` including the usual entities. */
function xmlValues(xml, tag) {
  const out = []
  const pattern = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g')
  let match
  while ((match = pattern.exec(xml)) !== null) out.push(decodeXml(match[1]))
  return out
}

function decodeXml(text) {
  return String(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_all, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&')
}

function xmlBlocks(xml, tag) {
  const out = []
  const pattern = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g')
  let match
  while ((match = pattern.exec(xml)) !== null) out.push(match[1])
  return out
}

const isRetriable = (error) =>
  error instanceof S3Error ? error.status >= 500 || error.status === 429 : error?.name !== 'AbortError'

/**
 * Normalize a user-supplied endpoint into `{ protocol, host, region }`.
 *
 * Accepts a bare host (`s3.cn-east-1.qiniucs.com`), a URL, a bucket-prefixed
 * virtual-host endpoint, or nothing plus a region id.
 * @param {{endpoint?: string, region?: string, bucket?: string}} input
 */
export function normalizeEndpoint(input = {}) {
  let raw = String(input.endpoint ?? '').trim()
  let region = String(input.region ?? '').trim()
  let bucket = String(input.bucket ?? '').trim()
  let protocol = 'https:'
  if (raw !== '') {
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`
    const parsed = new URL(raw)
    protocol = parsed.protocol === 'http:' ? 'http:' : 'https:'
    raw = parsed.host
    // A virtual-host endpoint names the bucket in the host; keep it as the
    // bucket when the caller did not name one, and sign the bare host.
    const match = /^([a-z0-9][a-z0-9.-]*?)\.(s3[.-][a-z0-9-]+\.qiniucs\.com|s3\.amazonaws\.com)$/i.exec(raw)
    if (match !== null) {
      if (bucket === '') bucket = match[1]
      raw = match[2]
    }
    if (region === '') {
      const regionMatch = /(?:^|[.-])((?:cn|us|ap|eu|sa|af|me)-[a-z]+-\d)(?:[.-]|$)/i.exec(raw)
      if (regionMatch !== null) region = regionMatch[1]
    }
  }
  if (region === '' && input.endpoint === undefined) region = 'cn-east-1'
  if (raw === '' && QINIU_REGIONS[region] !== undefined) raw = QINIU_REGIONS[region]
  if (raw === '') raw = 's3.cn-east-1.qiniucs.com'
  return { protocol, host: raw, region: region === '' ? 'cn-east-1' : region, bucket }
}

/**
 * One bucket, one prefix, one credential.
 */
export class QiniuVault {
  /**
   * @param {{endpoint?: string, region?: string, bucket: string, prefix?: string, accessKey: string, secretKey: string, pathStyle?: boolean, log?: (line: string) => void}} options
   */
  constructor(options) {
    const normalized = normalizeEndpoint(options)
    this.protocol = normalized.protocol
    this.host = normalized.host
    this.region = normalized.region
    this.bucket = String(options.bucket ?? normalized.bucket ?? '').trim()
    this.prefix = normalizePrefix(options.prefix)
    this.accessKey = options.accessKey
    this.secretKey = options.secretKey
    this.pathStyle = options.pathStyle !== false
    this.log = options.log ?? (() => {})
    this._byId = new Map()
    this._manifestMeta = undefined
  }

  /** Display name for status panels. */
  get repo() {
    return `${this.bucket}/${this.prefix.replace(/\/$/, '')}`
  }

  /** Kept for the engine's status payload, which is transport-agnostic. */
  get branch() {
    return this.prefix === '' ? '（根目录）' : this.prefix.replace(/\/$/, '')
  }

  /** The object key for a vault-relative path. */
  keyFor(path) {
    return `${this.prefix}${path}`
  }

  /** The vault-relative path for an object key, or undefined when outside the prefix. */
  pathFor(key) {
    if (!String(key).startsWith(this.prefix)) return undefined
    return String(key).slice(this.prefix.length)
  }

  /** Absolute URL for one object key (+ optional query pairs). */
  urlFor(key, query) {
    const bucketPath = this.pathStyle ? `/${encodeKey(this.bucket)}` : ''
    const host = this.pathStyle ? this.host : `${this.bucket}.${this.host}`
    const objectPath = key === '' ? '' : `/${encodeKey(key)}`
    const pairs = Object.entries(query ?? {}).filter(([, value]) => value !== undefined && value !== null)
    const queryText = pairs.length === 0
      ? ''
      : '?' + pairs
          .map(([name, value]) => `${rfc3986(name)}=${rfc3986(value)}`)
          .sort()
          .join('&')
    return `${this.protocol}//${host}${bucketPath}${objectPath}${queryText}`
  }

  /** One signed request, with bounded retries for transport and 5xx failures. */
  async send(method, url, options = {}) {
    const body = options.body === undefined ? undefined : Buffer.from(options.body)
    const attempt = async () => {
      const headers = { ...(options.headers ?? {}) }
      if (body !== undefined) {
        headers['content-md5'] = md5Base64(body)
        headers['content-type'] = headers['content-type'] ?? 'application/octet-stream'
      }
      const signed = signRequest({
        method,
        url,
        headers,
        body: body ?? Buffer.alloc(0),
        accessKey: this.accessKey,
        secretKey: this.secretKey,
        region: this.region,
        at: new Date(),
      })
      // `host` is signed but not sent: the HTTP client owns that header, and
      // re-sending it is how a signature drifts from the request.
      const outgoing = { ...signed.headers }
      delete outgoing.host
      const response = await fetch(url, {
        method,
        headers: outgoing,
        // A bucket that does not answer must fail the request, not hang the
        // Settings page: object stores sometimes accept a connection and stall.
        signal: AbortSignal.timeout(options.timeoutMs ?? 25_000),
        ...(body === undefined ? {} : { body }),
      })
      if (response.ok) {
        const bytes = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer())
        return { status: response.status, bytes, headers: response.headers }
      }
      let code
      let message = ''
      try {
        const text = await response.text()
        code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1]
        message = decodeXml(/<Message>([\s\S]*?)<\/Message>/.exec(text)?.[1] ?? '') || text.slice(0, 200)
      } catch {
        // A body we cannot read still carries the status.
      }
      throw new S3Error(response.status, `${method} ${url} → ${response.status}${code === undefined ? '' : ` ${code}`}${message === '' ? '' : `：${message}`}`, code)
    }
    return retry(attempt, { attempts: options.attempts ?? 3, retriable: isRetriable })
  }

  /**
   * Whether the bucket answers and the credential is accepted.
   * @returns {Promise<{ok: true, region: string, endpoint: string, objects: number}>}
   */
  async stat(options = {}) {
    if (this.bucket === '') throw new S3Error(400, '还没有填写空间名称（bucket）')
    if (this.accessKey === '' || this.secretKey === '') throw new S3Error(400, '还没有填写七牛云 AccessKey / SecretKey')
    const url = this.urlFor('', { 'list-type': '2', 'max-keys': '1' })
    // A settings-page probe gets a short leash: a stalled bucket must fail the
    // check, not hold every button on the page disabled for two minutes.
    const response = await this.send('GET', url, {
      timeoutMs: options.timeoutMs ?? 25_000,
      attempts: options.attempts ?? 3,
    })
    const count = xmlValues(response.bytes.toString('utf8'), 'Key').length
    const exists = /<ListBucketResult/.test(response.bytes.toString('utf8')) || count > 0
    if (exists === false) throw new S3Error(403, '空间可以访问，但返回内容不是对象列表：请确认 Endpoint 与区域属于该空间')
    return { ok: true, region: this.region, endpoint: `${this.protocol}//${this.host}`, objects: count }
  }

  /**
   * List objects under a key prefix, following continuation tokens.
   * @param {string} prefix key prefix (already includes the vault prefix)
   * @param {{max?: number}} options
   * @returns {Promise<{objects: {key: string, size: number, lastModified: string}[], truncated: boolean}>}
   */
  async listObjects(prefix = '', options = {}) {
    const limit = Math.max(1, Math.min(1000, options.max ?? 1000))
    const objects = []
    let token
    let truncated = false
    for (let page = 0; page < 20; page++) {
      const url = this.urlFor('', {
        'list-type': '2',
        prefix,
        'max-keys': String(limit - objects.length),
        ...(token === undefined ? {} : { 'continuation-token': token }),
      })
      const response = await this.send('GET', url)
      const xml = response.bytes.toString('utf8')
      const blocks = xmlBlocks(xml, 'Contents')
      for (const block of blocks) {
        const key = xmlValues(block, 'Key')[0]
        if (key === undefined) continue
        objects.push({
          key,
          size: Number(xmlValues(block, 'Size')[0] ?? 0),
          lastModified: xmlValues(block, 'LastModified')[0] ?? '',
        })
        if (objects.length >= limit) break
      }
      truncated = /<IsTruncated>true<\/IsTruncated>/i.test(xml)
      token = xmlValues(xml, 'NextContinuationToken')[0]
      if (truncated === false || token === undefined || objects.length >= limit) break
    }
    return { objects, truncated }
  }

  /** Object bytes, or undefined when the key does not exist. */
  async getObject(key) {
    try {
      const response = await this.send('GET', this.urlFor(key))
      return response.bytes
    } catch (error) {
      if (error instanceof S3Error && error.status === 404) return undefined
      throw error
    }
  }

  /** Store one object. */
  async putObject(key, bytes, options = {}) {
    const body = Buffer.from(bytes)
    if (body.length > MAX_OBJECT_BYTES) {
      throw new S3Error(413, `单个对象超过 ${MAX_OBJECT_BYTES} 字节：${key}`)
    }
    await this.send('PUT', this.urlFor(key), {
      body,
      headers: {
        'content-type': options.contentType ?? 'application/octet-stream',
        ...(options.contentEncoding === undefined ? {} : { 'content-encoding': options.contentEncoding }),
      },
    })
  }

  /** Remove one object; a missing key is not an error. */
  async deleteObject(key) {
    try {
      await this.send('DELETE', this.urlFor(key))
    } catch (error) {
      if (error instanceof S3Error && error.status === 404) return
      throw error
    }
  }

  /** The manifest object's bytes, or undefined when the prefix is empty. */
  async manifest() {
    return this.getObject(this.keyFor(MANIFEST_PATH))
  }

  /**
   * The vault's head state: every path with its content hash.
   *
   * There is no commit object to ask, so the manifest *is* the head. Every
   * reader goes through here, which means "what the bucket holds" has exactly
   * one answer and no reader can disagree with a push.
   * @returns {Promise<{commit?: string, entries: Map<string,string>, byId: Map<string,string>, manifest?: object, manifestBytes?: Buffer, at?: string}>}
   */
  async headTree() {
    const bytes = await this.manifest()
    if (bytes === undefined) {
      this._byId = new Map()
      this._manifestMeta = undefined
      return { commit: undefined, entries: new Map(), byId: new Map(), manifest: undefined }
    }
    let manifest
    try {
      manifest = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw new S3Error(500, `远端 vault.json 不是合法 JSON（${bytes.length} 字节）；请先在本机推送一次覆盖它`)
    }
    const entries = new Map()
    const byId = new Map()
    for (const file of Array.isArray(manifest?.files) ? manifest.files : []) {
      if (typeof file?.path !== 'string' || typeof file?.sha256 !== 'string') continue
      entries.set(file.path, file.sha256)
      byId.set(file.sha256, file.path)
    }
    const manifestHash = sha256(bytes)
    entries.set(MANIFEST_PATH, manifestHash)
    byId.set(manifestHash, MANIFEST_PATH)
    this._byId = byId
    this._manifestMeta = { bytes: bytes.length, at: manifest?.pushedAt, device: manifest?.device }
    return { commit: manifestHash.slice(0, 12), entries, byId, manifest, manifestBytes: bytes, at: manifest?.pushedAt }
  }

  /** One vault object's bytes, addressed by the content hash a tree listed. */
  async blob(id) {
    const path = this._byId.get(id)
    if (path === undefined) throw new S3Error(404, `清单里没有内容为 ${String(id).slice(0, 12)}… 的对象`)
    const bytes = await this.getObject(this.keyFor(path))
    if (bytes === undefined) throw new S3Error(404, `对象已不在空间里：${path}`)
    return bytes
  }

  /** Read one path from the current head. */
  async readPath(path, state) {
    const snapshot = state ?? (await this.headTree())
    const id = snapshot.entries.get(path)
    if (id === undefined) return undefined
    return this.blob(id)
  }

  /**
   * Publish a set of files, manifest last.
   *
   * Unchanged objects are skipped by content hash, so a steady-state push
   * uploads nothing and the UI can honestly say "没有变化".
   * @param {Map<string, Buffer>} files vault path → bytes
   * @param {string} message recorded in the manifest
   * @param {{remove?: string[], dryRun?: boolean}} options
   */
  async pushFiles(files, message, options = {}) {
    const state = await this.headTree()
    const written = []
    const skipped = []
    const removed = []
    for (const [path, bytes] of files) {
      if (path === MANIFEST_PATH) continue
      if (state.entries.get(path) === sha256(bytes)) {
        skipped.push(path)
        continue
      }
      if (options.dryRun === true) {
        written.push(path)
        continue
      }
      await this.putObject(this.keyFor(path), bytes)
      written.push(path)
    }
    for (const path of options.remove ?? []) {
      if (state.entries.has(path) === false) continue
      if (options.dryRun === true) {
        removed.push(path)
        continue
      }
      await this.deleteObject(this.keyFor(path))
      removed.push(path)
    }
    const manifestBytes = files.get(MANIFEST_PATH)
    if (manifestBytes !== undefined && options.dryRun !== true) {
      // Last, always: everything it names is already in the bucket.
      await this.putObject(this.keyFor(MANIFEST_PATH), manifestBytes)
    }
    const commit = manifestBytes === undefined ? state.commit : sha256(manifestBytes).slice(0, 12)
    if (manifestBytes !== undefined) {
      // Refresh the id → path table from the manifest we just wrote, so the next
      // `blob()` in this same operation needs no extra round trip.
      try {
        const parsed = JSON.parse(manifestBytes.toString('utf8'))
        const byId = new Map()
        for (const file of Array.isArray(parsed?.files) ? parsed.files : []) {
          if (typeof file?.path === 'string' && typeof file?.sha256 === 'string') byId.set(file.sha256, file.path)
        }
        byId.set(sha256(manifestBytes), MANIFEST_PATH)
        this._byId = byId
        this._manifestMeta = { bytes: manifestBytes.length, at: parsed?.pushedAt, device: parsed?.device }
      } catch {
        // A manifest we cannot parse is caught by the next headTree().
      }
    }
    return { commit, written, skipped, removed, message, at: new Date().toISOString(), noChanges: written.length === 0 && removed.length === 0 }
  }
}

/** `dsh-qiniu-sync/` style prefix, or `''` for the bucket root. */
export function normalizePrefix(prefix) {
  let value = String(prefix ?? '').trim()
  value = value.replace(/^\/+/, '').replace(/\\/g, '/')
  if (value === '') return ''
  if (!value.endsWith('/')) value += '/'
  return value
}
