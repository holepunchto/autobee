const test = require('brittle')
const b4a = require('b4a')
const { create, replicateAndSync, encode } = require('./helpers')
const { verifyProof } = require('../lib/witness.js')
const { decodeOplog } = require('../lib/encoding.js')

async function forceWitness(auto, value, witness) {
  const links = auto.system.getLinks(auto.local.key)
  const ts = Math.max(auto._now(), auto.system.timestamp)
  const ref = witness
  auto.writers.appendLocal(encode(value), ts, { start: 0, end: 0 }, links, false, ref)
  await auto._bump()
}

function nodesOf(replay, key) {
  return replay.filter((n) => b4a.equals(n.key, key))
}

test('witness - grant-linked elevation works end to end', async function (t) {
  const a = await create(t)
  const b = await create(t, a.key)
  const c = await create(t, a.key)

  await a.append(encode({ addWriter: b.local.id, weight: 2 }))
  await replicateAndSync(a, b, c)
  t.ok(b.writable, 'b writable')

  await a.append(encode({ msg: 'a-approves' }))
  await replicateAndSync(a, b, c)

  await b.append(encode({ msg: 'from b' }))
  await replicateAndSync(a, b, c)

  for (const [name, auto] of [
    ['a', a],
    ['b', b],
    ['c', c]
  ]) {
    const mine = nodesOf(await auto.replay(), b.local.key)
    t.is(mine.length, 1, `${name}: b has one node`)
    t.is(mine[0].weight, 2, `${name}: elevated to 2`)
    t.ok(mine[0].witness, `${name}: carries a witness`)
  }
})

test('witness - elevation survives removal of the granter', async function (t) {
  const a = await create(t)
  const b = await create(t, a.key)
  const c = await create(t, a.key)

  await a.append(encode({ addWriter: c.local.id, weight: 2 }))
  await a.append(encode({ addWriter: b.local.id, weight: 2 }))
  await replicateAndSync(a, b, c)

  await a.append(encode({ msg: 'a-approves' }))
  await replicateAndSync(a, b, c)

  await b.append(encode({ msg: 'from b' }))
  await replicateAndSync(a, b, c)

  await c.append(encode({ removeWriter: a.local.id }))
  await replicateAndSync(b, c)

  await b.append(encode({ msg: 'from b again' }))
  await replicateAndSync(b, c)

  for (const [name, auto] of [
    ['b', b],
    ['c', c]
  ]) {
    const mine = nodesOf(await auto.replay(), b.local.key)
    t.is(mine.length, 2, `${name}: b has two nodes`)
    t.is(mine[0].weight, 2, `${name}: first node still 2`)
    t.is(mine[1].weight, 2, `${name}: post-removal node still 2`)
  }
})

test('witness - either of two concurrent equal grants justifies a claim', async function (t) {
  const a = await create(t)
  const b = await create(t, a.key)
  const c = await create(t, a.key)

  await a.append(encode({ addWriter: c.local.id, weight: 2 }))
  await a.append(encode({ msg: 'a-approves-c' }))
  await replicateAndSync(a, b, c)
  await c.append(encode({ msg: 'c-cites' }))
  await replicateAndSync(a, b, c)

  await a.append(encode({ addWriter: b.local.id, weight: 2 }))
  await c.append(encode({ addWriter: b.local.id, weight: 2 }))
  await replicateAndSync(a, b, c)

  await a.append(encode({ msg: 'a-approves-b' }))
  await replicateAndSync(a, b, c)

  await b.append(encode({ msg: 'from b' }))
  await replicateAndSync(a, b, c)

  for (const [name, auto] of [
    ['a', a],
    ['b', b],
    ['c', c]
  ]) {
    const hint = await auto.system.grantHint(b.local.key)
    t.is(hint.weight, 2, `${name}: an anchor covers the concurrent grants`)
    const mine = nodesOf(await auto.replay(), b.local.key)
    t.is(mine[mine.length - 1].weight, 2, `${name}: elevated to 2`)
  }
})

test('witness - claim above the cited grant floors on every peer', async function (t) {
  const a = await create(t)
  const b = await create(t, a.key)
  const c = await create(t, a.key)

  await a.append(encode({ addWriter: b.local.id, weight: 1 }))
  await a.append(encode({ addWriter: c.local.id, weight: 2 }))
  await replicateAndSync(a, b, c)

  const grant = await b.system.grantHint(b.local.key)
  t.is(grant.weight, 1, 'b was granted 1')

  await forceWitness(
    b,
    { msg: 'inflated' },
    {
      weight: 3,
      link: { key: grant.key, length: grant.length }
    }
  )
  await replicateAndSync(a, b, c)

  await b.append(encode({ msg: 'honest' }))
  await replicateAndSync(a, b, c)

  for (const [name, auto] of [
    ['a', a],
    ['b', b],
    ['c', c]
  ]) {
    const mine = nodesOf(await auto.replay(), b.local.key)
    t.is(mine.length, 2, `${name}: b has two nodes`)
    t.is(mine[0].weight, 0, `${name}: inflated claim floored at prev standing, not 3`)
    t.is(mine[1].weight, 1, `${name}: honest claim still elevates to the real grant`)
  }
})

test('witness - naked link (not a grant) floors on every peer', async function (t) {
  const a = await create(t)
  const b = await create(t, a.key)
  const c = await create(t, a.key)

  await a.append(encode({ addWriter: b.local.id, weight: 1 }))
  await a.append(encode({ addWriter: c.local.id, weight: 2 }))
  await replicateAndSync(a, b, c)

  await c.append(encode({ msg: 'just a message' }))
  await replicateAndSync(a, b, c)

  const cInfo = await b.system.get(c.local.key)
  const link = { key: c.local.key, length: cInfo.length }

  await forceWitness(b, { msg: 'naked' }, { weight: 2, link })
  await replicateAndSync(a, b, c)

  await b.append(encode({ msg: 'honest' }))
  await replicateAndSync(a, b, c)

  for (const [name, auto] of [
    ['a', a],
    ['b', b],
    ['c', c]
  ]) {
    const mine = nodesOf(await auto.replay(), b.local.key)
    t.is(mine[0].weight, 0, `${name}: floored, no elevation from a non-grant`)
    t.is(mine[1].weight, 1, `${name}: honest claim still elevates`)
  }
})

test('witness - a grant to another writer does not justify our claim', async function (t) {
  const a = await create(t)
  const b = await create(t, a.key)
  const c = await create(t, a.key)

  await a.append(encode({ addWriter: b.local.id, weight: 1 }))
  await a.append(encode({ addWriter: c.local.id, weight: 3 }))
  await replicateAndSync(a, b, c)

  await a.append(encode({ msg: 'a-approves' }))
  await replicateAndSync(a, b, c)

  const cGrant = await b.system.grantHint(c.local.key)
  t.is(cGrant.weight, 3, 'c was granted 3')

  await forceWitness(
    b,
    { msg: 'stolen' },
    {
      weight: 3,
      link: { key: cGrant.key, length: cGrant.length }
    }
  )
  await replicateAndSync(a, b, c)

  await b.append(encode({ msg: 'honest' }))
  await replicateAndSync(a, b, c)

  for (const [name, auto] of [
    ['a', a],
    ['b', b],
    ['c', c]
  ]) {
    const mine = nodesOf(await auto.replay(), b.local.key)
    t.is(mine[0].weight, 0, `${name}: floored at b's own grant`)
    t.is(mine[1].weight, 1, `${name}: honest claim still elevates`)
  }
})

// only knows the bootstrap, reads blocks from a peer's store
function blind(auto, from, system = { get: () => null }) {
  return {
    key: auto.key,
    bootstrapWeight: auto.bootstrapWeight,
    system,
    openCore: (key) => from.openCore(key)
  }
}

async function chained(t) {
  const a = await create(t)
  const b = await create(t, a.key)
  const c = await create(t, a.key)
  const light = await create(t, a.key)

  const weight = a.bootstrapWeight

  await a.append(encode({ addWriter: b.local.id, weight }))
  await a.append(encode({ msg: 'a-approves' }))
  await replicateAndSync(a, b)

  await b.append(encode({ msg: 'from b' }))
  await b.append(encode({ addWriter: c.local.id, weight }))
  await b.append(encode({ addWriter: light.local.id, weight: 1 }))
  await b.append(encode({ msg: 'b-approves' }))
  await replicateAndSync(b, c, light)

  await c.append(encode({ msg: 'from c' }))
  await light.append(encode({ msg: 'from light' }))
  await replicateAndSync(b, c, light)

  return { a, b, c, light, weight }
}

test('weight proof - describes the approvals back to the bootstrap', async function (t) {
  const { a, b, c, light, weight } = await chained(t)

  t.alike(await a.weightProof(), [], 'the bootstrap needs no approval')

  const chain = await c.weightProof()

  t.is(chain.length, 2)
  t.alike(chain[0].key, b.local.key, 'approved by b')
  t.alike(chain[1].key, a.local.key, 'which the bootstrap approved')
  t.alike(await b.weightProof(c.local.key), chain, 'every peer describes the same chain')
  t.alike(await c.weightProof(b.local.key), chain.slice(1))

  let subject = c.local.key
  for (const { key, length } of chain) {
    const core = c.openCore(key)
    const block = decodeOplog(await core.get(length - 1))
    await core.close()

    const entry = block.approvals.find((e) => b4a.equals(e.key, subject))
    t.ok(entry && entry.weight >= weight, 'the block carries the approval')
    subject = key
  }

  t.is((await light.weightProof()).length, 2, 'a lighter writer has a chain of its own')
  t.is(await light.weightProof(light.local.key, { weight }), null, 'but not for more weight')
  t.is(await c.weightProof(c.local.key, { weight: weight + 1 }), null)
  t.is(await c.weightProof(b4a.alloc(32, 1)), null, 'nor has an unknown writer')
})

test('weight proof - verified by a peer that only knows the bootstrap', async function (t) {
  const { a, b, c, light, weight } = await chained(t)

  const chain = await c.weightProof()
  const verifier = blind(a, c)

  t.ok(await verifyProof(verifier, c.local.key, weight, chain), 'two hops')
  t.ok(await verifyProof(verifier, c.local.key, 1, chain), 'and any weight below')
  t.ok(await verifyProof(verifier, b.local.key, weight, chain.slice(1)), 'one hop')
  t.ok(await verifyProof(verifier, a.local.key, weight, []), 'the bootstrap needs no chain')

  const lighter = await light.weightProof()
  t.ok(await verifyProof(verifier, light.local.key, 1, lighter))
  t.absent(await verifyProof(verifier, light.local.key, weight, lighter), 'not above the approval')

  t.absent(await verifyProof(verifier, c.local.key, weight + 1, chain), 'nor above the bootstrap')
  t.absent(await verifyProof(verifier, c.local.key, weight, []), 'nothing without a chain')
  t.absent(await verifyProof(verifier, c.local.key, weight, chain.slice(0, 1)), 'cut short')
  t.absent(await verifyProof(verifier, c.local.key, weight, chain.slice().reverse()), 'reversed')
  t.absent(await verifyProof(verifier, c.local.key, weight, chain.slice(1)), 'another writer')
  t.absent(await verifyProof(verifier, b4a.alloc(32, 1), weight, chain))

  const moved = [{ key: chain[0].key, length: chain[0].length - 1 }, chain[1]]
  t.absent(await verifyProof(verifier, c.local.key, weight, moved), 'a block approving nothing')

  const empty = await create(t, a.key)
  t.absent(await verifyProof(blind(a, empty), c.local.key, weight, chain, { wait: false }))
})

test('weight proof - counts from a writer the verifier already knows', async function (t) {
  const { a, b, c, weight } = await chained(t)

  const chain = await c.weightProof()

  t.ok(await b.verifyWeightProof(c.local.key, weight, chain))
  t.ok(await b.verifyWeightProof(c.local.key, weight, []), 'known in our own order')

  t.is(await a.system.get(c.local.key), null)

  const done = replicateBlocks(a, c)
  t.ok(await a.verifyWeightProof(c.local.key, weight, chain.slice(0, 1)), 'a knows b')
  t.absent(await a.verifyWeightProof(c.local.key, weight, []), 'but the hop is needed')
  await done()

  await c.append(encode({ removeWriter: b.local.id }))
  t.absent(await c.verifyWeightProof(b.local.key, weight, chain.slice(1)), 'removed in our order')
})

test('weight proof - an approval outlives the removal of its approver', async function (t) {
  const { a, b, c, weight } = await chained(t)

  const before = await c.weightProof()

  await c.append(encode({ removeWriter: b.local.id }))

  const late = await create(t, a.key)
  await b.append(encode({ addWriter: late.local.id, weight }))
  await b.append(encode({ msg: 'b-approves' }))

  const after = await b.weightProof(late.local.key, { weight })
  t.is(after.length, 2)

  const system = { get: (key) => (b4a.equals(key, b.local.key) ? c.system.get(key) : null) }
  const verifier = blind(a, c, system)

  const done = replicateBlocks(b, c)
  t.ok(await verifyProof(verifier, c.local.key, weight, before), 'approved before the removal')
  t.ok(await verifyProof(verifier, late.local.key, weight, after), 'and after it')
  await done()
})

function replicateBlocks(a, b) {
  const s1 = a.store.replicate(true)
  const s2 = b.store.replicate(false)
  s1.pipe(s2).pipe(s1)

  return () =>
    new Promise((resolve) => {
      s1.once('close', resolve)
      s1.destroy()
      s2.destroy()
    })
}
