const test = require('brittle')
const b4a = require('b4a')
const uncaughts = require('uncaughts')
const {
  create,
  replicate,
  replicateAndSync,
  encode,
  decode,
  same,
  waitFor,
  dump,
  apply
} = require('./helpers')

test('batch - single writer multi-value append', async function (t) {
  const auto1 = await create(t)

  await auto1.append([
    encode({ msg: 'first' }),
    encode({ msg: 'second' }),
    encode({ msg: 'third' })
  ])

  const node = await auto1.bee.get(b4a.from('latest'))
  t.ok(node, 'latest exists')
  t.alike(decode(node.value), { msg: 'third' }, 'latest is the last value in the batch')
})

test('batch - multi-value append syncs to second peer', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  await auto1.append([
    encode({ msg: 'batch-1' }),
    encode({ msg: 'batch-2' }),
    encode({ msg: 'batch-3' })
  ])

  await replicateAndSync(auto1, auto2)

  t.ok(await same(auto1, auto2), 'peers converge after multi-value append')
})

test('batch - both writers do multi-value appends concurrently', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  await auto1.append([encode({ msg: 'a1' }), encode({ msg: 'a2' })])

  await auto2.append([encode({ msg: 'b1' }), encode({ msg: 'b2' })])

  await replicateAndSync(auto1, auto2)

  t.ok(await same(auto1, auto2), 'peers converge after concurrent multi-value appends')
})

test('batch - multi-value append followed by concurrent writes', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  // auto1 does a batch append
  await auto1.append([
    encode({ msg: 'batch-a1' }),
    encode({ msg: 'batch-a2' }),
    encode({ msg: 'batch-a3' })
  ])

  // auto2 does a single append concurrently
  await auto2.append(encode({ msg: 'single-b1' }))

  await replicateAndSync(auto1, auto2)

  t.ok(await same(auto1, auto2), 'peers converge after batch then concurrent write')
})

test('batch - multiple rounds of multi-value appends', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  for (let round = 0; round < 3; round++) {
    await auto1.append([
      encode({ round, from: 'auto1', idx: 0 }),
      encode({ round, from: 'auto1', idx: 1 })
    ])

    await auto2.append([
      encode({ round, from: 'auto2', idx: 0 }),
      encode({ round, from: 'auto2', idx: 1 })
    ])

    await replicateAndSync(auto1, auto2)
    t.ok(await same(auto1, auto2), 'peers converge after round ' + round)
  }
})

test('batch - three writers with multi-value appends', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await auto1.append(encode({ addWriter: auto3.local.id }))
  await replicateAndSync(auto1, auto2, auto3)

  await auto1.append([encode({ msg: 'a1' }), encode({ msg: 'a2' })])
  await auto2.append([encode({ msg: 'b1' }), encode({ msg: 'b2' })])
  await auto3.append([encode({ msg: 'c1' }), encode({ msg: 'c2' })])

  await replicateAndSync(auto1, auto2, auto3)

  t.ok(await same(auto1, auto2, auto3), 'three peers converge with multi-value appends')
})

test('batch - batch followed by single write then batch', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  await auto1.append([encode({ msg: 'b1-a' }), encode({ msg: 'b1-b' })])
  await auto1.append(encode({ msg: 'single' }))
  await auto1.append([encode({ msg: 'b2-a' }), encode({ msg: 'b2-b' })])

  // auto2 writes concurrently
  await auto2.append([encode({ msg: 'b3-a' }), encode({ msg: 'b3-b' }), encode({ msg: 'b3-c' })])

  await replicateAndSync(auto1, auto2)

  t.ok(await same(auto1, auto2), 'peers converge with interleaved batch and single writes')
})

test('batch - three writers mixed batch sizes staggered sync', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await auto1.append(encode({ addWriter: auto3.local.id }))
  await replicateAndSync(auto1, auto2, auto3)

  // Different batch sizes from each writer
  await auto1.append([encode({ msg: 'a1' })])
  await auto2.append([encode({ msg: 'b1' }), encode({ msg: 'b2' }), encode({ msg: 'b3' })])
  await auto3.append([encode({ msg: 'c1' }), encode({ msg: 'c2' })])

  // Staggered sync: 1↔2 first
  await replicateAndSync(auto1, auto2)

  // More writes while auto3 is disconnected
  await auto1.append([encode({ msg: 'a2' }), encode({ msg: 'a3' })])
  await auto2.append(encode({ msg: 'b4' }))

  // Now sync auto3 — forces undo/redo with mixed batch sizes
  await replicateAndSync(auto1, auto3)
  await replicateAndSync(auto1, auto2, auto3)

  t.ok(
    await same(auto1, auto2, auto3),
    'three peers converge with mixed batch sizes and staggered sync'
  )
})

test('batch - addWriter during multi-value batch sequence', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  // auto1 does a batch, then adds auto3, then another batch
  await auto1.append([encode({ msg: 'before-add-1' }), encode({ msg: 'before-add-2' })])
  await auto1.append(encode({ addWriter: auto3.local.id }))
  await auto1.append([encode({ msg: 'after-add-1' }), encode({ msg: 'after-add-2' })])

  // auto2 writes a batch concurrently
  await auto2.append([encode({ msg: 'auto2-1' }), encode({ msg: 'auto2-2' })])

  await replicateAndSync(auto1, auto2, auto3)

  t.ok(auto3.writable, 'auto3 is writable')
  t.ok(await same(auto1, auto2, auto3), 'all peers converge after addWriter mid-batch-sequence')
})

test('batch - concurrent batches from 4 writers with chain sync', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key)
  const auto4 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await auto1.append(encode({ addWriter: auto3.local.id }))
  await auto1.append(encode({ addWriter: auto4.local.id }))
  await replicateAndSync(auto1, auto2, auto3, auto4)

  // All four write batches concurrently
  await auto1.append([encode({ msg: 'a1' }), encode({ msg: 'a2' })])
  await auto2.append([encode({ msg: 'b1' }), encode({ msg: 'b2' }), encode({ msg: 'b3' })])
  await auto3.append([encode({ msg: 'c1' })])
  await auto4.append([encode({ msg: 'd1' }), encode({ msg: 'd2' })])

  // Chain sync: 1↔2, 2↔3, 3↔4, 4↔1
  await replicateAndSync(auto1, auto2)
  await replicateAndSync(auto2, auto3)
  await replicateAndSync(auto3, auto4)
  await replicateAndSync(auto4, auto1)

  // Final full sync
  await replicateAndSync(auto1, auto2, auto3, auto4)

  t.ok(await same(auto1, auto2, auto3, auto4), 'four peers converge after chain sync with batches')
})

test('batch - rapid small batches without sync then big sync', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  // Many small batches from both writers without syncing
  for (let i = 0; i < 5; i++) {
    await auto1.append([
      encode({ from: 'a', round: i, idx: 0 }),
      encode({ from: 'a', round: i, idx: 1 })
    ])
    await auto2.append([
      encode({ from: 'b', round: i, idx: 0 }),
      encode({ from: 'b', round: i, idx: 1 })
    ])
  }

  // Single big sync
  await replicateAndSync(auto1, auto2)

  t.ok(await same(auto1, auto2), 'peers converge after many unsynchronized small batches')
})

test('batch - batch with causal links across writers', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  // auto1 writes a batch
  await auto1.append([encode({ msg: 'a1' }), encode({ msg: 'a2' }), encode({ msg: 'a3' })])
  await replicateAndSync(auto1, auto2)

  // auto2 sees auto1's batch and writes its own batch (links to auto1's entries)
  await auto2.append([encode({ msg: 'b1-after-a' }), encode({ msg: 'b2-after-a' })])

  // auto1 writes another batch concurrently
  await auto1.append([encode({ msg: 'a4' }), encode({ msg: 'a5' })])

  await replicateAndSync(auto1, auto2)

  t.ok(await same(auto1, auto2), 'peers converge with causal batch links')
})

test('batch - undo-redo with asymmetric batch sizes', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  // auto1 does many small single appends
  for (let i = 0; i < 5; i++) {
    await auto1.append(encode({ from: 'auto1', idx: i }))
  }

  // auto2 does one large batch
  const bigBatch = []
  for (let i = 0; i < 5; i++) {
    bigBatch.push(encode({ from: 'auto2', idx: i }))
  }
  await auto2.append(bigBatch)

  await replicateAndSync(auto1, auto2)

  t.ok(await same(auto1, auto2), 'peers converge with asymmetric batch sizes during undo-redo')
})

test('batch - single entry batches interleaved with multi-entry batches', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  // auto1: single, batch, single, batch
  await auto1.append(encode({ msg: 'a-single-1' }))
  await auto1.append([
    encode({ msg: 'a-batch-1' }),
    encode({ msg: 'a-batch-2' }),
    encode({ msg: 'a-batch-3' })
  ])
  await auto1.append(encode({ msg: 'a-single-2' }))
  await auto1.append([encode({ msg: 'a-batch-4' }), encode({ msg: 'a-batch-5' })])

  // auto2: batch, single, batch, single
  await auto2.append([encode({ msg: 'b-batch-1' }), encode({ msg: 'b-batch-2' })])
  await auto2.append(encode({ msg: 'b-single-1' }))
  await auto2.append([
    encode({ msg: 'b-batch-3' }),
    encode({ msg: 'b-batch-4' }),
    encode({ msg: 'b-batch-5' })
  ])
  await auto2.append(encode({ msg: 'b-single-2' }))

  await replicateAndSync(auto1, auto2)

  t.ok(await same(auto1, auto2), 'peers converge with interleaved single and multi-entry batches')
})

test('batch - batch size of 1 treated same as single append', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await auto1.append(encode({ addWriter: auto3.local.id }))
  await replicateAndSync(auto1, auto2, auto3)

  // auto2 uses array-of-one (batch size 1)
  await auto2.append([encode({ msg: 'batch-of-one' })])

  // auto3 uses single value
  await auto3.append(encode({ msg: 'single-value' }))

  await replicateAndSync(auto1, auto2, auto3)

  t.ok(await same(auto1, auto2, auto3), 'batch-of-one and single append converge')
})

test('batch - writer removed mid-batch-sequence', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  // auto2 does multiple batches
  await auto2.append([encode({ msg: 'b1' }), encode({ msg: 'b2' })])
  await auto2.append([encode({ msg: 'b3' }), encode({ msg: 'b4' })])

  // auto1 removes auto2 concurrently
  await auto1.append(encode({ removeWriter: auto2.local.id }))

  // auto2 does more batches not knowing it's removed
  await auto2.append([encode({ msg: 'b5-removed' }), encode({ msg: 'b6-removed' })])

  // Use replicate + a manual wait since sync() can't converge for removed writers -
  // poll until auto1 has actually downloaded auto2's oplog over the wire instead
  // of guessing how long that takes. core.length can reach the final length from
  // the signed proof alone, before the blocks themselves arrive (wakeup fetches
  // the last block first) - contiguousLength is the gapless downloaded length, so
  // it only passes once the data is actually here. Then give the drain a chance
  // to run on it before tearing the connection down.
  const done = replicate(auto1, auto2)
  const auto2Hex = auto2.local.key.toString('hex')
  await waitFor(() => {
    const w = auto1.writers.active.get(auto2Hex)
    return !!w && w.core.contiguousLength >= auto2.local.length
  })
  await auto1.update()
  await auto1.flush()
  await done()

  const info = await auto1.system.get(auto2.local.key)
  t.ok(info, 'writer info exists')
  t.ok(info.isRemoved, 'auto2 is marked as removed')
})

test('batch - onblock defers a remote three-node batch until an explicit update', async function (t) {
  const auto1 = await create(t)

  const offers = []
  let armed = false

  const auto2 = await create(t, auto1.key, {
    fastForward: false,
    onblock(roomKey, writerKey, firstSeq, count) {
      offers.push({ roomKey, writerKey, firstSeq, count })
      return !armed
    }
  })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.ok(auto2.writable, 'auto2 is a writer')

  offers.length = 0
  const before = await dump(auto2)
  const firstSeq = auto1.local.length
  armed = true

  const done = replicate(auto1, auto2)
  t.teardown(done)

  await auto1.append([
    encode({ msg: 'denied-1' }),
    encode({ msg: 'denied-2' }),
    encode({ msg: 'denied-3' })
  ])

  await waitFor(() => offers.length > 0).catch(() => {})
  t.ok(offers.length > 0, 'the ready batch was offered')
  if (offers.length === 0) return
  await auto2.updated()

  t.is(offers.length, 1, 'the ready batch was offered once')
  t.ok(b4a.equals(offers[0].roomKey, auto2.key), 'the room key is db.key')
  t.ok(b4a.equals(offers[0].writerKey, auto1.local.key), 'the writer key is its oplog key')
  t.is(offers[0].firstSeq, firstSeq, 'firstSeq is the writer length before the append')
  t.is(offers[0].count, 3, 'count is the batch size')
  t.is(await dump(auto2), before, 'the reader did not apply the batch')

  await auto2.wakeup({ key: auto1.local.key, length: auto1.local.length })
  await auto2.updated()
  t.is(offers.length, 1, 'a background bump did not offer the batch again')
  t.is(await dump(auto2), before, 'the view is still unchanged')

  armed = false
  await auto2.update()

  const prefix = b4a.toString(auto1.local.key, 'hex') + '.'
  const applied = []
  for (let i = 1; i <= 3; i++) {
    const entry = await auto2.view.get(b4a.from('#' + String(i).padStart(6, '0')))
    applied.push(b4a.toString(entry.value))
  }

  t.alike(
    applied,
    [1, 2, 3].map((i) => prefix + (firstSeq + i)),
    'all three arrived in writer order'
  )
  t.is(offers.length, 2, 'the explicit retry offered the batch again')
})

test('batch - an async onblock grant admits the pending batch once', async function (t) {
  const auto1 = await create(t)

  const offers = []
  let armed = false
  let grant = null

  const auto2 = await create(t, auto1.key, {
    fastForward: false,
    onblock(roomKey, writerKey, firstSeq, count) {
      offers.push({ roomKey, writerKey, firstSeq, count })
      if (!armed) return true
      return new Promise((resolve) => {
        grant = resolve
      })
    }
  })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.ok(auto2.writable, 'auto2 is a writer')

  offers.length = 0
  const before = await dump(auto2)
  armed = true

  const done = replicate(auto1, auto2)
  t.teardown(done)

  await auto1.append([
    encode({ msg: 'async-1' }),
    encode({ msg: 'async-2' }),
    encode({ msg: 'async-3' })
  ])

  await waitFor(() => offers.length > 0)
  t.absent(auto2.getLastError(), 'the promise result was awaited, not treated as an error')
  t.is(await dump(auto2), before, 'the held grant did not admit the batch')
  t.ok(grant !== null, 'the hook returned a promise')
  if (grant === null) return

  grant(true)

  await waitFor(async () => {
    const entry = await auto2.view.get(b4a.from('latest'))
    return entry !== null && decode(entry.value).msg === 'async-3'
  })
  t.is(offers.length, 1, 'the granted batch was offered once')
})

test('batch - an async onblock denial waits for an explicit update', async function (t) {
  const auto1 = await create(t)

  const offers = []
  let armed = false
  let deny = null

  const auto2 = await create(t, auto1.key, {
    fastForward: false,
    onblock(roomKey, writerKey, firstSeq, count) {
      offers.push({ roomKey, writerKey, firstSeq, count })
      if (!armed) return true
      if (deny === null) {
        return new Promise((resolve) => {
          deny = resolve
        })
      }
      return true
    }
  })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  offers.length = 0
  const before = await dump(auto2)
  armed = true

  const done = replicate(auto1, auto2)
  t.teardown(done)

  await auto1.append([
    encode({ msg: 'async-1' }),
    encode({ msg: 'async-2' }),
    encode({ msg: 'async-3' })
  ])

  await waitFor(() => deny !== null)
  t.absent(auto2.getLastError(), 'the promise result was awaited, not treated as an error')
  t.is(await dump(auto2), before, 'the held denial did not admit the batch')
  t.is(auto2._deferred, false, 'a held offer is not a denial')

  deny(false)
  await auto2.updated()

  t.is(await dump(auto2), before, 'the denied batch stayed out of the view')
  t.is(auto2._deferred, true, 'the denied room is parked')
  t.is(offers.length, 1, 'the batch was offered once')

  await auto2.wakeup({ key: auto1.local.key, length: auto1.local.length })
  await auto2.updated()
  t.is(offers.length, 1, 'a background bump did not offer the batch again')

  await auto2.update()

  await waitFor(async () => {
    const entry = await auto2.view.get(b4a.from('latest'))
    return entry !== null && decode(entry.value).msg === 'async-3'
  })
  t.is(auto2._deferred, false, 'the explicit update reopened admission')
  t.is(offers.length, 2, 'the explicit retry offered the batch again')
})

test('batch - a deferred room still applies local writes and closes cleanly', async function (t) {
  const auto1 = await create(t)

  const offers = []
  let allow = true

  const auto2 = await create(t, auto1.key, {
    fastForward: false,
    onblock(roomKey, writerKey, firstSeq, count) {
      offers.push({ roomKey, writerKey, firstSeq, count })
      return allow
    }
  })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  offers.length = 0
  allow = false

  const done = replicate(auto1, auto2)
  t.teardown(done)
  await auto1.append([encode({ msg: 'one' }), encode({ msg: 'two' }), encode({ msg: 'three' })])

  await waitFor(() => offers.length > 0).catch(() => {})
  t.ok(offers.length > 0, 'the remote batch was offered')
  if (offers.length === 0) return
  await auto2.updated()

  await auto2.append(encode({ msg: 'local' }))

  const latest = await auto2.view.get(b4a.from('latest'))
  t.alike(decode(latest.value), { msg: 'local' }, 'the local append applied while parked')

  await auto2.close()
  t.pass('closed cleanly while a remote batch stays deferred')
})

test('batch - a pending async onblock result does not pin close', async function (t) {
  const auto1 = await create(t)

  let armed = false
  let release = null

  const auto2 = await create(t, auto1.key, {
    fastForward: false,
    onblock() {
      if (!armed) return true
      return new Promise((resolve) => {
        release = resolve
      })
    }
  })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  const done = replicate(auto1, auto2)
  t.teardown(done)

  armed = true
  await auto1.append([encode({ msg: 'pending-1' }), encode({ msg: 'pending-2' })])

  await waitFor(() => release !== null)
  t.absent(auto2.getLastError(), 'the pending result was not treated as an error')
  t.ok(auto2.busy, 'the room is waiting for the hook result')

  const settle = release
  await auto2.close()
  t.pass('closed while the hook result was pending')

  settle(true)
  await Promise.resolve()
  t.pass('a late grant after close was ignored')
})

test('batch - one scheduler can park a room and keep another running', async function (t) {
  const scheduler = {
    parked: new Set(),
    offers: [],
    onblock(roomKey, writerKey, firstSeq, count) {
      this.offers.push({ roomKey, writerKey, firstSeq, count })
      return !this.parked.has(b4a.toString(roomKey, 'hex'))
    }
  }

  const hook = (roomKey, writerKey, firstSeq, count) =>
    scheduler.onblock(roomKey, writerKey, firstSeq, count)

  const a1 = await create(t)
  const a2 = await create(t, a1.key, { fastForward: false, onblock: hook })
  const b1 = await create(t)
  const b2 = await create(t, b1.key, { fastForward: false, onblock: hook })

  await a1.append(encode({ addWriter: a2.local.id }))
  await b1.append(encode({ addWriter: b2.local.id }))
  await replicateAndSync(a1, a2)
  await replicateAndSync(b1, b2)
  t.ok(a2.writable && b2.writable, 'both rooms have a writable reader')

  scheduler.offers.length = 0
  scheduler.parked.add(b4a.toString(a2.key, 'hex'))

  const beforeA = await dump(a2)

  const doneA = replicate(a1, a2)
  const doneB = replicate(b1, b2)
  t.teardown(doneA)
  t.teardown(doneB)

  await a1.append(encode({ room: 'a' }))
  await b1.append(encode({ room: 'b' }))

  await waitFor(() => scheduler.offers.some((o) => b4a.equals(o.roomKey, a2.key)))
  await waitFor(() => scheduler.offers.some((o) => b4a.equals(o.roomKey, b2.key)))
  await waitFor(async () => {
    const entry = await b2.view.get(b4a.from('latest'))
    return entry !== null && decode(entry.value).room === 'b'
  })
  await a2.updated()

  t.ok(
    scheduler.offers.some((o) => b4a.equals(o.roomKey, a2.key)),
    'the parked room was offered its batch'
  )
  t.ok(
    scheduler.offers.some((o) => b4a.equals(o.roomKey, b2.key)),
    'the running room was offered its batch'
  )
  t.is(await dump(a2), beforeA, 'the parked room did not apply its batch')
  t.alike(
    decode((await b2.view.get(b4a.from('latest'))).value),
    { room: 'b' },
    'the running room applied its batch'
  )
})

for (const [kind, result] of [
  ['a promise of a non-boolean', () => Promise.resolve('yes')],
  ['no return value', () => undefined]
]) {
  test(`batch - an invalid onblock result (${kind}) is an error, not a grant`, async function (t) {
    const auto1 = await create(t)

    let armed = false
    const applied = []

    const auto2 = await create(t, auto1.key, {
      fastForward: false,
      onblock() {
        return armed ? result() : true
      },
      apply(nodes, view, host) {
        for (const node of nodes) applied.push(b4a.toString(node.key, 'hex') + '.' + node.length)
        return apply(nodes, view, host)
      }
    })

    await auto1.append(encode({ addWriter: auto2.local.id }))
    await replicateAndSync(auto1, auto2)

    applied.length = 0
    armed = true

    const done = replicate(auto1, auto2)
    t.teardown(done)

    const failed = new Promise((resolve) => auto2.once('error', resolve))

    await auto1.append(encode({ msg: 'must-not-apply' }))
    await auto2.wakeup({ key: auto1.local.key, length: auto1.local.length })

    const error = await Promise.race([
      failed,
      new Promise((resolve) => setTimeout(resolve, 2000, null))
    ])

    t.ok(error, 'the non-boolean result surfaced through the error path')
    t.ok(error && /boolean/.test(error.message), 'the error names the boolean contract')
    t.is(auto2.getLastError(), error, 'the error went through the usual handler path')
    t.is(applied.length, 0, 'nothing was admitted')
  })
}

test('batch - a rejected async onblock result takes the error path, not the process', async function (t) {
  const auto1 = await create(t)

  let armed = false
  const applied = []

  const auto2 = await create(t, auto1.key, {
    fastForward: false,
    onblock() {
      return armed ? Promise.reject(new Error('scheduler refused')) : true
    },
    apply(nodes, view, host) {
      for (const node of nodes) applied.push(b4a.toString(node.key, 'hex') + '.' + node.length)
      return apply(nodes, view, host)
    }
  })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  applied.length = 0
  armed = true

  const escapes = []
  const onEscape = (err) => escapes.push(err)
  uncaughts.on(onEscape)
  t.teardown(() => uncaughts.off(onEscape))

  const done = replicate(auto1, auto2)
  t.teardown(done)

  const failed = new Promise((resolve) => auto2.once('error', resolve))

  await auto1.append(encode({ msg: 'must-not-apply' }))
  await auto2.wakeup({ key: auto1.local.key, length: auto1.local.length })

  const error = await Promise.race([
    failed,
    new Promise((resolve) => setTimeout(resolve, 2000, null))
  ])

  // give the scheduler rejection a turn to surface if nothing observed it
  await new Promise((resolve) => setTimeout(resolve, 200))

  t.ok(error, 'the rejected result surfaced through the error path')
  t.ok(error && /scheduler refused/.test(error.message), 'the original rejection surfaced')
  t.is(auto2.getLastError(), error, 'the error went through the usual handler path')
  t.is(applied.length, 0, 'nothing was admitted')
  t.is(escapes.length, 0, 'the scheduler rejection did not escape as an unhandled rejection')
})

test('batch - a deferred room converges after overlapping writers force a reorder', async function (t) {
  const auto1 = await create(t)

  const offers = []
  let armed = false

  const auto2 = await create(t, auto1.key, {
    fastForward: false,
    onblock(roomKey, writerKey, firstSeq, count) {
      offers.push({ roomKey, writerKey, firstSeq, count })
      return !armed
    }
  })

  const auto3 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await auto1.append(encode({ addWriter: auto3.local.id }))
  await replicateAndSync(auto1, auto2, auto3)

  await auto1.append(encode({ msg: 'from-1' }))
  await auto2.append(encode({ msg: 'from-2' }))
  await auto3.append(encode({ msg: 'from-3' }))

  // auto1 is the heavier writer, so its late batch has to go before auto3's
  await replicateAndSync(auto2, auto3)

  offers.length = 0
  const before = await dump(auto2)
  const undos = auto2.stats.undos
  armed = true

  const done = replicate(auto1, auto2)
  t.teardown(done)

  await waitFor(() => offers.length > 0).catch(() => {})
  t.ok(offers.length > 0, 'the late batch was offered')
  if (offers.length === 0) return
  await auto2.updated()
  t.is(await dump(auto2), before, 'the late batch stayed deferred')

  armed = false
  await auto2.update()

  t.ok(auto2.stats.undos > undos, 'the late batch forced an undo')

  await replicateAndSync(auto1, auto2, auto3)
  t.ok(await same(auto1, auto2, auto3), 'all three converge')
})
