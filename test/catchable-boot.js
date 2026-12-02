const test = require('brittle')
const Corestore = require('corestore')
const Autobee = require('../')
const { apply, encode, within } = require('./helpers')

// A boot failure (here: encrypted but the encryption key resolves null, as
// happens when a room is opened before its local state is durable) must reject
// ready() and must NOT escape as an uncaught rejection from the internal
// _bootGuard.ready() awaiters (bee preload, _bootOnline, _bump, wakeup).
test('boot failure is catchable via ready()', async function (t) {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())

  const auto = new Autobee(store, {
    apply,
    encrypted: true,
    encryptionKey: Promise.resolve(null)
  })
  auto.on('error', () => {})

  await t.exception(auto.ready(), 'ready() rejects on boot failure')

  // give any stray internal rejections a chance to fire - if the fix is missing
  // an uncaught rejection here aborts the whole test run. These are already-
  // pending promise chains (not waiting on further I/O), so a few macrotask
  // ticks drain them without needing a fixed wall-clock sleep.
  for (let i = 0; i < 10; i++) await new Promise(setImmediate)

  await auto.close()
  t.pass('no uncaught rejection escaped the failed boot')
})

// wakeup is a host-facing API like append, so a failed boot surfaces there too
test('wakeup after failed boot rejects with the boot error', async function (t) {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())

  const auto = new Autobee(store, {
    apply,
    encrypted: true,
    encryptionKey: Promise.resolve(null)
  })
  auto.on('error', () => {})

  await t.exception(auto.ready())

  await t.exception(
    auto.wakeup({
      key: store.createKeyPair ? (await store.createKeyPair('x')).publicKey : Buffer.alloc(32),
      length: 1
    }),
    'wakeup rejects with the boot error'
  )

  await auto.close()
})

// Operations already waiting on the boot guard (and on the acquisition behind
// it) must see the boot error, not the closed error their automatic close
// raises first.
test('boot failure reaches an already-pending append and batch acquisition', async function (t) {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())

  const gate = Promise.withResolvers()

  const auto = new Autobee(store.session(), null, {
    apply,
    encrypted: true,
    encryptionKey: Promise.resolve(null),
    wait: () => gate.promise
  })
  auto.on('error', () => {})

  const first = auto.batch()
  const firstOpening = first.ready().then(
    () => null,
    (err) => err
  )
  const firstAppend = first.append(encode({ value: 'first' })).then(
    () => null,
    (err) => err
  )
  const queued = auto.batch()
  const queuedOpening = queued.ready().then(
    () => null,
    (err) => err
  )
  const publicAppend = auto.append(encode({ value: 'public' })).then(
    () => null,
    (err) => err
  )
  const ready = auto.ready().then(
    () => null,
    (err) => err
  )

  // let the acquisition drain its microtasks before boot is failed
  await new Promise(setImmediate)
  t.absent(auto.local, 'boot is still blocked')
  gate.resolve()

  const results = await within(
    Promise.all([ready, firstOpening, firstAppend, queuedOpening, publicAppend])
  )

  for (const [i, err] of results.entries()) {
    t.ok(
      err && /Encryption key is expected/.test(err.message),
      `operation ${i} sees the boot error`
    )
  }

  await auto.close()
})

// A failure after the boot guard has already opened (here at the acking step)
// must still reach operations that were pending behind it, instead of their
// automatic close masking it with a plain closure.
test('a failure after the boot guard opens reaches pending appends', async function (t) {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())

  const gate = Promise.withResolvers()

  const auto = new Autobee(store.session(), null, {
    apply,
    bootstrapWeight: 3,
    wait: () => gate.promise
  })
  auto.on('error', () => {})

  auto._updateAcking = () => {
    throw new Error('acking failed')
  }

  // keep the flush in preparation, so it is still pending when the late boot
  // failure closes the db
  auto._collectApprovals = () => new Promise(() => {})

  const batch = auto.batch()
  const appending = batch.append(encode({ value: 'pending' })).then(
    () => null,
    (err) => err
  )
  const flushing = batch.flush().then(
    () => null,
    (err) => err
  )
  const ready = auto.ready().then(
    () => null,
    (err) => err
  )

  await new Promise(setImmediate)
  t.absent(auto.local, 'boot is still blocked')
  gate.resolve()

  const results = await within(Promise.all([ready, appending, flushing]))

  for (const [i, err] of results.entries()) {
    t.is(err && err.message, 'acking failed', `operation ${i} sees the original failure`)
  }

  await within(auto.close())
})
