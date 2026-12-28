const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')

const { getEncoding, getEnum } = require('../encoding/spec/autobee')
const { LEGACY_OPLOG_VERSION, OPLOG_VERSION } = require('./constants.js')
const { AutobeeEncryption, WriterEncryption } = require('./encryption.js')

const Oplog = getEncoding('@autobee/oplog')
const Link = getEncoding('@autobee/link')
const SystemInfo = getEncoding('@autobee/system-info')
const SystemWriter = getEncoding('@autobee/system-writer')
const SystemMailbox = getEncoding('@autobee/system-mailbox')
const MailboxAlgorithm = getEnum('@autobee/mailbox-algorithm')
const ManifestData = getEncoding('@autobee/manifest-data')
const AutobaseBootRecord = getEncoding('@autobase-compat/boot-record')

const LEGACY_TIME = 1789460100000

exports.OPLOG_VERSION = OPLOG_VERSION

exports.Oplog = Oplog

exports.ManifestData = ManifestData

exports.encodeBootRecord = encodeBootRecord
exports.decodeBootRecord = decodeBootRecord

exports.encodePreviousDrain = encodePreviousDrain
exports.decodePreviousDrain = decodePreviousDrain

exports.decodeAutobaseBootRecord = decodeAutobaseBootRecord

exports.encodeSystemGrantKey = encodeSystemGrantKey
exports.encodeSystemGrantHint = encodeSystemGrantHint
exports.decodeSystemGrantHint = decodeSystemGrantHint
exports.encodeSystemPendingKey = encodeSystemPendingKey
exports.decodeSystemPendingKey = decodeSystemPendingKey
exports.encodeSystemPendingRange = encodeSystemPendingRange
exports.encodeSystemPending = encodeSystemPending
exports.decodeSystemPending = decodeSystemPending
exports.MailboxAlgorithm = MailboxAlgorithm
exports.toMailbox = toMailbox
exports.encodeSystemMailboxKey = encodeSystemMailboxKey
exports.decodeSystemMailboxKey = decodeSystemMailboxKey
exports.encodeSystemMailboxRange = encodeSystemMailboxRange
exports.encodeSystemMailbox = encodeSystemMailbox
exports.decodeSystemMailbox = decodeSystemMailbox
exports.encodeSystemWriterKey = encodeSystemWriterKey
exports.encodeSystemWriter = encodeSystemWriter
exports.decodeSystemWriter = decodeSystemWriter

function encodeBootRecord(r) {
  return c.encode(Link, r)
}

function decodeBootRecord(value) {
  return c.decode(Link, value)
}

const UnappliedHeads = c.array({
  preencode(state, h) {
    c.fixed32.preencode(state, h.key)
    c.uint.preencode(state, h.length)
    c.uint.preencode(state, h.timestamp)
  },
  encode(state, h) {
    c.fixed32.encode(state, h.key)
    c.uint.encode(state, h.length)
    c.uint.encode(state, h.timestamp)
  },
  decode(state) {
    return {
      key: c.fixed32.decode(state),
      length: c.uint.decode(state),
      timestamp: c.uint.decode(state)
    }
  }
})

const PreviousDrain = {
  preencode(state, d) {
    c.uint.preencode(state, d.timestamp)
    UnappliedHeads.preencode(state, d.heads)
    if (d.undecodable.length === 0) return
    c.uint.preencode(state, OPLOG_VERSION)
    UnappliedHeads.preencode(state, d.undecodable)
  },
  encode(state, d) {
    c.uint.encode(state, d.timestamp)
    UnappliedHeads.encode(state, d.heads)
    if (d.undecodable.length === 0) return
    c.uint.encode(state, OPLOG_VERSION)
    UnappliedHeads.encode(state, d.undecodable)
  },
  decode(state) {
    const timestamp = c.uint.decode(state)
    // compat: older records are the timestamp only
    const heads = state.start < state.end ? UnappliedHeads.decode(state) : []
    const oplogVersion = state.start < state.end ? c.uint.decode(state) : 0
    const undecodable = state.start < state.end ? UnappliedHeads.decode(state) : []
    return { timestamp, heads, oplogVersion, undecodable }
  }
}

function encodePreviousDrain(d) {
  return c.encode(PreviousDrain, d)
}

function decodePreviousDrain(value) {
  return c.decode(PreviousDrain, value)
}

function decodeAutobaseBootRecord(value) {
  return c.decode(AutobaseBootRecord, value)
}

function encodeSystemWriterKey(key) {
  const buf = b4a.allocUnsafe(34)
  buf[0] = 1
  buf[1] = 0
  buf.set(key, 2)
  return buf
}

function encodeSystemPendingKey(key) {
  const buf = b4a.allocUnsafe(33)
  buf[0] = 5
  buf.set(key, 1)
  return buf
}

function decodeSystemPendingKey(buf) {
  return buf.subarray(1, 33)
}

function encodeSystemPendingRange() {
  return { gte: b4a.from([5]), lt: b4a.from([6]) }
}

function encodeSystemPending(entry) {
  return c.encode(c.uint, entry.weight)
}

function decodeSystemPending(value) {
  return { weight: c.decode(c.uint, value) }
}

function toMailbox(m) {
  if (b4a.isBuffer(m)) m = { algorithm: MailboxAlgorithm.SealedBox, publicKey: m }
  if (!m || !b4a.isBuffer(m.publicKey)) return null
  // crypto_box_PUBLICKEYBYTES
  if (m.algorithm !== MailboxAlgorithm.SealedBox || m.publicKey.byteLength !== 32) return null
  return { algorithm: m.algorithm, publicKey: m.publicKey }
}

function encodeSystemMailboxKey(key) {
  const buf = b4a.allocUnsafe(33)
  buf[0] = 6
  buf.set(key, 1)
  return buf
}

function decodeSystemMailboxKey(buf) {
  return buf.subarray(1, 33)
}

function encodeSystemMailboxRange() {
  return { gte: b4a.from([6]), lt: b4a.from([7]) }
}

function encodeSystemMailbox(m) {
  return c.encode(SystemMailbox, { version: 1, algorithm: m.algorithm, publicKey: m.publicKey })
}

function decodeSystemMailbox(value) {
  const { algorithm, publicKey } = c.decode(SystemMailbox, value)
  return { algorithm, publicKey }
}

function encodeSystemGrantKey(key) {
  const buf = b4a.allocUnsafe(33)
  buf[0] = 4
  buf.set(key, 1)
  return buf
}

function encodeSystemGrantHint(hint) {
  const state = { start: 0, end: 0, buffer: null }
  c.fixed32.preencode(state, hint.key)
  c.uint.preencode(state, hint.length)
  c.uint.preencode(state, hint.weight)
  state.buffer = b4a.alloc(state.end)
  c.fixed32.encode(state, hint.key)
  c.uint.encode(state, hint.length)
  c.uint.encode(state, hint.weight)
  return state.buffer
}

function decodeSystemGrantHint(value) {
  const state = { start: 0, end: value.byteLength, buffer: value }
  return {
    key: c.fixed32.decode(state),
    length: c.uint.decode(state),
    weight: c.uint.decode(state)
  }
}

function encodeSystemWriter(m) {
  return c.encode(SystemWriter, m)
}

function decodeSystemWriter(key, value) {
  return {
    // TODO: add dummy type to schema to preset key without extra alloc
    key: key.subarray(2),
    ...c.decode(SystemWriter, value)
  }
}

exports.encodeSystemInfo = encodeSystemInfo
exports.decodeSystemInfo = decodeSystemInfo

function encodeSystemInfo(m) {
  return c.encode(SystemInfo, m)
}

function decodeSystemInfo(buf) {
  return c.decode(SystemInfo, buf)
}

exports.encodeOplog = encodeOplog
exports.decodeOplog = decodeOplog
exports.decodeRawOplog = decodeRawOplog

function decodeRawOplog(buf) {
  return c.decode(Oplog, buf)
}

function decodeOplog(buf) {
  const m = c.decode(Oplog, buf)

  if (m.version <= LEGACY_OPLOG_VERSION) {
    return {
      version: m.version,
      timestamp: LEGACY_TIME,
      links: m.node.heads,
      batch: { start: 0, end: m.node.batch - 1 },
      views: null,
      trusted: null,
      witness: null,
      approvals: null,
      optimistic: !!m.optimistic,
      value: m.node.value,
      weightHint: 0,
      drift: 0,
      mailbox: null
    }
  }

  if (m.batch === null) m.batch = { start: 0, end: 0 }
  return m
}

function encodeOplog(m) {
  if (m.batch && m.batch.start === 0 && m.batch.end === 0) m.batch = null
  return c.encode(Oplog, m)
}

exports.encodeValue = encodeValue
exports.decodeValue = decodeValue

function createValue(value, opts = {}) {
  if (opts.legacy) {
    return {
      version: opts.version || LEGACY_OPLOG_VERSION,
      digest: null,
      checkpoint: null,
      optimistic: !!opts.optimistic,
      node: {
        heads: opts.heads || [],
        batch: 1,
        value
      }
    }
  }

  const {
    version = OPLOG_VERSION,
    optimistic = false,
    timestamp = Date.now(),
    links = [],
    views = null
  } = opts

  return {
    version,
    timestamp,
    links,
    batch: null,
    views,
    trusted: null,
    witness: null,
    approvals: null,
    optimistic,
    value
  }
}

function encodeValue(value, opts = {}) {
  const oplog = createValue(value, opts)

  const state = { start: 0, end: 0, buffer: null }

  Oplog.preencode(state, oplog)

  if (opts.padding) {
    state.start = opts.padding
    state.end += opts.padding
  }

  state.buffer = b4a.alloc(state.end)

  Oplog.encode(state, oplog)

  if (!opts.encrypted) return state.buffer

  if (!opts.optimistic) {
    throw new Error('Encoding an encrypted value is not supported')
  }

  const padding = b4a.alloc(16) // sodium.crypto_generichash_MINBYTES
  crypto.hash(state.buffer, padding)
  padding[0] = 0

  return b4a.concat([padding.subarray(0, AutobeeEncryption.PADDING), state.buffer])
}

async function decodeValue(buf, { encryptionKey, autobeeKey, key, manifest, index = 0 } = {}) {
  if (encryptionKey) {
    const w = new WriterEncryption({ encryptionKey, key: autobeeKey })

    await w.decrypt(index, buf, { key, manifest })
    buf = buf.subarray(AutobeeEncryption.PADDING)
  }

  return decodeOplog(buf).value
}
