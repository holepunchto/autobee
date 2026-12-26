// A pending writer's first node in a legacy (v <= 2) oplog carries no
// optimistic flag - that flag postdates the format. In that era the link from
// the node admitting the writer was the authorisation, so refusing such a node
// deadlocks a from-genesis replay: the admitting node links it, so it cannot
// apply until the node does, and the node cannot apply until its writer is
// added. See lib/writers.js (_updateTail, legacyLinked).
//
// The fuzzer cannot reach this - it only ever appends encoding.OPLOG_VERSION
// (v4) - so the cases are covered here.
const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')

const encoding = require('../lib/encoding.js')
const { create, replicate, sync, encode } = require('./helpers')

// Re-encode one writer's appends in the legacy v2 shape. autobee always writes
// v4, so this is the only way to produce legacy history in a test. encodeOplog
// is looked up on the module at call time, so patching it reaches Writer.flush
function legacyEncodeFor(key) {
  const orig = encoding.encodeOplog
  encoding.encodeOplog = function (m) {
    if (!b4a.equals(m.key, key)) return orig(m)
    return c.encode(encoding.Oplog, {
      version: 2,
      node: { heads: m.links || [], batch: 1, value: m.value },
      checkpoint: null,
      digest: null,
      optimistic: false, // v2 has no optimistic concept
      trace: null
    })
  }
  return () => {
    encoding.encodeOplog = orig
  }
}

// poll rather than sync(): without the fix the linked node never applies, and
// waiting for the peers to converge would hang instead of failing
async function waitFor(fn, ms = 5000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return null
}

// append a node that links `link`, chosen rather than taken from the system
function appendLinking(auto, value, link) {
  const links = auto.system.getLinks(auto.local.key)
  links.push({ key: link.key, length: link.length, weight: 0 })
  auto.writers.appendLocal(
    value,
    Math.max(auto._now(), auto.system.timestamp),
    { start: 0, end: 0 },
    links,
    false,
    null
  )
  return auto._bump()
}

// a writer that is not added yet can only append optimistically, and not until
// it has seen the room - an optimistic node cannot apply at genesis. The node
// it writes is legacy on the wire, so peers decode it as non-optimistic
async function legacyPendingWriter(t, bootstrap, peer) {
  const w = await create(t, bootstrap.key)
  const done = replicate(peer, w)
  await w.update()

  const restore = legacyEncodeFor(w.local.key)
  t.teardown(restore)

  await w.append(encode({ msg: 'legacy-pending' }), { optimistic: true })
  await sync(w)

  const node = encoding.decodeOplog(await w.local.get(0))
  t.is(node.version, 2, 'the pending writer wrote a legacy v2 node')
  t.absent(node.optimistic, 'which decodes as non-optimistic')

  return { writer: w, done }
}

test('legacy writer - a node linked by an added writer applies', async function (t) {
  const a = await create(t) // bootstrap, added implicitly
  await a.append(encode({ msg: 'genesis' }))

  const { writer: b, done } = await legacyPendingWriter(t, a, a)

  // a is added, so its link is the v0/v2 authorisation
  await appendLinking(a, encode({ msg: 'admits-b' }), { key: b.local.key, length: 1 })

  const rec = await waitFor(() => a.system.get(b.local.key))
  await done()

  t.ok(rec && rec.length >= 1, 'the legacy pending node applied - no deadlock')
})

test('legacy writer - an unadmitted writer cannot admit one by linking it', async function (t) {
  const a = await create(t)
  await a.append(encode({ msg: 'genesis' }))

  const { writer: b, done } = await legacyPendingWriter(t, a, a)

  // x is NOT added. Its link must raise fetch demand only - admitting on it
  // would hand an unknown writer a system record, which _updateSystem and
  // canApply both read as admission.
  //
  // The link has to be CRAFTED straight into x's core: through append() the
  // node could never flush - x cannot apply its own node while b:1 is
  // unapplicable on x, and only applied nodes flush. A real attacker writes
  // the block directly, so the test does too
  const x = await create(t, a.key)
  const doneX = replicate(a, x, b)
  await x.update()

  const crafted = encoding.encodeOplog({
    key: x.local.key, // only read by this file's legacyEncodeFor wrapper
    version: encoding.OPLOG_VERSION,
    timestamp: Date.now(),
    links: [{ key: b.local.key, length: 1, weight: 0 }],
    batch: { start: 0, end: 0 },
    views: null,
    trusted: null,
    witness: null,
    approvals: null,
    optimistic: true, // reaches every peer's pipeline regardless of standing
    value: encode({ msg: 'x-links-b' }),
    hash: null,
    weightHint: 0,
    drift: 0
  })
  await x.local.append(crafted)
  a.hintWakeup({ key: x.local.key, length: 1 })

  // the vacuity trap: assert the link actually REACHED a before judging what
  // it did - linkedLength is raised the moment a parks x's node on b:1. Under
  // the regression (admission off linkedLength) b applies immediately instead
  // of parking, the writer goes idle and is dropped, and THIS assertion trips
  const bw = await waitFor(() => {
    const w = a.writers.active.get(b4a.toHex(b.local.key))
    return w && w.linkedLength >= 1 ? w : null
  })
  t.ok(bw, "a received x's node and parked it on the link to b")
  t.is(bw.trustedLinkedLength, 0, 'the untrusted link raised no admission')

  await waitFor(() => a.system.get(b.local.key), 1500)
  await done()
  await doneX()

  const rec = await a.system.get(b.local.key)
  t.absent(rec, 'an untrusted link admitted nobody')
})
