const test = require('brittle')
const b4a = require('b4a')
const encoding = require('../lib/encoding.js')
const { create, replicate, replicateAndSync, sync, encode, within } = require('./helpers')

// Scheme: a grant is capped at its carrying node's resolved weight, so
// weight classes are self-governing - only a peer standing at w (or above)
// can confer w. The "ack" of a two-phase promotion is simply a grant
// re-issued by a qualified peer: same log, same coordinates, same witness
// citation as any grant, so no new index surface and no new verification
// path. The carrier weight is pinned (lib/witness.js), so every verdict here
// is arrival-independent by construction. Pending/proposal state is UX only
// and must never be read by validity - a "most recent proposal" check is a
// register read and reintroduces split-brain.

async function weightOf(auto, key) {
  const rec = await auto.system.get(key)
  return rec ? { max: rec.maxWeight, w: rec.weight } : null
}

test('gated grants - a grant clamps until a qualified peer sees it', async function (t) {
  const g = await create(t)
  const m = await create(t, g.key)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: m.local.id, weight: 2 }))
  await g.append(encode({ msg: 'g-approves' }))
  await replicateAndSync(m, g)
  await m.append(encode({ msg: 'm-cites' }))

  await m.append(encode({ addWriter: b.local.id, weight: 3 }))
  await replicateAndSync(m, b)
  await b.append(encode({ msg: 'b-cites-the-clamp' }))
  await replicateAndSync(m, b)

  await m.append(encode({ msg: 'm-approves' }))
  await replicateAndSync(m, b)
  await b.append(encode({ msg: 'b-cites' }))
  await replicateAndSync(m, b)

  for (const [name, auto] of [
    ['m', m],
    ['b', b]
  ]) {
    const rec = await weightOf(auto, b.local.key)
    t.is(rec.max, 2, `${name}: capability clamped to the granter standing`)
    t.is(rec.w, 2, `${name}: citation resolves the clamped weight`)
    t.is(await auto.system.pendingPromotion(b.local.key), 3, `${name}: the surplus is pending`)
  }

  await replicateAndSync(g, m, b)
  await g.append(encode({ msg: 'g-approves-b' }))
  await replicateAndSync(g, m, b)
  await b.append(encode({ msg: 'b-cites-the-approval' }))
  await replicateAndSync(g, m, b)

  for (const [name, auto] of [
    ['g', g],
    ['m', m],
    ['b', b]
  ]) {
    const rec = await weightOf(auto, b.local.key)
    t.is(rec.max, 3, `${name}: a qualified peer approved the pending promotion internally`)
    t.is(rec.w, 3, `${name}: citation resolves the approved weight`)
    t.is(await auto.system.pendingPromotion(b.local.key), 0, `${name}: pending cleared`)
  }
})

test('gated grants - the approval op is citable like any grant', async function (t) {
  const g = await create(t)
  const m = await create(t, g.key)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: m.local.id, weight: 2 }))
  await replicateAndSync(g, m, b)
  await m.append(encode({ addWriter: b.local.id, weight: 3 }))
  await replicateAndSync(g, m, b)
  await g.append(encode({ msg: 'g-approves' }))
  await replicateAndSync(g, m, b)

  const approved = await b.system.grantHint(b.local.key)
  t.ok(approved && approved.weight === 3, 'the internal approval landed as the grant hint')
  t.ok(b4a.equals(approved.key, g.local.key), 'anchored at the qualified approver op')

  await b.append(encode({ msg: 'claim' }))
  await replicateAndSync(g, m, b)
  for (const [name, auto] of [
    ['g', g],
    ['m', m],
    ['b', b]
  ]) {
    const rec = await weightOf(auto, b.local.key)
    t.is(rec.w, 3, `${name}: witness citing the approval resolves everywhere`)
  }
})

test('gated grants - an ack racing removal of the acker converges', async function (t) {
  const g = await create(t)
  const a = await create(t, g.key)
  const d = await create(t, g.key)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: a.local.id, weight: 3 }))
  await g.append(encode({ addWriter: d.local.id, weight: 3 }))
  await g.append(encode({ addWriter: b.local.id, weight: 1 }))
  await g.append(encode({ msg: 'g-approves' }))
  await replicateAndSync(g, a, d, b)
  await a.append(encode({ msg: 'a-cites' }))
  await d.append(encode({ msg: 'd-cites' }))
  await replicateAndSync(g, a, d, b)

  await d.append(encode({ removeWriter: a.local.id }))
  await new Promise((resolve) => setTimeout(resolve, 5))
  await a.append(encode({ addWriter: b.local.id, weight: 3 }))
  await a.append(encode({ msg: 'a-approves' }))

  await replicateAndSync(a, b)
  await b.append(encode({ msg: 'claim' }))
  await replicateAndSync(a, b)

  await replicateAndSync(g, d)
  await replicateAndSync(g, a, d, b)
  await replicateAndSync(g, a, d, b)

  const orders = new Set()
  const peers0max = (await weightOf(a, b.local.key)).max
  for (const [name, auto] of [
    ['a', a],
    ['b', b],
    ['g', g],
    ['d', d]
  ]) {
    const rec = await weightOf(auto, b.local.key)
    t.is(rec.max, peers0max, `${name}: same verdict on every peer`)
    const nodes = await auto.replay()
    orders.add(
      nodes
        .map((n) => `${b4a.toString(n.key, 'hex').slice(0, 8)}:${n.length}:w${n.weight}`)
        .join(' ')
    )
  }
  t.is(orders.size, 1, 'identical replay on all four peers')
})

test('gated grants - weight above the genesis root cannot be minted', async function (t) {
  const g = await create(t)
  const x = await create(t, g.key)
  const y = await create(t, g.key)

  await g.append(encode({ addWriter: x.local.id, weight: 3 }))
  await g.append(encode({ msg: 'g-approves' }))
  await replicateAndSync(g, x, y)
  await x.append(encode({ msg: 'x-cites' }))
  await replicateAndSync(g, x, y)

  await x.append(encode({ addWriter: y.local.id, weight: 5 }))
  await replicateAndSync(g, x, y)
  await x.append(encode({ msg: 'x-approves' }))
  await replicateAndSync(g, x, y)
  await y.append(encode({ msg: 'y-cites' }))
  await replicateAndSync(g, x, y)

  for (const [name, auto] of [
    ['g', g],
    ['x', x],
    ['y', y]
  ]) {
    const rec = await weightOf(auto, y.local.key)
    t.is(rec.max, 3, `${name}: ceiling is the root standing, no minting above it`)
    t.is(rec.w, 3, `${name}: resolution respects the ceiling`)
  }
})

// approvals are collected at APPEND time, never stamped at flush: the local
// apply pass consumes the pending node object before flush encodes it, so a
// flush-time field would be applied by every remote but never by the
// approver itself - this test pins the approver/remote agreement that
// property guarantees, and that the wire field is where the entry says it is
test('gated grants - the approver indexes its own approval like every remote', async function (t) {
  const encoding = require('../lib/encoding.js')
  const g = await create(t)
  const m = await create(t, g.key)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: m.local.id, weight: 2 }))
  await replicateAndSync(g, m, b)
  await m.append(encode({ addWriter: b.local.id, weight: 3 }))
  await replicateAndSync(g, m, b)

  await g.append(encode({ msg: 'carrier' }))
  await replicateAndSync(g, m, b)

  const approval = await g.system.grantHint(b.local.key)
  t.ok(approval && approval.weight === 3, 'approval landed')
  t.ok(b4a.equals(approval.key, g.local.key), 'authored by the qualified peer')

  const node = encoding.decodeOplog(await g.local.get(approval.length - 1))
  const entry = node.approvals.find((a) => b4a.equals(a.key, b.local.key))
  t.ok(entry, 'the entry coordinate carries the wire field for the proposed writer')
  t.is(entry.weight, 3, 'at the approved weight')

  for (const [name, auto] of [
    ['g', g],
    ['m', m],
    ['b', b]
  ]) {
    const rec = await auto.system.get(b.local.key)
    t.is(rec.maxWeight, 3, `${name}: approver and remotes agree on the approved state`)
    t.is(await auto.system.pendingPromotion(b.local.key), 0, `${name}: pending cleared everywhere`)
  }
})
test('gated grants - the hint stays one entry per writer across grants', async function (t) {
  const g = await create(t)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: b.local.id, weight: 2 }))
  await g.append(encode({ msg: 'g-approves' }))
  await replicateAndSync(g, b)
  const first = await g.system.grantHint(b.local.key)
  t.is(first.weight, 2, 'anchored at 2')

  await g.append(encode({ addWriter: b.local.id, weight: 3 }))
  await g.append(encode({ msg: 'g-approves-again' }))
  await replicateAndSync(g, b)

  await b.append(encode({ msg: 'claim' }))
  await replicateAndSync(g, b)

  for (const [name, auto] of [
    ['g', g],
    ['b', b]
  ]) {
    const rec = await weightOf(auto, b.local.key)
    t.is(rec.w, 3, `${name}: resolution followed the strongest anchor`)
    const hint = await auto.system.grantHint(b.local.key)
    t.is(hint.weight, 3, `${name}: single hint entry, strongest wins`)
  }
})

test('gated grants - hint and pending prune on removal', async function (t) {
  const g = await create(t)
  const m = await create(t, g.key)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: m.local.id, weight: 2 }))
  await replicateAndSync(g, m, b)
  await m.append(encode({ addWriter: b.local.id, weight: 5 }))
  await replicateAndSync(g, m, b)
  await g.append(encode({ msg: 'g-approves' }))
  await replicateAndSync(g, m, b)

  t.ok(await g.system.grantHint(b.local.key), 'hint live before removal')
  t.is(await g.system.pendingPromotion(b.local.key), 5, 'pending live before removal')

  await g.append(encode({ removeWriter: b.local.id }))
  await replicateAndSync(g, m, b)

  for (const [name, auto] of [
    ['g', g],
    ['m', m]
  ]) {
    t.is(await auto.system.grantHint(b.local.key), null, `${name}: hint pruned on removal`)
    t.is(await auto.system.pendingPromotion(b.local.key), 0, `${name}: pending pruned on removal`)
  }
})

test('gated grants - an unfulfillable pending promotion persists and is listable', async function (t) {
  const g = await create(t)
  const m = await create(t, g.key)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: m.local.id, weight: 2 }))
  await g.append(encode({ msg: 'g-approves-m' }))
  await replicateAndSync(g, m, b)
  await m.append(encode({ addWriter: b.local.id, weight: 5 }))
  await replicateAndSync(g, m, b)
  await replicateAndSync(g, m, b)

  for (const [name, auto] of [
    ['g', g],
    ['m', m],
    ['b', b]
  ]) {
    t.is(
      await auto.system.pendingPromotion(b.local.key),
      5,
      `${name}: nobody stands at 5, the request outlives every approval pass`
    )
  }

  const listed = []
  for await (const entry of g.system.listPendingPromotions()) listed.push(entry)
  t.is(listed.length, 1, 'one pending promotion listed')
  t.ok(b4a.equals(listed[0].key, b.local.key), 'listed for the proposed writer')
  t.is(listed[0].weight, 5, 'listed at the requested weight')
})

test('gated grants - pending promotions are visible from a fast-forwarded boot snapshot', async function (t) {
  const g = await create(t, {
    mostRecentTrusted: () => ({ key: g.local.key, length: g.local.length })
  })
  const m = await create(t, g.key)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: m.local.id, weight: 2 }))
  await replicateAndSync(g, m, b)
  await m.append(encode({ addWriter: b.local.id, weight: 5 }))
  await replicateAndSync(g, m, b)

  for (let i = 0; i < 40; i++) await g.append(encode({ value: 'filler' + i }))

  const observer = await create(t, g.key, {
    isTrusted: () => true,
    fastForward: {
      boot: {
        head: { key: g.local.key, length: g.local.length }
      }
    }
  })

  const done = replicate(g, observer)
  await new Promise((resolve) => observer.once('move-to', resolve))
  await sync(g, observer)
  await done()

  t.is(
    await observer.system.pendingPromotion(b.local.key),
    5,
    'pending visible from state alone - no oplog replay needed to know who to approve'
  )
  const listed = []
  for await (const entry of observer.system.listPendingPromotions()) listed.push(entry)
  t.is(listed.length, 1, 'listable for post-fast-forward granting')
})

test('gated grants - a removed approver anchor stays verifiable', async function (t) {
  const g = await create(t)
  const a = await create(t, g.key)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: a.local.id, weight: 3 }))
  await g.append(encode({ msg: 'g-approves-a' }))
  await replicateAndSync(g, a, b)
  await a.append(encode({ msg: 'a-cites' }))
  await replicateAndSync(g, a, b)

  await a.append(encode({ addWriter: b.local.id, weight: 3 }))
  await a.append(encode({ msg: 'a-approves-b' }))
  await replicateAndSync(g, a, b)

  const hint = await b.system.grantHint(b.local.key)
  t.ok(b4a.equals(hint.key, a.local.key), 'anchored by a')

  await g.append(encode({ removeWriter: a.local.id }))
  await replicateAndSync(g, a, b)

  await b.append(encode({ msg: 'claim' }))
  await replicateAndSync(g, b)

  for (const [name, auto] of [
    ['g', g],
    ['b', b]
  ]) {
    const rec = await auto.system.get(b.local.key)
    t.is(rec.weight, 3, `${name}: citation through the removed approver chain verifies`)
  }
})

// a removal racing the anchor does NOT doom a referenced claim: the citation
// is a hard dep, so the anchor gains referrals and applies past the removal
// length - the hammer stops unreferenced future work, not cited history
test('gated grants - a claim citing an anchor that raced the removal still lands', async function (t) {
  const g = await create(t)
  const a = await create(t, g.key)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: a.local.id, weight: 3 }))
  await g.append(encode({ addWriter: b.local.id, weight: 1 }))
  await g.append(encode({ msg: 'g-approves' }))
  await replicateAndSync(g, a, b)
  await a.append(encode({ msg: 'a-cites' }))
  await replicateAndSync(g, a, b)
  await b.append(encode({ msg: 'b-cites' }))
  await replicateAndSync(g, a, b)

  await a.append(encode({ addWriter: b.local.id, weight: 3 }))
  await a.append(encode({ msg: 'a-approves-b' }))
  await replicateAndSync(a, b)
  await b.append(encode({ msg: 'doomed claim' }))
  await replicateAndSync(a, b)

  await g.append(encode({ removeWriter: a.local.id }))
  await replicateAndSync(g, a, b)
  await replicateAndSync(g, a, b)

  const orders = new Set()
  for (const [name, auto] of [
    ['g', g],
    ['a', a],
    ['b', b]
  ]) {
    const rec = await auto.system.get(b.local.key)
    t.is(rec.weight, 3, `${name}: the referenced anchor applied past the removal`)
    const nodes = await auto.replay()
    orders.add(nodes.map((n) => `${b4a.toString(n.key, 'hex').slice(0, 8)}:${n.length}`).join(' '))
  }
  t.is(orders.size, 1, 'every peer converges on the same order')
})

// The O(1)-per-tier property: a request that only a stronger peer can finish
// must stop soliciting the tier that already answered. digest[w - 1] going to
// zero is what tells every other peer at standing w that its tier is done -
// otherwise 100 weight-1 writers each offer their own approval while the
// request waits on an offline weight-2 writer.
test('gated grants - a tier goes quiet once one peer at that standing answers', async function (t) {
  const g = await create(t, { bootstrapWeight: 3 })
  const m = await create(t, g.key)
  const n = await create(t, g.key)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: m.local.id, weight: 1 }))
  await g.append(encode({ addWriter: n.local.id, weight: 1 }))
  await g.append(encode({ msg: 'g-approves' }))
  await replicateAndSync(g, m, n, b)
  await m.append(encode({ msg: 'm-cites' }))
  await n.append(encode({ msg: 'n-cites' }))
  await replicateAndSync(g, m, n, b)

  // b wants 2, but only m and n are online and both stand at 1
  await m.append(encode({ addWriter: b.local.id, weight: 2 }))
  await m.append(encode({ msg: 'm-approves' }))
  await replicateAndSync(m, n, b)

  const pending = await m.system.pendingPromotion(b.local.key)
  t.is(pending, 2, 'the weight-2 request is still outstanding')

  const hint = await m.system.grantHint(b.local.key)
  t.is(hint.weight, 1, 'a standing-1 peer anchored the part it could')

  for (const [name, auto] of [
    ['m', m],
    ['n', n]
  ]) {
    const digest = auto.system.promotions.digest
    t.absent(digest[0], `${name}: tier 1 is false - nothing left for standing 1`)
    t.ok(digest[1], `${name}: tier 2 still open for someone stronger`)
  }

  // n must not add a second approval at its own standing. approvals ride the
  // writer's own node now, so this reads the node rather than counting them
  const encoding = require('../lib/encoding.js')
  const before = n.local.length
  await n.append(encode({ msg: 'unrelated' }))
  await replicateAndSync(m, n, b)
  t.is(n.local.length, before + 1, 'n appended only its own message')

  const carried = encoding.decodeOplog(await n.local.get(before))
  t.absent(
    carried.approvals && carried.approvals.some((a) => b4a.equals(a.key, b.local.key)),
    'n carried no approval for b - its tier already answered'
  )

  // and the stronger peer can still finish it
  await replicateAndSync(g, m, n, b)
  await g.append(encode({ msg: 'g-finishes' }))
  await replicateAndSync(g, m, n, b)
  t.is(await g.system.pendingPromotion(b.local.key), 0, 'genesis finished the request')
  t.is((await g.system.grantHint(b.local.key)).weight, 2, 'anchored at the full weight')

  // the approval that satisfied the request cleared the entry, so no tier has
  // anything left to advertise
  t.absent(
    g.system.promotions.digest.some((flag) => flag),
    'every tier is quiet once the index is empty'
  )
})

test('gated grants - a rejected approval preparation is collected again by a later write', async function (t) {
  const g = await create(t)
  const m = await create(t, g.key)
  const b = await create(t, g.key)
  const u = await create(t, g.key)
  const x = await create(t, g.key)

  // g registers the peers and approves their grants in its next node, then
  // each peer cites its grant so its resolved weight is its standing
  await g.append(encode({ addWriter: m.local.id, weight: 2 }))
  await g.append(encode({ addWriter: u.local.id, weight: 3 }))
  await g.append(encode({ addWriter: x.local.id, weight: 1 }))
  await g.append(encode({ msg: 'g-approves' }))
  await replicateAndSync(g, m, b, u, x)

  await m.append(encode({ msg: 'm-cites' }))
  await u.append(encode({ msg: 'u-cites' }))
  await x.append(encode({ msg: 'x-cites' }))
  await replicateAndSync(g, m, b, u, x)

  // m stands at 2, so its promotion request for b at 3 stays pending. Keep g
  // and x out of it: g re-adds u later, and an approver standing at 3 would
  // otherwise settle the request itself
  await m.append(encode({ addWriter: b.local.id, weight: 3 }))
  await replicateAndSync(m, b, u)

  t.is(await u.system.pendingPromotion(b.local.key), 3, 'u has a promotion request to serve')
  t.ok(u.writable, 'u can approve')
  const start = u.local.length

  // hold u's first preparation after it collected the approval but before it
  // enqueued, then remove u: the post-prepare writable check rejects the batch
  // while the approval exists only in memory
  const collect = u._collectApprovals
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let armed = true

  u._collectApprovals = async function (...args) {
    const result = await collect.apply(this, args)
    const approvals = Array.isArray(result) ? result : result && result.approvals
    if (armed && approvals && approvals.length > 0) {
      armed = false
      entered.resolve()
      await release.promise
    }
    return result
  }

  const rejected = u.append(encode({ value: 'unsent' })).then(
    () => null,
    (err) => err
  )

  try {
    await within(entered.promise)

    // x removes u, and g learns the removal while it still has no knowledge of
    // the promotion request - so its later re-add cannot settle it
    await x.append(encode({ removeWriter: u.local.id }))
    await replicateAndSync(x, g)
    await replicateAndSync(x, u)
    t.absent(u.writable, 'u was removed while preparing')
    t.is(await g.system.pendingPromotion(b.local.key), 0, 'g does not know the request yet')

    release.resolve()
    const err = await within(rejected)
    t.ok(err && /not writable/i.test(err.message), 'the preparation was rejected before enqueue')
    t.is(u.local.length, start, 'no node was enqueued or persisted')
    t.ok(
      u._approvalCheck || u.system.promotions.changed,
      'the discarded scan hints were given back'
    )
  } finally {
    release.resolve()
    u._collectApprovals = collect
  }

  // g brings u back: the later write has to collect the approval again
  await g.append(encode({ addWriter: u.local.id, weight: 3 }))
  await replicateAndSync(g, u)
  t.ok(u.writable, 'u is writable again')

  await u.append(encode({ value: 'carried' }))
  await replicateAndSync(g, m, b, u, x)

  // inspect the oplog u emitted, not the private sent-approval cache
  const last = encoding.decodeOplog(await u.local.get(u.local.length - 1))
  const approval = last.approvals && last.approvals.find((a) => b4a.equals(a.key, b.local.key))

  t.ok(approval, 'the later write carries the approval on the wire')
  t.is(approval && approval.weight, 3, 'at the requested weight')

  for (const [name, auto] of [
    ['u', u],
    ['g', g]
  ]) {
    const rec = await auto.system.get(b.local.key)
    t.is(rec.maxWeight, 3, `${name}: the processed promotion granted weight 3`)
    t.is(await auto.system.pendingPromotion(b.local.key), 0, `${name}: the request is settled`)
  }
})

test('gated grants - a rescan raised while the standing is read survives the scan', async function (t) {
  const g = await create(t)
  const m = await create(t, g.key)
  const b = await create(t, g.key)
  const u = await create(t, g.key)

  await g.append(encode({ addWriter: m.local.id, weight: 2 }))
  await g.append(encode({ addWriter: u.local.id, weight: 3 }))
  await g.append(encode({ msg: 'g-approves' }))
  await replicateAndSync(g, m, b, u)

  await m.append(encode({ msg: 'm-cites' }))
  await u.append(encode({ msg: 'u-cites' }))
  await replicateAndSync(g, m, b, u)

  // m stands at 2, so its weight-3 request for b waits for a standing-3 peer
  await m.append(encode({ addWriter: b.local.id, weight: 3 }))
  await replicateAndSync(m, b, u)
  t.is(await u.system.pendingPromotion(b.local.key), 3, 'u has a promotion request to serve')

  // hold the scan right after its standing read, and raise a new rescan there:
  // the scan must not consume a hint it never took
  const standing = u._standing
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let armed = true

  u._standing = async function (...args) {
    const value = await standing.apply(this, args)
    if (armed) {
      armed = false
      u._requestApprovalCheck()
      entered.resolve()
      await release.promise
    }
    return value
  }

  // observe a rejection immediately, so a real error is not left pending on
  // the gate and then swallowed by the release below
  const appending = u.append(encode({ value: 'carried' })).then(
    () => null,
    (err) => err
  )

  try {
    await within(entered.promise)
    release.resolve()

    const err = await within(appending)
    t.absent(err, 'the append was not rejected while the rescan was held')
  } finally {
    release.resolve()
    u._standing = standing
  }

  const last = encoding.decodeOplog(await u.local.get(u.local.length - 1))
  const approval = last.approvals && last.approvals.find((a) => b4a.equals(a.key, b.local.key))
  t.ok(approval, 'the scan still sent the approval it collected')
  t.ok(u._approvalCheck, 'the concurrently raised rescan was not consumed')
})
