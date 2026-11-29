/**
 * Reader for the shipped JSONL session artifact.
 *
 * A session log is a *concatenated* Zstandard container: the header line is one
 * frame and every append batch is another. `zlib.zstdDecompressSync` only
 * decodes the first frame of its input, so a naive single call reports one event
 * for a 600-event session. This module walks real frame boundaries (same
 * header/block layout the backend validates) and concatenates the plaintext,
 * which is what makes event counts and conflict detection correct.
 *
 * @module dsh-qiniu-sync/session-log
 */

import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528

/**
 * Locate complete frames without decompressing them.
 * @param {Buffer} buffer complete artifact bytes
 * @returns {{frames: {start: number, end: number}[], tornStart?: number}}
 */
export function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error('corrupt Zstandard session log: reserved frame-header bit')
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error('corrupt Zstandard session log: reserved block type')
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

/**
 * Decode the whole artifact to plaintext JSONL.
 *
 * A torn final frame is dropped rather than throwing: an interrupted append is a
 * normal local state, and the sync must still be able to read the committed
 * prefix.
 * @param {Buffer} buffer complete artifact bytes
 * @param {'zstd'|'none'} compression physical encoding
 * @returns {string}
 */
export function decodeLog(buffer, compression = 'zstd') {
  if (compression === 'none') return buffer.toString('utf8')
  const { frames } = scanZstdFrames(buffer)
  const parts = []
  for (const frame of frames) {
    parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)))
  }
  return Buffer.concat(parts).toString('utf8')
}

/**
 * Parse the first JSONL line (the immutable session header).
 * @param {string} plaintext decoded artifact
 * @returns {object|undefined}
 */
export function parseHeader(plaintext) {
  const line = plaintext.split('\n', 1)[0]?.trim()
  if (line === undefined || line === '') return undefined
  try {
    const parsed = JSON.parse(line)
    return parsed.type === 'session' ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Summarize one stored session artifact.
 *
 * `eventCount` is the number of committed event lines, `lastTime` the newest
 * event timestamp. Both are what a conflict decision needs, and both are derived
 * from committed bytes only.
 * @param {Buffer} buffer artifact bytes
 * @param {'zstd'|'none'} compression
 * @returns {{header?: object, eventCount: number, lastSeq: number|null, lastTime: number|null}}
 */
export function summarizeLog(buffer, compression = 'zstd') {
  let plaintext
  try {
    plaintext = decodeLog(buffer, compression)
  } catch {
    return { header: undefined, eventCount: 0, lastSeq: null, lastTime: null }
  }
  const lines = plaintext.split('\n')
  const header = parseHeader(plaintext)
  let eventCount = 0
  let lastSeq = null
  let lastTime = null
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]
    if (line === undefined || line.trim() === '') continue
    eventCount += 1
    // Only the tail matters, and a full JSON.parse of every line would dominate
    // the cost of a scan; the timestamp and seq are the last fields written.
    const seqMatch = /"seq":(\d+)/.exec(line)
    if (seqMatch !== null) lastSeq = Number(seqMatch[1])
    const timeMatch = /"time":(\d+(?:\.\d+)?)/.exec(line)
    if (timeMatch !== null) lastTime = Number(timeMatch[1])
  }
  return { header, eventCount, lastSeq, lastTime }
}
