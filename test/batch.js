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
  within,
  apply,
  encryptionKey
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
    encryptionKey,
    encrypted: !!encryptionKey,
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

test('batch - db.close rejects a flush waiting on a blocked boot', async function (t) {
  const store = new Corestore(await t.tmp(), { manifestVersion: 2 })
  const boot = Promise.withResolvers()

  const auto = new Autobee(store.session(), null, {
    bootstrapWeight: 3,
    apply,
    encryptionKey,
    encrypted: !!encryptionKey,
    wait: () => boot.promise
  })

  t.teardown(async () => {
    boot.resolve()
    await within(auto.close())
    await within(store.close())
  })

  const batch = auto.batch()
  const appending = batch.append(encode({ value: 'never' })).then(
    () => null,
    (err) => err
  )
  const flushing = batch.flush()

  // one macrotask parks the acquisition on the boot guard
  await new Promise(setImmediate)
  t.absent(auto.local, 'boot is still blocked')

  const closing = auto.close()

  // a genuine close request settles pending work immediately: it never waits
  // for boot, and there is no boot error to report
  await t.exception(within(flushing), /closed/i, 'the flush settles while boot is blocked')
  t.ok(
    /closed/i.test((await within(appending)).message),
    'the append settles while boot is blocked'
  )

  boot.resolve()
  await within(closing)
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
  t.is(await batch.flush(), start + records.length, 'a repeated flush shares the first result')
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

  // a queued acquisition and a public append are already waiting behind it
  const queued = auto.batch()
  const queuedAppend = queued.append(encode({ value: 'queued' })).then(
    () => null,
    (err) => err
  )
  const publicAppend = auto.append(encode({ value: 'public' })).then(
    () => null,
    (err) => err
  )

  const append = auto.local.append
  auto.local.append = () => Promise.reject(new Error('disk full'))

  try {
    await t.exception(batch.flush(), /disk full/)
  } finally {
    auto.local.append = append
  }

  t.is(auto.local.length, start, 'the failed commit persisted nothing')

  await t.exception(batch.flush(), /disk full/, 'a repeated flush shares the original error')
  t.is(auto.local.length, start, 'the repeated flush persisted nothing')

  // automatic close preserves the storage error for everything still pending
  t.ok(/disk full/.test((await queuedAppend).message), 'the queued acquisition sees the error')
  t.ok(/disk full/.test((await publicAppend).message), 'the public append sees the error')
})

test('batch - a rejected batch is not resurrected by a later clock catch-up', async function (t) {
  const realNow = Date.now
  // close enough to the forward gate that the cutoff crosses mid-run
  const skew = 2 * 60 * 60 * 1000 - 10_000

  const auto = await create(t, { now: () => realNow() + skew })
  const writer = auto.writers.localWriter
  const getQueuedNode = writer._getQueuedNode
  const batch = auto.batch()
  let checked = 0
  let behind = false

  await batch.append(encode({ value: 'blocked' }))
  await batch.append(encode({ value: 'blocked too' }))

  // the wall clock drops while the run is checked and is back on the next
  // pass: its first node passes the gate, the next one crosses the cutoff
  writer._getQueuedNode = function (seq, ...args) {
    const node = getQueuedNode.call(this, seq, ...args)
    if (!node) return node
    behind = ++checked === 2
    return node
  }
  Date.now = () => (behind ? realNow() - 20_000 : realNow())

  try {
    // the whole stamped run is ahead of the reader: the forward gate refuses it
    // and drops it as one batch, so nothing is seeded for a later catch-up
    await t.exception(within(batch.flush()), /Batch flush failed/)
  } finally {
    Date.now = realNow
    writer._getQueuedNode = getQueuedNode
  }
  t.is(auto.local.length, 0, 'the forward gate persisted nothing')

  // the wall clock catches up: the gate now accepts the stamp. The rejected
  // run must be gone, so only the retry is on disk.
  Date.now = () => realNow() + skew
  try {
    await auto.append(encode({ value: 'blocked' }))
  } finally {
    Date.now = realNow
  }

  t.is(auto.local.length, 1, 'only the retry persisted')
  t.alike(
    decode(encoding.decodeOplog(await auto.local.get(0)).value),
    { value: 'blocked' },
    'the value is written exactly once'
  )

  // a real maintenance ack stamped beyond the gate queues before a marked run:
  // the run cannot pass the ack and must settle without the ack being dropped
  auto._now = () => realNow() + 3 * 60 * 60 * 1000
  auto._forceAck = true
  await within(auto._appendAck())
  auto._now = () => realNow() + skew

  const ack = writer.queue[0]
  t.is(writer.queue.length, 1, 'the clock-refused ack is queued ahead of the run')

  const blockedBehind = auto.batch()
  await within(blockedBehind.append(encode({ value: 'behind the ack' })))

  const behindErr = await within(blockedBehind.flush(), 2000).then(
    () => null,
    (err) => err
  )
  t.ok(behindErr && /batch flush failed/i.test(behindErr.message), 'the run behind it is refused')
  t.is(auto.local.length, 1, 'the blocked run persisted nothing')
  t.is(writer.queue.length, 1, 'the ack is still queued')
  t.is(writer.queue[0], ack, 'the ack was not dropped')
})

test('batch - a writer removed between enqueue and the reader refuses its flush', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  const writer = auto2.writers.localWriter
  const updateSystem = writer._updateSystem
  let stale = true

  // the reader applies the removal, but the writer is held at its pre-removal
  // view so the batch is admitted and enqueued before it can be noticed
  writer._updateSystem = function (...args) {
    if (stale) return
    return updateSystem.apply(this, args)
  }
  t.teardown(() => {
    writer._updateSystem = updateSystem
  })

  const done = replicate(auto1, auto2)
  await auto1.append(encode({ removeWriter: auto2.local.id }))
  await waitFor(async () => {
    const info = await auto2.system.get(auto2.local.key)
    return !!info && info.isRemoved
  })
  await done()

  t.ok(auto2.writable, 'the admitted writer still looks writable')

  const batch = auto2.batch()
  await within(batch.append(encode({ value: 'refused' })))

  const successor = auto2.batch({ optimistic: true })
  const successorAppend = successor.append(encode({ value: 'successor' })).then(
    (position) => position,
    (err) => err
  )

  // the removal is observed only after the real enqueue, at the reader gate
  const append = writer.append
  writer.append = function (...args) {
    const node = append.apply(this, args)
    stale = false
    return node
  }
  t.teardown(() => {
    writer.append = append
  })

  const flushing = batch.flush().then(
    () => null,
    (err) => err
  )

  const err = await within(flushing, 2000).catch((err) => err)
  t.ok(err && /batch flush failed/i.test(err.message), 'the queued flush is refused, not stranded')
  t.is(auto2.local.length, 0, 'the refused batch persisted nothing')
  t.absent(auto2.closing, 'the refusal did not close the db')

  const position = await within(successorAppend).then(
    (position) => position,
    (err) => err
  )
  t.is(position, 1, 'the successor acquired the released writer')

  const flushed = await within(successor.flush()).then(
    (last) => last,
    (err) => err
  )
  t.is(flushed, 1, 'the successor flushed on the same live db')
  t.alike(
    decode(encoding.decodeOplog(await auto2.local.get(0)).value),
    { value: 'successor' },
    'only the successor persisted'
  )
})

test('batch - a flush behind a refused maintenance ack is released without dropping it', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  const writer = auto2.writers.localWriter
  const updateSystem = writer._updateSystem
  const gate = Promise.withResolvers()
  let stale = true
  let held = false

  // the removal is observed only after the real enqueue, at the reader gate
  writer._updateSystem = async function (...args) {
    if (held) await gate.promise
    if (stale) return
    return updateSystem.apply(this, args)
  }
  t.teardown(() => {
    writer._updateSystem = updateSystem
    gate.resolve()
  })

  const done = replicate(auto1, auto2)
  await auto1.append(encode({ removeWriter: auto2.local.id }))
  await waitFor(async () => {
    const info = await auto2.system.get(auto2.local.key)
    return !!info && info.isRemoved
  })
  await done()

  t.ok(auto2.writable, 'the admitted writer still looks writable')

  // hold the drain while a real ack is admitted, so it queues before the batch
  held = true
  auto2._forceAck = true
  await within(auto2._appendAck())
  const ack = writer.queue[0]
  t.is(writer.queue.length, 1, 'the maintenance ack is queued ahead')
  t.is(ack.value, null, 'it is a maintenance ack')

  const batch = auto2.batch()
  await within(batch.append(encode({ value: 'refused' })))
  await within(batch.append(encode({ value: 'refused too' })))

  const append = writer.append
  let appended = 0
  const enqueued = Promise.withResolvers()
  writer.append = function (...args) {
    const node = append.apply(this, args)
    if (++appended === 2) enqueued.resolve()
    return node
  }
  t.teardown(() => {
    writer.append = append
  })

  const flushing = batch.flush().then(
    () => null,
    (err) => err
  )

  // once the flush has a ready pinned writer, an explicit close must wait for
  // the refusal instead of cancelling the run it can no longer own
  await within(enqueued.promise)
  await waitFor(() => batch._writer === writer && batch._target !== 0)

  const closing = batch.close()
  const waited = await Promise.race([
    closing.then(() => 'closed'),
    new Promise((resolve) => setTimeout(() => resolve('timed out'), 100))
  ])
  t.is(waited, 'timed out', 'the explicit close waits for the pinned flush')

  // release the reader now: it observes the removal and refuses the pinned run
  stale = false
  held = false
  gate.resolve()

  const err = await within(flushing, 2000).catch((err) => err)
  t.ok(err && /batch flush failed/i.test(err.message), 'the blocked flush is refused, not stranded')
  t.is(
    await within(closing, 2000).catch((err) => err),
    undefined,
    'the explicit close settled after the refusal'
  )
  t.is(auto2.local.length, 0, 'the refused run persisted nothing')
  t.is(writer.queue.length, 1, 'the ack was not dropped with it')
  t.is(writer.queue[0], ack, 'the same maintenance ack is still queued')
  t.absent(auto2.closing, 'the refusal did not close the db')

  // the refusal released the lease: an optimistic recovery acquires it, and is
  // itself refused because the ack still blocks the gate
  const successor = auto2.batch({ optimistic: true })
  const position = await within(successor.append(encode({ value: 'successor' }))).then(
    (position) => position,
    (err) => err
  )
  t.is(position, 2, 'the successor acquired the released writer')

  const successorErr = await within(successor.flush(), 2000).then(
    () => null,
    (err) => err
  )
  t.ok(
    successorErr && /batch flush failed/i.test(successorErr.message),
    'the blocked recovery is refused, not stranded'
  )
  t.is(auto2.local.length, 0, 'nothing behind the ack persisted')
  t.is(writer.queue.length, 1, 'the ack outlived both refusals')
  t.is(writer.queue[0], ack, 'no duplicate ack or run is queued')
})

test('batch - db.close rejects a flush persisted before a blocked update hook', async function (t) {
  const store = new Corestore(await t.tmp(), { manifestVersion: 2 })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let armed = false
  let persisted = 0

  const auto = new Autobee(store.session(), null, {
    bootstrapWeight: 3,
    apply,
    encryptionKey,
    encrypted: !!encryptionKey,
    update: async function () {
      if (!armed) return
      armed = false
      persisted = auto.local.length
      entered.resolve()
      await release.promise
    }
  })
  auto.on('error', () => {})

  t.teardown(async () => {
    release.resolve()
    await within(auto.close())
    await within(store.close())
  })

  await auto.ready()

  const batch = auto.batch()
  const first = await batch.append(encode({ value: 'committed' }))
  armed = true
  const flushing = batch.flush()

  let closing = null
  try {
    await within(entered.promise)
    t.is(persisted, first, 'the blocks are on disk before the hook')

    closing = auto.close()

    // the commit is not a success shortcut: a flush still pending when the db
    // closes rejects promptly, with the closure, before the hook is released
    await t.exception(within(flushing), /closed/i)
  } finally {
    release.resolve()
    if (closing !== null) await within(closing)
  }

  // the core is closed now, so read the retained block from an open session
  const core = store.get({ key: auto.local.key })
  await core.ready()
  t.is(core.length, first, 'the persisted blocks are not rolled back')
  await core.close()
})

test('batch - a hook failure after persistence rejects the flush with that error', async function (t) {
  const store = new Corestore(await t.tmp(), { manifestVersion: 2 })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let armed = false
  let persisted = 0

  const auto = new Autobee(store.session(), null, {
    bootstrapWeight: 3,
    apply,
    encryptionKey,
    encrypted: !!encryptionKey,
    update: async function () {
      if (!armed) return
      armed = false
      persisted = auto.local.length
      entered.resolve()
      await release.promise
      throw new Error('hook failed')
    }
  })
  auto.on('error', () => {})

  t.teardown(async () => {
    release.resolve()
    await within(auto.close())
    await within(store.close())
  })

  await auto.ready()

  const batch = auto.batch()
  const first = await batch.append(encode({ value: 'committed' }))
  armed = true
  const flushing = batch.flush()

  try {
    await within(entered.promise)
    t.is(persisted, first, 'the blocks are on disk before the hook failed')

    release.resolve()

    // the automatic close carries the original hook error, not the commit
    await t.exception(within(flushing), /hook failed/)
  } finally {
    release.resolve()
    await within(auto.close())
  }

  const core = store.get({ key: auto.local.key })
  await core.ready()
  t.is(core.length, first, 'the persisted blocks are not rolled back')
  await core.close()
})

test('batch - a flush waiting on a link is not discarded and lands once', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  await auto2.append(encode({ msg: 'linked' }))
  await replicateAndSync(auto1, auto2)

  const [linked] = auto1.system.getLinks(auto1.local.key)
  t.ok(linked, 'the batch links the peer head')

  const start = auto1.local.length
  const isBuffered = auto1.writers._isBuffered
  const has = auto1.system.has
  let block = true

  // hold the reader on the linked head as if it could not be read yet
  auto1.writers._isBuffered = () => false
  auto1.system.has = function (link) {
    if (block && b4a.equals(link.key, linked.key) && link.length === linked.length) return false
    return has.call(this, link)
  }

  t.teardown(() => {
    auto1.writers._isBuffered = isBuffered
    auto1.system.has = has
  })

  const batch = auto1.batch()
  const position = await batch.append(encode({ value: 'once' }))
  const flushing = batch.flush()

  const writer = auto1.writers.localWriter

  try {
    // the loaded tail keeps the queued node while the link is checked
    await within(waitFor(() => writer.tail !== null && !writer.isLinked))
    t.is(auto1.local.length, start, 'nothing was persisted while the link was missing')

    // let the round that took the tail settle, so the flush is really waiting
    // on the missing link before it is supplied
    await within(auto1.update())

    block = false

    // a link becoming available is a real writer trigger, not a new drain
    auto1.writers.resolved(linked.key, linked.length)

    t.is(await within(flushing), position, 'the flush waits for the link instead of rejecting')
    t.is(auto1.local.length, start + 1, 'exactly one block was persisted')
    t.alike(
      decode(encoding.decodeOplog(await auto1.local.get(position - 1)).value),
      { value: 'once' },
      'the queued value was not dropped or duplicated'
    )
    t.alike(
      decode((await auto1.bee.get(b4a.from('latest'))).value),
      { value: 'once' },
      'apply saw the batch once'
    )

    await within(auto1.append(encode({ value: 'after' })))
    t.is(auto1.local.length, start + 2, 'the successor follows at the next length')
    t.alike(
      decode(encoding.decodeOplog(await auto1.local.get(position)).value),
      { value: 'after' },
      'apply and the physical copy agree'
    )
  } finally {
    block = false
  }
})

test('batch - db.close settles a flush stalled in preparation without enqueuing', async function (t) {
  const auto = await create(t)
  const start = auto.local.length
  const collect = auto._collectApprovals
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()

  auto._collectApprovals = async function (...args) {
    const result = await collect.apply(this, args)
    entered.resolve()
    await release.promise
    return result
  }

  const batch = auto.batch()
  await batch.append(encode({ value: 'never' }))
  const flushing = batch.flush()

  t.is(auto.local.length, start, 'nothing was enqueued before close')

  const writer = auto.writers.localWriter
  const enqueue = writer.append
  let enqueued = false
  writer.append = function (...args) {
    enqueued = true
    return enqueue.apply(this, args)
  }

  let closing = null
  try {
    await within(entered.promise)

    closing = auto.close()

    await t.exception(within(flushing), /closed/i, 'the flush settles on close')
  } finally {
    release.resolve()
    if (closing !== null) await closing
    writer.append = enqueue
    auto._collectApprovals = collect
  }

  t.absent(enqueued, 'the aborted preparation never enqueued')
})

test('batch - interrupt settles a pending flush while the apply hook is blocked', async function (t) {
  const baseApply = apply
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let armed = false

  const auto = await create(t, null, {
    apply: async function (nodes, view, host) {
      if (armed) {
        armed = false
        try {
          host.interrupt('stop')
        } catch {}
        entered.resolve()
        await release.promise
      }
      await baseApply(nodes, view, host)
    }
  })

  const start = auto.local.length
  const batch = auto.batch()
  await batch.append(encode({ value: 'interrupted' }))
  armed = true
  const flushing = batch.flush()

  const local = auto.local
  const commit = local.append
  let commits = 0
  local.append = function (...args) {
    commits++
    return commit.apply(this, args)
  }

  try {
    await within(entered.promise)

    await t.exception(within(flushing), /closed/i, 'the flush settles on interrupt')
  } finally {
    release.resolve()
    await auto.close().catch(() => {})
    local.append = commit
  }

  t.is(commits, 0, 'the interrupted value was never committed')
})

test('batch - an explicit close after pin lets the flush win', async function (t) {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let armed = false

  const auto = await create(t, {
    update: async function () {
      if (!armed) return
      armed = false
      entered.resolve()
      await release.promise
    }
  })

  const batch = auto.batch()
  const first = await batch.append(encode({ value: 'committed' }))
  armed = true
  const flushing = batch.flush()

  let closing = null
  try {
    await within(entered.promise)

    closing = batch.close()
    const settled = await Promise.race([
      closing.then(() => 'closed'),
      new Promise((resolve) => setTimeout(() => resolve('timed out'), 100))
    ])
    t.is(settled, 'timed out', 'the explicit close waits for the pinned flush')
  } finally {
    release.resolve()
    if (closing !== null) await within(closing)
  }

  t.is(await within(flushing), first, 'the pinned flush was not aborted by close')
  t.is(auto.local.length, first, 'the value landed once')
})

test('batch - flush shares an early lifetime rejection across a later close', async function (t) {
  const auto = await create(t)
  const batch = auto.batch()
  await batch.append(encode({ value: 'never' }))
  await auto.close()

  const first = batch.flush()
  await t.exception(first, /closed/i)

  await batch.close()
  t.is(batch.flush(), first, 'a later flush shares the first rejection')

  const untouched = auto.batch()
  await untouched.close()
  const closed = untouched.flush()
  await t.exception(closed, /closed/i)
  t.is(untouched.flush(), closed, 'an immediate batch-closed rejection is cached too')
})
