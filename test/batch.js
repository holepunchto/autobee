const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const Autobee = require('../index.js')
const encoding = require('../lib/encoding.js')
const {
  create,
  replicate,
  replicateAndSync,
  encode,
  decode,
  same,
  waitFor,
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

test('batch - buffers in order and holds off other appends until flush', async function (t) {
  const auto = await create(t)
  const start = auto.local.length
  const batch = auto.batch()
  const first = await batch.append(encode({ value: 'first' }))

  t.is(first, start + 1, 'the first value projects the next local length')
  t.is(auto.local.length, start, 'buffering writes nothing')

  const plain = auto.append(encode({ value: 'plain' }))
  const array = auto.append([encode({ value: 'array-1' }), encode({ value: 'array-2' })])
  const other = auto.batch()
  const otherAppend = other.append(encode({ value: 'other' }))

  await auto.update()
  t.is(auto.local.length, start, 'contenders wait while the batch is held')

  const second = await batch.append(encode({ value: 'second' }))
  t.is(second, first + 1, 'later values keep the reserved order')
  await batch.flush()
  await Promise.all([plain, array, otherAppend])
  await other.flush()

  const firstValue = decode(encoding.decodeOplog(await auto.local.get(first - 1)).value).value
  const secondValue = decode(encoding.decodeOplog(await auto.local.get(first)).value).value
  t.alike([firstValue, secondValue], ['first', 'second'], 'the batch landed first and in order')
  t.is(auto.local.length, start + 6, 'the contenders followed')
})

test('batch - close discards buffered values and empty flushes write nothing', async function (t) {
  const auto = await create(t)
  const start = auto.local.length
  t.is(await auto.batch().flush(), null, 'an untouched empty flush writes nothing')

  const discarded = auto.batch()
  await discarded.append(encode({ value: 'discarded' }))
  await discarded.close()
  t.is(auto.local.length, start, 'close discarded the buffered value')
  await t.exception(discarded.flush(), /closed/i)

  await auto.append(encode({ value: 'kept' }))
  t.is(auto.local.length, start + 1, 'the writer is free again')
})

test('batch - close settles a queued wait before the holder releases, leaving a successor', async function (t) {
  const auto = await create(t)
  const start = auto.local.length
  const held = auto.batch()
  await held.ready()

  const cancelled = auto.batch()
  const cancelledAppend = cancelled.append(encode({ value: 'cancelled' })).catch((err) => err)
  const successor = auto.batch()
  const successorAppend = successor.append(encode({ value: 'successor' }))

  await cancelled.close()
  t.ok(/closed/i.test((await cancelledAppend).message), 'the queued append settles closed')
  t.is(auto.local.length, start, 'the holder still owns the writer')

  await held.close()

  const position = await successorAppend
  t.is(position, start + 1, 'the successor acquired after the cancelled waiter')
  t.is(await successor.flush(), start + 1, 'the successor flushed once')
  t.alike(
    decode(encoding.decodeOplog(await auto.local.get(position - 1)).value),
    { value: 'successor' },
    'the successor persisted its value'
  )
})

test('batch - close settles a startup wait before boot finishes, then writes work', async function (t) {
  const store = new Corestore(await t.tmp(), { manifestVersion: 2 })
  const boot = Promise.withResolvers()

  const auto = new Autobee(store.session(), null, {
    bootstrapWeight: 3,
    apply,
    wait: () => boot.promise
  })

  t.teardown(async () => {
    boot.resolve()
    await auto.close()
    await store.close()
  })

  const batch = auto.batch()
  const opening = batch.ready().catch((err) => err)
  const appending = batch.append(encode({ value: 'never' })).catch((err) => err)

  // the boot barrier stays closed. one macrotask drains the acquisition
  // microtasks, so _open parks on the boot guard before close cancels it
  await new Promise(setImmediate)
  t.absent(auto.local, 'boot is still blocked')

  // the boot barrier stays closed: close must not wait for it
  await batch.close()
  t.ok(/closed/i.test((await opening).message), 'ready settles before boot completes')
  t.ok(/closed/i.test((await appending).message), 'append settles before boot completes')

  boot.resolve()
  await auto.ready()
  await auto.append(encode({ value: 'after' }))

  t.is(auto.local.length, 1, 'the next write succeeds after boot')
  t.alike(
    decode(encoding.decodeOplog(await auto.local.get(0)).value),
    { value: 'after' },
    'only the next write persisted'
  )
})

test('batch - close settles a rotation wait before rotation finishes, then writes work', async function (t) {
  const auto = await create(t)
  await auto.append(encode({ value: 'seed' }))

  const target = auto.store.get({ name: 'cancelled-rotation' })
  await target.ready()

  const setUserData = auto.bootstrap.setUserData
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let paused = false

  auto.bootstrap.setUserData = async function (...args) {
    if (!paused && args[0] === 'autobee/local') {
      paused = true
      entered.resolve()
      await release.promise
    }
    return setUserData.apply(this, args)
  }

  try {
    const setting = auto.setLocal(target.key)
    await entered.promise

    const batch = auto.batch({ optimistic: true })
    const appending = batch.append(encode({ value: 'cancelled' })).catch((err) => err)

    // the rotation gate stays closed. one macrotask drains the acquisition
    // microtasks, so _open parks on the rotation wait before close cancels it
    await new Promise(setImmediate)

    await batch.close()
    t.ok(/closed/i.test((await appending).message), 'append settles while the rotation is paused')
    t.is(auto.local.length, 0, 'the cancelled value was not written')

    release.resolve()
    await setting

    t.alike(auto.local.key, target.key, 'the rotation completed')
    t.is(auto.local.length, 0, 'the cancelled batch wrote nothing to the rotated core')

    await auto.append(encode({ value: 'after' }), { optimistic: true })
    t.is(auto.local.length, 1, 'the next write succeeds on the rotated core')
    t.alike(
      decode(encoding.decodeOplog(await auto.local.get(0)).value),
      { value: 'after' },
      'only the next write persisted'
    )
  } finally {
    auto.bootstrap.setUserData = setUserData
    release.resolve()
  }
})

test('batch - a full 1024 value flush replicates as one apply', async function (t) {
  let applied = []
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key, {
    fastForward: false,
    apply: async function (nodes, view, host) {
      applied.push(nodes.map((node) => decode(node.value)))
      await apply(nodes, view, host)
    }
  })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  applied = []
  const records = Array.from({ length: 1024 }, (_, i) => ({ value: 'value-' + i }))
  const start = auto1.local.length
  const batch = auto1.batch()
  const positions = []
  for (const record of records) positions.push(await batch.append(encode(record)))

  const expected = records.map((_, i) => start + i + 1)
  t.alike(positions, expected, 'positions follow the local start')
  t.is(auto1.local.length, start, 'nothing is written before flush')
  await t.exception(batch.append(encode({ value: 'overflow' })), /1024/)
  t.is(await batch.flush(), start + records.length, 'the flush covers the full batch')
  const repeated = await batch.flush().catch((err) => err)
  t.is(repeated, start + records.length, 'a repeated flush shares the first result')
  t.is(auto1.local.length, start + records.length, 'the repeated flush wrote nothing more')
  await replicateAndSync(auto1, auto2)
  t.is(applied.length, 1, 'the reader applied the batch once')
  t.alike(applied[0], records, 'every record applied in order')
})

test('batch - an update hook can buffer the next batch before the flush returns', async function (t) {
  let armed = false
  let next = null
  let position = null
  const { promise: entered, resolve: enter } = Promise.withResolvers()
  const { promise: held, resolve: release } = Promise.withResolvers()

  const auto = await create(t, {
    update: async function () {
      if (!armed) return
      armed = false
      try {
        next = auto.batch()
        position = await Promise.race([
          next.append(encode({ value: 'next' })),
          new Promise((_, reject) => setTimeout(() => reject(new Error('hook stalled')), 1000))
        ])
      } finally {
        enter()
      }

      await held
    }
  })

  armed = true
  const batch = auto.batch()
  const first = await batch.append(encode({ value: 'first' }))
  const flushing = batch.flush()

  await entered
  t.is(position, first + 1, 'the hook buffered the next append')
  const settled = await Promise.race([flushing, new Promise((resolve) => setTimeout(resolve, 50))])
  t.is(settled, undefined, 'the first flush waits for the hook')

  release()
  t.is(await flushing, first, 'the first flush resolves after the hook')
  t.is(await next.flush(), first + 1, 'the next batch flushes after the hook')
})

test('batch - a local write failure rejects the flush and persists nothing', async function (t) {
  const auto = await create(t)
  auto.on('error', () => {})

  const start = auto.local.length
  const batch = auto.batch()
  await batch.append(encode({ value: 'lost' }))

  const append = auto.local.append
  auto.local.append = () => Promise.reject(new Error('disk full'))

  try {
    await t.exception(batch.flush(), /disk full/)
  } finally {
    auto.local.append = append
  }

  t.is(auto.local.length, start, 'the failed commit persisted nothing')

  const repeated = await batch.flush().catch((err) => err)
  t.ok(
    /disk full/.test(repeated.message),
    'a repeated flush shares the original error, not the closure'
  )
  t.is(auto.local.length, start, 'the repeated flush persisted nothing')
})
