const test = require('brittle')
const crypto = require('hypercore-crypto')
const ID = require('hypercore-id-encoding')
const b4a = require('b4a')
const ProtomuxWakeup = require('protomux-wakeup')
const {
  create,
  replicate,
  replicateAndSync,
  sync,
  same,
  encode,
  decode,
  waitFor
} = require('./helpers')

function randomWriters(n) {
  const keys = []
  for (let i = 0; i < n; i++) keys.push(crypto.keyPair().publicKey)
  return keys
}

// 128 real members fill the default ordinary cap, the target joins them last
async function addCapMembers(admin, target) {
  const fillers = randomWriters(128)
  const values = fillers.map((key) => encode({ addWriter: ID.encode(key) }))
  values.push(encode({ addWriter: target.local.id, weight: 1 }))
  await admin.append(values)
  return fillers
}

function deadline(promise, ms, message) {
  let timer = null
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function length(auto, key) {
  const info = await auto.system.get(key)
  return info ? info.length : 0
}

test('untrusted-writers - an untrusted peer drops new writers past the limit', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key, { isTrusted: () => false })
  auto2.writers.maxUntrustedWriters = 3
  const auto3 = await create(t, auto1.key)

  const keys = randomWriters(3)
  for (const key of keys) await auto1.append(encode({ addWriter: ID.encode(key) }))
  await auto1.append(encode({ addWriter: auto3.local.id }))
  await replicateAndSync(auto1, auto2, auto3)

  t.ok(auto1.stats.writersOpened >= 4, 'the writer opened them all')
  t.ok(auto2.writers.size <= 3, 'never more than the budget tracked at once')

  for (const key of keys) {
    const info = await auto2.system.get(key)
    t.ok(info && !info.isRemoved && info.maxWeight > 0, 'the system still records the writer')
  }

  await auto3.append(encode({ msg: 'seen by the mirror' }))
  await replicateAndSync(auto1, auto2, auto3)

  t.is(await length(auto2, auto3.local.key), 1, 'the mirror follows the dropped writer')
})

test('untrusted-writers - a trusted peer opens past the limit', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  auto2.writers.maxUntrustedWriters = 2

  const keys = randomWriters(3)
  for (const key of keys) await auto1.append(encode({ addWriter: ID.encode(key) }))
  await replicateAndSync(auto1, auto2)

  t.ok(auto2.stats.writersOpened >= 4, 'the limit does not apply to trusted peers')
  t.ok(auto2.stats.writersClosed <= auto2.stats.writersOpened, 'closes never exceed opens')

  await auto2.close()

  t.is(auto2.stats.writersClosed, auto2.stats.writersOpened, 'every opened writer is closed')
})

test('untrusted-writers - a stalled mirror fast-forwards once the admin moves on', async function (t) {
  const admin = await create(t, {
    mostRecentTrusted: () => ({ key: admin.local.key, length: admin.local.length })
  })

  const writers = []
  for (let i = 0; i < 4; i++) writers.push(await create(t, admin.key))

  for (const w of writers) await admin.append(encode({ addWriter: w.local.id }))
  await replicateAndSync(admin, ...writers)

  for (const w of writers) await w.append(encode({ msg: 'from ' + w.local.id }))
  await replicateAndSync(admin, ...writers)

  await admin.append(encode({ msg: 'links them all' }))

  // trust nothing at first so the mirror applies rather than fast-forwards
  let trustAdmin = false
  const mirror = await create(t, admin.key, {
    isTrusted: (key) => trustAdmin && b4a.equals(key, admin.local.key)
  })
  mirror.writers.maxUntrustedWriters = 3

  const done = replicate(admin, mirror)

  for (let i = 0; i < 5; i++) {
    await mirror.update()
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  t.ok(mirror.writers.size <= 3, 'the mirror is at its limit')
  t.ok((await length(mirror, admin.local.key)) < admin.local.length, 'and stalled behind the admin')

  const moved = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no fast-forward')), 10_000)
    mirror.once('move-to', () => {
      clearTimeout(timer)
      resolve()
    })
  })

  trustAdmin = true
  for (let i = 0; i < 40; i++) await admin.append(encode({ value: 'fix ' + i }))

  await t.execution(moved, 'the mirror fast-forwarded')
  await sync(admin, mirror)

  t.ok(await same(admin, mirror), 'the mirror converged on the admin')

  await done()
})

// a full ordinary table hides a trusted head only from this reader: one wire
// announcement of its key and length is enough to land it
test('untrusted-writers - a full table lands a trusted head from one wakeup', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const mirror = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, target.local.key)
  })

  // the members are real: the admin records all of them, target included
  const fillers = await addCapMembers(admin, target)

  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  for (const key of fillers) mirror.writers.wakeup(key, 1)
  t.is(mirror.writers.maxUntrustedWriters, 128, 'ordinary writer cap')
  t.is(mirror.writers.size, 128, 'the table is occupied')
  t.is(await mirror.isLocalTrusted(), false, 'the reader is a real nonadmin')
  t.absent(mirror.writers.get(target.local.key), 'the target did not get a writer')

  // data replication without the target's own wakeup session, so the one
  // announcement below is the only external hint it gets
  const data = target.store.replicate(true)
  const stream = mirror.replicate(false)
  data.pipe(stream).pipe(data)
  t.teardown(() => {
    data.destroy()
    stream.destroy()
  })

  const wakeup = new ProtomuxWakeup()
  t.teardown(() => wakeup.destroy())
  wakeup.addStream(data)

  const unrelated = crypto.keyPair().publicKey
  let announced = 0
  wakeup.session(target.wakeupCapability.key, {
    discoveryKey: target.wakeupCapability.discoveryKey,
    onpeeractive(peer, session) {
      if (announced++ > 0) return
      session.announce(peer, [
        { key: unrelated, length: 1 },
        { key: target.local.key, length: target.local.length }
      ])
    }
  })

  const landed = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 10_000)
    mirror.once('move-to', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })

  t.ok(landed, 'the one announcement landed the head')
  t.is(announced, 1, 'no second hint was needed')
  t.absent(mirror.writers.get(target.local.key), 'discovery did not add the target writer')
  t.absent(mirror.writers.get(unrelated), 'the unrelated key stayed untrusted')
  t.is(mirror.writers.size, 128, 'no ordinary slot was evicted')
  t.is(mirror.stats.fastForwards, 1, 'one ordinary fast-forward landed')

  await waitFor(async () => {
    const entry = await mirror.view.get(b4a.from('latest'))
    return entry !== null && decode(entry.value).target === 39
  })

  t.pass('the trusted user value is visible')
})

// the reader has no link to the author: the relay lands the authored head in
// its full table and its automatic announcement carries the reader to it
test('untrusted-writers - a relayed authored head lands on both sides at the cap', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const relay = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, target.local.key)
  })
  const reader = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, target.local.key)
  })

  const fillers = await addCapMembers(admin, target)
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, relay)
  await replicateAndSync(admin, reader)

  t.is(relay.writers.maxUntrustedWriters, 128, 'the relay keeps the default ordinary cap')
  t.is(reader.writers.maxUntrustedWriters, 128, 'the reader keeps the default ordinary cap')
  t.absent(await relay.isLocalTrusted(), 'the relay is a real nonadmin')
  t.absent(await reader.isLocalTrusted(), 'the reader is a real nonadmin')

  const reference = reader._workingView.view
  t.ok(await reader.trusted.isTrusted(target.local.key, reference), 'the reader trusts the author')
  t.absent(
    await reader.trusted.isTrusted(relay.local.key, reference),
    'the reader does not trust the relay'
  )

  const relayStart = { size: relay.writers.size, opened: relay.stats.writersOpened }
  const readerStart = { size: reader.writers.size, opened: reader.stats.writersOpened }

  for (const key of fillers) relay.writers.wakeup(key, 1)
  for (const key of fillers) reader.writers.wakeup(key, 1)

  t.is(relay.writers.size, 128, 'the relay sits exactly at the default cap')
  t.is(reader.writers.size, 128, 'the reader sits exactly at the default cap')

  // the admitted fillers open their real cores; the rest were refused a slot
  const relayAdded = relay.writers.size - relayStart.size
  const readerAdded = reader.writers.size - readerStart.size

  await waitFor(() => relay.stats.writersOpened >= relayStart.opened + relayAdded, {
    timeout: 5000
  })
  await waitFor(() => reader.stats.writersOpened >= readerStart.opened + readerAdded, {
    timeout: 5000
  })

  const relayBefore = {
    opened: relay.stats.writersOpened,
    applies: relay.stats.applies,
    fastForwards: relay.stats.fastForwards
  }
  const readerBefore = {
    opened: reader.stats.writersOpened,
    applies: reader.stats.applies,
    fastForwards: reader.stats.fastForwards
  }

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  t.absent(relay.writers.get(target.local.key), 'the relay tracks no author Writer')
  t.absent(reader.writers.get(target.local.key), 'the reader tracks no author Writer')

  let relayMove = null
  let readerMove = null
  const relayMoved = new Promise((resolve) => {
    relay.once('move-to', (to) => {
      relayMove = to
      resolve(to)
    })
  })
  const readerMoved = new Promise((resolve) => {
    reader.once('move-to', (to) => {
      readerMove = to
      resolve(to)
    })
  })

  // the links are torn down even if a bounded wait below rejects
  const stopRelayReader = replicate(relay, reader)
  t.teardown(stopRelayReader)

  const stopTargetRelay = replicate(relay, target)
  t.teardown(stopTargetRelay)

  await deadline(
    Promise.all([relayMoved, readerMoved]),
    10_000,
    'both sides did not move before the preload'
  )

  t.ok(relayMove !== null, 'the relay moved')
  t.ok(readerMove !== null, 'the reader moved without an author link')

  // the reader has no author link, so the relay has to hold the landed view
  const landed = relay.system.view
  const preload = relay.store.get({
    key: landed.key,
    encryption: relay.encryptionKey ? relay.getViewEncryption() : null
  })
  t.teardown(() => preload.close(), { order: -1 })

  await preload.ready()
  await deadline(
    preload.download({ start: 0, end: landed.length }).done(),
    10_000,
    'the relay view never arrived'
  )

  t.is(preload.contiguousLength, landed.length, 'the relay holds the landed view')

  t.alike(reader.system.view, landed, 'the reader landed on the relayed view')

  const entry = await deadline(
    reader.view.get(b4a.from('latest')),
    10_000,
    'the landed value never became readable'
  )

  t.ok(entry !== null, 'the reader found the latest value')
  if (entry !== null) {
    t.alike(decode(entry.value), { target: 39 }, 'the reader sees the authored tip')
  }

  await preload.close()

  t.absent(relay.writers.get(target.local.key), 'the relay still tracks no author Writer')
  t.absent(reader.writers.get(target.local.key), 'the reader still tracks no author Writer')
  t.is(relay.stats.writersOpened, relayBefore.opened, 'the relay opened no Writer')
  t.is(reader.stats.writersOpened, readerBefore.opened, 'the reader opened no Writer')
  t.is(relay.stats.fastForwards - relayBefore.fastForwards, 1, 'the relay landed one head')
  t.is(reader.stats.fastForwards - readerBefore.fastForwards, 1, 'the reader landed one head')
  t.is(relay.stats.applies, relayBefore.applies, 'the relay applied nothing in between')
  t.is(reader.stats.applies, readerBefore.applies, 'the reader applied nothing in between')

  const reached = relay._wakeup._reached
  t.ok(reached && b4a.equals(reached.key, target.local.key), 'the relay advertised the author')
  t.is(reached.length, target.local.length, 'the relay advertised the signed tip')
})

// a sparse core can learn a newer signed length while the older tip is still
// being fetched: the pending read is preempted so the newer tip is not masked
test('untrusted-writers - signed growth preempts a pending direct tip read', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers } = directRig(t, key, { length: 2 })

  core.blocks.set(0, core.block(1))

  ff.announceDirect(2)

  await t.execution(
    waitFor(() => ff.directWatcher && ff.directWatcher.activeRequests.length === 1),
    'one pending tip read'
  )

  const watcher = ff.directWatcher
  t.ok(watcher, 'the seat read the signed tip')
  if (watcher === undefined) return

  t.is(watcher.length, 2, 'the older signed tip is being read')

  core.append(core.block(2))

  await t.execution(
    waitFor(() => ff.head !== null && ff.head.length === 3),
    'the newer signed tip is read'
  )

  t.alike(core.cancelled, [1], 'the pending read was preempted')
  t.is(watcher.length, 3, 'the past read did not mask the new tip')
  t.is(writers.released.length, 0, 'the signed append did not release the seat')
})

// an append that lands after the read loop's last look but before the reading
// flag is cleared cannot start a read itself: the settle must pick it up
test('untrusted-writers - signed growth appended while a tip read settles is not dropped', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers } = directRig(t, key, { length: 2 })

  ff.announceDirect(2)

  await waitFor(() => ff.directWatcher && ff.directWatcher.activeRequests.length === 1)

  const watcher = ff.directWatcher
  t.ok(watcher, 'the seat reads the signed tip')
  if (watcher === undefined) return

  t.ok(core.settle(1, core.block(2)), 'the older tip was read')

  // the loop takes the block and returns, its settle callback has not run yet
  await Promise.resolve()

  t.is(ff.head !== null ? ff.head.length : 0, 2, 'the older tip landed first')

  core.append(core.block(3))

  t.is(watcher.reading, true, 'the append arrives before the reading flag is cleared')

  await t.execution(
    waitFor(() => ff.head !== null && ff.head.length === 3),
    'the append that lost the flag race is still read'
  )

  t.is(watcher.length, 3, 'the newer signed tip was read')
  t.is(
    core.reads.filter((index) => index === 2).length,
    1,
    'the settle dispatched exactly one read for the growth'
  )
  t.is(writers.released.length, 0, 'the seat was not released')
})

// the same author can announce again while an older tip is being read: the
// older completion must not spend the newer signal
test('untrusted-writers - an older tip read cannot spend a newer announce', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers } = directRig(t, key, { length: 2 })

  ff.announceDirect(2)

  await waitFor(() => ff.directWatcher && ff.directWatcher.activeRequests.length === 1)

  const watcher = ff.directWatcher
  t.ok(watcher, 'the seat reads the signed tip')
  if (watcher === undefined) return

  // a positive wakeup beyond the verified tip, while its block is in flight
  ff.announceDirect(5)
  t.is(watcher.openingHint, 5, 'the newer announce is ahead of the tip')

  t.ok(core.settle(1, core.block(2)), 'the older tip was read')

  await waitFor(() => ff.head !== null && ff.head.length === 2)
  await waitFor(() => watcher.reading === false)

  t.is(watcher.openingHint, 5, 'the older completion did not spend the newer announce')
  t.is(writers.released.length, 0, 'the seat was not released')
  t.is(writers.graces.length, 0, 'the completion did not start a grace')
})

// an append is the observation of its length: an announce that comes after it
// is not spent by the read of that already-seen length
test('untrusted-writers - an announce after a signed append survives its read', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core } = directRig(t, key, { length: 2 })

  ff.announceDirect(2)

  await waitFor(() => ff.directWatcher && ff.directWatcher.activeRequests.length === 1)

  const watcher = ff.directWatcher
  t.ok(watcher, 'the seat reads the signed tip')
  if (watcher === undefined) return

  // the signed length grows, the newer tip block is not here yet
  core.grow()

  // the same author announces again before the newer tip is read
  ff.announceDirect(5)
  t.is(watcher.openingHint, 5, 'the newer announce is ahead of the tip')

  await waitFor(() => ff.directWatcher.activeRequests.some((request) => request.index === 2))
  t.ok(core.settle(2, core.block(3)), 'the newer tip was read')

  await waitFor(() => ff.head !== null && ff.head.length === 3)
  await waitFor(() => watcher.reading === false)

  t.is(watcher.openingHint, 5, 'the append observation did not spend the newer announce')
})

// signed growth to an intermediate tip is not the announced goal: it must not
// spend an announce that is still ahead of the verified tip
test('untrusted-writers - an intermediate signed tip does not spend a higher announce', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers } = directRig(t, key, { length: 1 })

  core.blocks.set(0, core.block(1))

  ff.announceDirect(1)

  await waitFor(
    () => ff.directWatcher !== null && ff.directWatcher.reading === false && ff.head !== null
  )

  const watcher = ff.directWatcher
  t.ok(watcher, 'the seat read the verified tip')
  if (watcher === undefined) return

  ff.announceDirect(4)
  t.is(watcher.openingHint, 4, 'the announce is ahead of the verified tip')

  core.append(core.block(2))

  await waitFor(() => ff.head !== null && ff.head.length === 2)
  await waitFor(() => watcher.reading === false)

  t.is(watcher.openingHint, 4, 'the intermediate tip kept the higher announce')
  t.is(writers.released.length, 0, 'the seat was not released')
  t.is(writers.graces.length, 0, 'the intermediate tip did not start a grace')
})

// a grace that starts while an older tip is being read is not cancelled by
// that already-started read completing
test('untrusted-writers - an older tip read cannot cancel a newer grace', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers } = directRig(t, key, { length: 2 })

  ff.announceDirect(2)

  await waitFor(() => ff.directWatcher && ff.directWatcher.activeRequests.length === 1)

  const watcher = ff.directWatcher
  t.ok(watcher, 'the seat reads the signed tip')
  if (watcher === undefined) return

  // a landing for an earlier head starts the one bounded grace meanwhile
  t.is(watcher.graceFor(), true, 'the post-landing grace started')

  t.ok(core.settle(1, core.block(2)), 'the older tip was read')

  // the read returns well before the grace timer can fire
  await Promise.resolve()

  t.is(ff.head !== null ? ff.head.length : 0, 2, 'the older tip landed')
  t.ok(watcher.grace !== null, 'the older read completing kept the grace')

  await t.execution(
    waitFor(() => writers.graces.length === 1, { timeout: 1000 }),
    'the grace ran'
  )

  t.is(watcher.grace, null, 'the timer cleared itself')
  t.is(writers.graces[0], watcher, 'the grace ran once for the landing it guarded')
})

// a hint that arrives while the direct core opens must survive intermediate
// signed landings: one fixed grace runs from the first landing until the
// announced tip is fulfilled
test('untrusted-writers - an opening hint keeps its one grace through signed 2 -> 3 -> 5', async function (t) {
  const key = crypto.keyPair().publicKey
  let release = null
  const ready = new Promise((resolve) => {
    release = resolve
  })
  const { ff, core, writers } = directRig(t, key, {
    length: 2,
    ready,
    immediate: true,
    active: true
  })

  core.blocks.set(1, core.block(2, encode({ target: 1 })))

  ff.announceDirect(5)

  await waitFor(() => ff.directWatcher !== null)
  t.is(ff.directWatcher.core, null, 'the hint arrives while the core opens')

  release()
  await waitFor(() => ff.head !== null && ff.head.length === 2)
  t.alike(decode(ff.head.op.value), { target: 1 }, 'the cached signed value was read')

  const watcher = ff.directWatcher
  await writers.fastForwarded(ff, { key, length: 2 })

  t.is(ff.directWatcher, watcher, 'the cached tip landing kept the direct seat')
  if (ff.directWatcher !== watcher) return
  t.ok(watcher.grace !== null, 'one bounded grace followed the opening hint')

  const grace = watcher.grace

  core.append(core.block(3, encode({ target: 2 })))

  await waitFor(() => ff.head !== null && ff.head.length === 3)
  t.alike(decode(ff.head.op.value), { target: 2 }, 'the intermediate signed tip was read')
  t.is(watcher.grace, grace, 'the intermediate signed read kept the one deadline')
  t.is(watcher.openingHint, 5, 'the announced tip is still ahead')

  await writers.fastForwarded(ff, { key, length: 3 })

  t.is(ff.directWatcher, watcher, 'the intermediate landing kept the direct seat')
  if (ff.directWatcher !== watcher) return
  t.is(watcher.grace, grace, 'the intermediate landing did not renew the deadline')

  core.append(core.block(4, encode({ target: 3 })))
  core.append(core.block(5, encode({ target: 4 })))

  await waitFor(() => ff.head !== null && ff.head.length === 5)
  t.alike(decode(ff.head.op.value), { target: 4 }, 'the announced signed tip was read')
  t.is(watcher.openingHint, 0, 'the signed goal fulfilled the announce')
  t.is(watcher.grace, grace, 'fulfilment kept the running deadline until the landing')

  await writers.fastForwarded(ff, { key, length: 5 })
  t.absent(ff.directWatcher, 'the fulfilled landing consumed the seat')
  t.absent(writers.hintedFastForwards.has(ff), 'the direct seat was released')
})

// a hint that arrives after the signed baseline was read follows the same
// intermediate growth without fetching the announced block
test('untrusted-writers - an announce after opening keeps its grace through signed 2 -> 3 -> 5', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers } = directRig(t, key, {
    length: 2,
    immediate: true,
    active: true
  })

  core.blocks.set(1, core.block(2, encode({ target: 1 })))

  ff.announceDirect(2)

  await waitFor(() => ff.head !== null && ff.head.length === 2)
  t.alike(decode(ff.head.op.value), { target: 1 }, 'the opening signed tip was read')

  const watcher = ff.directWatcher
  t.is(watcher.openingHint, 0, 'the opening hint was already fulfilled')

  ff.announceDirect(5)

  t.absent(core.reads.includes(4), 'the announced block was not demanded')

  await writers.fastForwarded(ff, { key, length: 2 })

  const grace = watcher.grace
  t.ok(grace !== null, 'the announced hint started one grace')

  core.append(core.block(3, encode({ target: 2 })))
  await waitFor(() => ff.head !== null && ff.head.length === 3)

  t.is(watcher.grace, grace, 'the intermediate signed read kept the deadline')

  await writers.fastForwarded(ff, { key, length: 3 })
  t.is(ff.directWatcher, watcher, 'the intermediate landing kept the direct seat')
  if (ff.directWatcher !== watcher) return

  core.append(core.block(4, encode({ target: 3 })))
  core.append(core.block(5, encode({ target: 4 })))

  await waitFor(() => ff.head !== null && ff.head.length === 5)
  t.alike(decode(ff.head.op.value), { target: 4 }, 'the announced signed tip was read')
  t.is(watcher.openingHint, 0, 'the signed goal fulfilled the announce')
  t.is(watcher.grace, grace, 'fulfilment kept the running deadline until the landing')

  await writers.fastForwarded(ff, { key, length: 5 })
  t.absent(ff.directWatcher, 'the fulfilled landing consumed the seat')
  t.absent(writers.hintedFastForwards.has(ff), 'the direct seat was released')
})

// only the largest length matters: a smaller hint after it must not downgrade
// an opening that is still ahead of the cached signed tip
test('untrusted-writers - the largest opening hint is the one that counts', async function (t) {
  const key = crypto.keyPair().publicKey
  let release = null
  const ready = new Promise((resolve) => {
    release = resolve
  })
  const { ff, core, writers } = directRig(t, key, {
    length: 4,
    ready,
    immediate: true,
    active: true
  })

  core.blocks.set(3, core.block(4))

  ff.announceDirect(3)
  ff.announceDirect(5)
  ff.announceDirect(4)

  release()
  await waitFor(() => ff.head !== null && ff.head.length === 4)

  const watcher = ff.directWatcher
  await writers.fastForwarded(ff, { key, length: 4 })

  t.is(ff.directWatcher, watcher, 'the largest opening hint kept the seat')
  if (ff.directWatcher !== watcher) return
  t.ok(watcher.grace !== null, 'the largest hint is ahead of the signed baseline')
})

// an opening hint the signed tip already fulfils is not unauthenticated work
test('untrusted-writers - a fulfilled opening hint gets no grace', async function (t) {
  const key = crypto.keyPair().publicKey
  let release = null
  const ready = new Promise((resolve) => {
    release = resolve
  })
  const { ff, core, writers } = directRig(t, key, {
    length: 5,
    ready,
    immediate: true,
    active: true
  })

  core.blocks.set(4, core.block(5))

  ff.announceDirect(5)

  release()
  await waitFor(() => ff.head !== null && ff.head.length === 5)

  const watcher = ff.directWatcher
  await writers.fastForwarded(ff, { key, length: 5 })

  t.absent(ff.directWatcher, 'the fulfilled opening was consumed')
  t.is(watcher.graced, false, 'a fulfilled opening gets no grace')
  t.is(watcher.grace, null, 'no timer was started')
})

// a shared ordinary candidate can land while the direct core is still opening:
// the opening hint seeds one grace that intermediate signed landings keep
test('untrusted-writers - a shared landing keeps one hint through signed growth', async function (t) {
  const key = crypto.keyPair().publicKey
  let release = null
  const ready = new Promise((resolve) => {
    release = resolve
  })
  const { ff, core, writers } = directRig(t, key, {
    length: 2,
    ready,
    immediate: true,
    active: true
  })

  core.blocks.set(1, core.block(2, encode({ target: 1 })))

  ff.announceDirect(5)
  await waitFor(() => ff.directWatcher !== null)

  const watcher = ff.directWatcher
  t.is(watcher.core, null, 'the shared candidate lands while the core opens')

  await writers.fastForwarded(ff, { key, length: 2 })

  t.is(ff.directWatcher, watcher, 'the shared landing kept the direct seat')
  if (ff.directWatcher !== watcher) return
  t.ok(watcher.grace !== null, 'the reached length seeded one bounded grace')

  const grace = watcher.grace

  release()
  await waitFor(() => ff.head !== null && ff.head.length === 2)
  t.alike(decode(ff.head.op.value), { target: 1 }, 'the equal cached value was read')
  t.is(watcher.grace, grace, 'the equal cached read kept the deadline')

  core.append(core.block(3, encode({ target: 2 })))

  await waitFor(() => ff.head !== null && ff.head.length === 3)
  t.alike(decode(ff.head.op.value), { target: 2 }, 'the intermediate signed tip was read')
  t.is(watcher.grace, grace, 'the intermediate signed read kept the deadline')

  await writers.fastForwarded(ff, { key, length: 3 })

  t.is(ff.directWatcher, watcher, 'the intermediate landing kept the direct seat')
  if (ff.directWatcher !== watcher) return
  t.is(watcher.grace, grace, 'the intermediate landing did not renew the deadline')

  core.append(core.block(4, encode({ target: 3 })))
  core.append(core.block(5, encode({ target: 4 })))

  await waitFor(() => ff.head !== null && ff.head.length === 5)
  t.alike(decode(ff.head.op.value), { target: 4 }, 'the announced signed tip was read')
  t.is(watcher.openingHint, 0, 'the signed goal fulfilled the announce')
  t.is(watcher.grace, grace, 'fulfilment kept the running deadline until the landing')

  await writers.fastForwarded(ff, { key, length: 5 })
  t.absent(ff.directWatcher, 'the newer signed landing consumed the seat')
  t.absent(writers.hintedFastForwards.has(ff), 'the direct seat was released')
})

// the deadline starts at the first landing an unmet announce outlives, even
// when signed work beyond that landing was already read
test('untrusted-writers - a first landing arms the deadline despite signed progress ahead', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers, watcher } = await hintedRig(t, key, { timeout: 200 })

  // the newer signed work is read before the first landing goes through
  core.append(core.block(3, encode({ target: 2 })))
  await waitFor(() => ff.head !== null && ff.head.length === 3)

  await writers.fastForwarded(ff, { key, length: 2 })

  t.is(ff.directWatcher, watcher, 'the first landing kept the direct seat')
  if (ff.directWatcher !== watcher) return
  t.ok(watcher.grace !== null, 'the first applicable landing armed the deadline')

  const grace = watcher.grace

  await writers.fastForwarded(ff, { key, length: 3 })

  t.is(ff.directWatcher, watcher, 'the intermediate landing kept the direct seat')
  if (ff.directWatcher !== watcher) return
  t.is(watcher.grace, grace, 'the intermediate landing did not renew the deadline')

  ff.announceDirect(9)
  t.is(watcher.grace, grace, 'a higher announce did not renew the deadline')

  await t.execution(
    waitFor(() => !writers.hintedFastForwards.has(ff), { timeout: 2000 }),
    'the fixed deadline released the seat once no landable work remained'
  )

  t.absent(ff.directWatcher, 'the expired seat was detached')
  t.is(watcher.graced, true, 'only one grace was ever granted')
})

// a fixed deadline is not renewed by later landings: signed progress that
// stops below the goal releases the seat, and a stale higher announce cannot
// strand it
test('untrusted-writers - one grace expires when signed progress stops below the goal', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers, watcher } = await expiryRig(t, key, { timeout: 300 })

  t.ok(watcher.grace !== null, 'the unmet hint started one grace')
  const grace = watcher.grace

  core.append(core.block(3, encode({ target: 2 })))
  await waitFor(() => ff.head !== null && ff.head.length === 3)
  await writers.fastForwarded(ff, { key, length: 3 })

  t.is(watcher.grace, grace, 'the intermediate landing kept the same deadline')

  // a stale, higher announce cannot renew the deadline or strand the seat
  ff.announceDirect(9)
  t.is(watcher.grace, grace, 'a higher announce did not renew the deadline')

  await t.execution(
    waitFor(() => !writers.hintedFastForwards.has(ff), { timeout: 2000 }),
    'the fixed deadline released the seat'
  )

  t.is(ff.directWatcher, null, 'the expired grace released the direct seat')
  t.is(watcher.grace, null, 'the expired timer cleared itself')
  t.is(watcher.graced, true, 'only one grace was ever granted')
})

// the signed tip may reach the announced goal after a grace began without ever
// producing landable work: the original deadline must still clean the seat up
// instead of the fulfilled goal cancelling it
test('untrusted-writers - a fulfilled grace still cleans up settled work', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers, watcher } = await expiryRig(t, key, { timeout: 200 })

  const grace = watcher.grace
  t.ok(grace !== null, 'the unmet hint started one grace')

  // the signed tip reaches the goal, but the appended blocks carry no views
  for (let i = 0; i < 3; i++) core.append(core.block(5, null, null))
  await waitFor(() => watcher.openingHint === 0 && watcher.reading === false)

  t.is(watcher.grace, grace, 'the fulfilled goal kept the original deadline')

  await t.execution(
    waitFor(() => !writers.hintedFastForwards.has(ff), { timeout: 2000 }),
    'the deadline released the settled seat'
  )

  t.absent(ff.directWatcher, 'the settled direct seat was detached')
  t.is(watcher.graced, true, 'only one grace was ever granted')
})

// expiry releases a signed tip that was already read but is naturally below the
// fast-forward gap: there is no landing to wait for
test('untrusted-writers - expiry releases a read signed tip below the gap', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers, watcher } = await expiryRig(t, key, { timeout: 100 })

  core.append(core.block(3, encode({ target: 2 })))
  await waitFor(() => ff.head !== null && ff.head.length === 3)
  await waitFor(() => watcher.reading === false)

  t.is(watcher.landed, 2, 'the latest landing is still the older head')

  await t.execution(
    waitFor(() => watcher.expired, { timeout: 2000 }),
    'the fixed deadline expired'
  )

  await t.execution(
    waitFor(() => !writers.hintedFastForwards.has(ff), { timeout: 2000 }),
    'the sub-gap signed tip did not keep the seat'
  )

  t.absent(ff.directWatcher, 'the expired seat was detached')
  t.is(watcher.grace, null, 'the expired timer cleared itself')
  t.is(watcher.graced, true, 'only one grace was ever granted')
})

// ordinary signed metadata moves the tip but gives it no views to land
test('untrusted-writers - expiry releases ordinary signed metadata', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers, watcher } = await expiryRig(t, key, { timeout: 100 })

  core.append(core.block(3, null, null))
  await waitFor(() => watcher.length === 3 && watcher.reading === false)

  t.is(watcher.core.length, 3, 'the signed tip moved on')
  t.is(ff.head.length, 2, 'the ordinary block produced no new head')

  await t.execution(
    waitFor(() => watcher.expired, { timeout: 2000 }),
    'the fixed deadline expired'
  )

  await t.execution(
    waitFor(() => !writers.hintedFastForwards.has(ff), { timeout: 2000 }),
    'the ordinary signed metadata did not keep the seat'
  )

  t.absent(ff.directWatcher, 'the expired seat was detached')
})

// a read of a legitimate newer signed tip is real work until it settles
test('untrusted-writers - expiry waits for an in-flight signed tip read', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers, watcher } = await expiryRig(t, key, {
    immediate: false,
    timeout: 100
  })

  // a newer signed tip is on its way: the block is not here yet
  core.grow()
  await waitFor(() => watcher.activeRequests.length === 1)

  await t.execution(
    waitFor(() => watcher.expired, { timeout: 2000 }),
    'the fixed deadline expired'
  )

  t.ok(watcher.reading, 'the newer signed tip is still being read')
  t.ok(writers.hintedFastForwards.has(ff), 'the in-flight read kept the seat')

  t.ok(core.settle(2, core.block(3, encode({ target: 2 }))), 'the newer tip was read')

  await t.execution(
    waitFor(() => !writers.hintedFastForwards.has(ff), { timeout: 2000 }),
    'the settled read released the seat below the gap'
  )

  t.absent(ff.directWatcher, 'the expired seat was detached')
  t.is(watcher.grace, null, 'the expired timer cleared itself')
})

// a ready inflated head beyond the latest landing can still land after the
// deadline, and its landing spends the seat without another grace
test('untrusted-writers - an expired grace keeps only ready landable work', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, writers, watcher } = await expiryRig(t, key, { timeout: 100 })

  // an eligible head is already inflated beyond the latest landing
  ff.inflated = { head: { key, length: 3 }, length: 3, flushes: 3, version: 4 }

  await t.execution(
    waitFor(() => watcher.expired, { timeout: 2000 }),
    'the fixed deadline expired'
  )

  t.ok(writers.hintedFastForwards.has(ff), 'the ready head kept the seat')
  t.is(watcher.grace, null, 'the expired timer cleared itself')
  t.absent(writers.get(key), 'the deadline check opened no Writer')

  await writers.fastForwarded(ff, { key, length: 3 })

  t.absent(ff.directWatcher, 'the landing spent the seat without another grace')
  t.absent(writers.hintedFastForwards.has(ff), 'the direct seat was released')
  t.is(watcher.graced, true, 'only one grace was ever granted')
  t.is(watcher.grace, null, 'no second deadline was armed')
})

// an inflation in flight is preserved until it settles; a failed one leaves no
// landable work and the expired seat is released then
test('untrusted-writers - expiry waits for an in-flight inflation', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers, watcher } = await expiryRig(t, key, { timeout: 100 })

  // the run is for a newer signed head than the one that landed
  core.append(core.block(3, encode({ target: 2 })))
  await waitFor(() => ff.head !== null && ff.head.length === 3)

  const run = {
    head: ff.head,
    cancelled: false,
    cancel() {},
    promise: Promise.resolve(null)
  }
  ff.inflating = run

  await t.execution(
    waitFor(() => watcher.expired, { timeout: 2000 }),
    'the fixed deadline expired'
  )

  t.ok(writers.hintedFastForwards.has(ff), 'the in-flight inflation kept the seat')

  ff.oninflated(run, null)

  t.absent(ff.directWatcher, 'the failed inflation released the seat')
  t.absent(writers.hintedFastForwards.has(ff), 'the direct seat was released')
  t.is(watcher.graced, true, 'only one grace was ever granted')
  t.is(watcher.grace, null, 'no second deadline was armed')
})

// the deadline may pass while the candidate is being landed: its cleanup makes
// the final decision, not the timer
test('untrusted-writers - an expired seat waits for its landing cleanup', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, writers, watcher } = await expiryRig(t, key, { timeout: 100 })

  writers.landing = ff

  await t.execution(
    waitFor(() => watcher.expired, { timeout: 2000 }),
    'the fixed deadline expired'
  )

  t.ok(writers.hintedFastForwards.has(ff), 'the landing cleanup held the seat')
  t.ok(watcher.expired, 'the deadline passed while the landing runs')

  await writers.fastForwarded(ff, { key, length: 2 })

  t.absent(ff.directWatcher, 'the cleanup released the seat once it settled')
  t.absent(writers.hintedFastForwards.has(ff), 'the direct seat was released')
  t.is(watcher.graced, true, 'only one grace was ever granted')
  t.is(watcher.grace, null, 'no second deadline was armed')

  writers.landing = null
})

// an already-applied coordinate can still name an author whose signed head
// moved on: at the cap the filtered hint nominates the key, never a Writer
test('untrusted-writers - a filtered stale hint nominates a newer signed head', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const mirror = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, target.local.key)
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))
  await replicateAndSync(target, mirror)

  const seen = await mirror.system.get(target.local.key)
  t.ok(seen && seen.length >= 40, 'the stale coordinate was applied before')

  // the author moves on, and the mirror stops tracking its Writer
  for (let i = 40; i < 80; i++) await target.append(encode({ target: i }))

  const targetWriter = mirror.writers.get(target.local.key)
  t.ok(targetWriter !== null, 'the mirror tracked the author')
  await targetWriter.close()
  mirror.writers.maxUntrustedWriters = mirror.writers.size

  t.absent(mirror.writers.get(target.local.key), 'the author is not tracked')

  const data = target.store.replicate(true)
  const stream = mirror.replicate(false)
  data.pipe(stream).pipe(data)
  t.teardown(() => {
    data.destroy()
    stream.destroy()
  })

  // the hint names a coordinate the system has already seen
  const nominated = []
  const hintFastForward = mirror.writers._hintFastForward.bind(mirror.writers)
  mirror.writers._hintFastForward = function (key, length) {
    nominated.push({ key, length })
    return hintFastForward(key, length)
  }

  mirror._wakeup.hint({ key: target.local.key, length: 40 })

  await t.execution(
    waitFor(
      async () => {
        const entry = await mirror.view.get(b4a.from('latest'))
        return entry !== null && decode(entry.value).target === 79
      },
      { timeout: 10_000 }
    ),
    'the newer signed head lands'
  )

  t.ok(
    nominated.some((n) => b4a.equals(n.key, target.local.key)),
    'the filtered hint nominated the author'
  )
  t.absent(mirror.writers.get(target.local.key), 'the nomination did not add a Writer')
  t.is(mirror.writers.size, mirror.writers.maxUntrustedWriters, 'the capped table is unchanged')

  const entry = await mirror.view.get(b4a.from('latest'))
  t.is(decode(entry.value).target, 79, 'the signed tip landed')
  t.absent(mirror.writers.get(target.local.key), 'discovery did not add the author')
})

test('untrusted-writers - concurrent hints for one trusted key keep one direct owner', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const pending = []

  const mirror = await create(t, admin.key, {
    isTrusted(key) {
      if (!b4a.equals(key, target.local.key)) return false
      return new Promise((resolve) => pending.push(resolve))
    }
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  const data = target.store.replicate(true)
  const stream = mirror.replicate(false)
  data.pipe(stream).pipe(data)
  t.teardown(() => {
    data.destroy()
    stream.destroy()
  })

  mirror.writers.maxUntrustedWriters = mirror.writers.size
  const landing = holdLanding(t, mirror)

  // both lookups start before either trust check answers
  mirror.writers.wakeup(target.local.key, 20)
  mirror.writers.wakeup(target.local.key, 40)

  await waitFor(() => pending.length >= 1)
  for (const resolve of pending) resolve(true)

  await landing.started

  const ff = mirror.writers.hintedFastForward
  t.ok(ff !== null, 'one direct candidate is retained')
  t.is(ff.refs, 1, 'one reference for the direct owner')
  t.is(ff.hinted, 0, 'the announced length was not kept as a fetch hint')

  landing.release()

  await t.execution(
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no fast-forward')), 3000)
      mirror.once('move-to', () => {
        clearTimeout(timer)
        resolve()
      })
    }),
    'the candidate lands'
  )

  t.is(ff.isClosed, true, 'the landed candidate was released')
  t.absent(mirror.writers.fastForwards.get(ff.id), 'no direct candidate was left behind')
})

test('untrusted-writers - a delayed stale hint keeps a landable candidate', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const stale = crypto.keyPair().publicKey
  let resolveStale = null

  const mirror = await create(t, admin.key, {
    isTrusted(key) {
      if (b4a.equals(key, target.local.key)) return true
      if (!b4a.equals(key, stale)) return false
      return new Promise((resolve) => {
        resolveStale = resolve
      })
    }
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  const data = target.store.replicate(true)
  const stream = mirror.replicate(false)
  data.pipe(stream).pipe(data)
  t.teardown(() => {
    data.destroy()
    stream.destroy()
  })

  mirror.writers.maxUntrustedWriters = mirror.writers.size
  const landing = holdLanding(t, mirror)

  mirror.writers.wakeup(target.local.key, target.local.length)

  // the candidate is inflated and the drain has picked it, before it lands
  await landing.started

  const candidate = mirror.writers.hintedFastForward
  t.ok(candidate !== null, 'the trusted candidate is retained')
  t.is(mirror.writers.nextFastForward(), candidate, 'and is the one the drain will land')

  mirror.writers.wakeup(stale, 1)
  await waitFor(() => resolveStale !== null)
  resolveStale(true)
  await new Promise((resolve) => setImmediate(resolve))

  t.is(
    mirror.writers.hintedFastForward,
    candidate,
    'the delayed stale hint kept the landing candidate'
  )
  t.ok(
    mirror.writers.fastForwards.has(b4a.toHex(stale)),
    'the authorized competitor took the second seat'
  )

  landing.release()

  await t.execution(
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the landing candidate was dropped')), 3000)
      mirror.once('move-to', () => {
        clearTimeout(timer)
        resolve()
      })
    }),
    'the candidate still lands'
  )

  t.ok(candidate.isClosed, 'the landed candidate was released')
  t.absent(mirror.writers.fastForwards.get(candidate.id), 'no candidate was left behind')

  const remaining = [...mirror.writers.hintedFastForwards]
  t.ok(
    remaining.length === 1 && b4a.equals(remaining[0].key, stale),
    'only the unconsumed competitor is retained'
  )
})

test('untrusted-writers - a stale hint does not drop a candidate still reading', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const stale = crypto.keyPair().publicKey
  let resolveTarget = null
  let resolveStale = null

  const mirror = await create(t, admin.key, {
    isTrusted(key) {
      if (b4a.equals(key, target.local.key)) {
        return new Promise((resolve) => {
          resolveTarget = resolve
        })
      }
      if (!b4a.equals(key, stale)) return false
      return new Promise((resolve) => {
        resolveStale = resolve
      })
    }
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  mirror.writers.maxUntrustedWriters = mirror.writers.size

  // only the oplog core is served: the candidate reads its head block but the
  // system blocks it names stay unavailable, so it is still inflating below
  const data = target.local.replicate(true)
  const stream = mirror.replicate(false)
  data.pipe(stream).pipe(data)
  t.teardown(() => {
    data.destroy()
    stream.destroy()
  })

  mirror.writers.wakeup(target.local.key, target.local.length)
  await waitFor(() => resolveTarget !== null)
  resolveTarget(true)

  const reads = b4a.toHex(target.local.key)
  let reading = null
  await waitFor(() => {
    reading = mirror.writers.fastForwards.get(reads)
    return reading !== undefined && reading.head !== null
  })

  t.ok(reading, 'the useful candidate is inflating')
  t.is(reading.inflated, null, 'its system blocks are still unavailable')
  t.is(reading.isClosed, false, 'it is alive')
  t.is(mirror.stats.fastForwards, 0, 'nothing landed while it inflates')

  // an authorized but unrelated key shows up while the useful candidate is
  // still inflating its first head
  mirror.writers.wakeup(stale, 1)
  await waitFor(() => resolveStale !== null)
  resolveStale(true)
  await new Promise((resolve) => setImmediate(resolve))

  t.is(mirror.stats.fastForwards, 0, 'the stale hint still landed nothing')

  // now the system blocks can arrive: the candidate must still be there
  const system = target.store.replicate(true)
  const mirrorSystem = mirror.replicate(false)
  system.pipe(mirrorSystem).pipe(system)
  t.teardown(() => {
    system.destroy()
    mirrorSystem.destroy()
  })

  await t.execution(
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the useful candidate was dropped')), 3000)
      mirror.once('move-to', () => {
        clearTimeout(timer)
        resolve()
      })
    }),
    'the useful candidate still lands'
  )

  const entry = await mirror.view.get(b4a.from('latest'))
  t.is(decode(entry.value).target, 39, 'the trusted value is visible')
})

test('untrusted-writers - a stalled candidate does not block a second useful one', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const stalled = crypto.keyPair().publicKey
  const pressure = crypto.keyPair().publicKey

  const mirror = await create(t, admin.key, {
    isTrusted: (key) =>
      b4a.equals(key, target.local.key) || b4a.equals(key, stalled) || b4a.equals(key, pressure)
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  const data = target.store.replicate(true)
  const stream = mirror.replicate(false)
  data.pipe(stream).pipe(data)
  t.teardown(() => {
    data.destroy()
    stream.destroy()
  })

  mirror.writers.maxUntrustedWriters = mirror.writers.size
  const landing = holdLanding(t, mirror)

  // a trusted key nobody serves, then a useful one: both are direct candidates
  mirror.writers.wakeup(stalled, 1)
  await new Promise((resolve) => setImmediate(resolve))
  mirror.writers.wakeup(target.local.key, target.local.length)

  await landing.started

  const seats = () => [...mirror.writers.hintedFastForwards]

  t.is(seats().length, 2, 'the two direct candidates compete')
  t.ok(mirror.writers.fastForwards.has(b4a.toHex(stalled)), 'the stalled one keeps its seat')
  t.ok(mirror.writers.fastForwards.has(b4a.toHex(target.local.key)), 'so does the useful one')

  // a third key at the bound does not displace the landable candidate
  mirror.writers.wakeup(pressure, 1)
  await new Promise((resolve) => setImmediate(resolve))
  t.is(seats().length, 2, 'the bound of two holds')
  t.absent(mirror.writers.fastForwards.get(b4a.toHex(pressure)), 'pressure did not displace it')

  landing.release()

  await t.execution(
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the useful candidate never landed')), 3000)
      mirror.once('move-to', () => {
        clearTimeout(timer)
        resolve()
      })
    }),
    'the useful candidate lands without waiting for the stalled one'
  )

  // the landing freed its seat, so a later key can still be discovered
  mirror.writers.wakeup(pressure, 1)
  await waitFor(() => mirror.writers.fastForwards.has(b4a.toHex(pressure)))
  t.is(seats().length, 2, 'the bound still holds')
})

test('untrusted-writers - a competitor hinted during a landing is kept', async function (t) {
  const admin = await create(t)
  const first = await create(t, admin.key)
  const second = await create(t, admin.key)

  const mirror = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, first.local.key) || b4a.equals(key, second.local.key)
  })

  await admin.append(encode({ addWriter: first.local.id, weight: 1 }))
  await admin.append(encode({ addWriter: second.local.id, weight: 1 }))
  await replicateAndSync(admin, first, second)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await first.append(encode({ first: i }))
  for (let i = 0; i < 80; i++) await second.append(encode({ second: i }))

  mirror.writers.maxUntrustedWriters = mirror.writers.size

  const streams = []
  for (const peer of [first, second]) {
    const data = peer.store.replicate(true)
    const stream = mirror.replicate(false)
    data.pipe(stream).pipe(data)
    streams.push([data, stream])
  }
  t.teardown(() => {
    for (const [data, stream] of streams) {
      data.destroy()
      stream.destroy()
    }
  })

  const moves = []
  mirror.on('move-to', () => moves.push(mirror.system.flushes))

  // the second author is hinted after the system reset of the first landing,
  // before its cleanup runs: it must not be unrefed with the landed candidate
  const reset = mirror.system.reset.bind(mirror.system)
  let injected = false
  mirror.system.reset = async function (...args) {
    const result = await reset(...args)
    if (!injected) {
      injected = true
      mirror._wakeup.hint({ key: second.local.key, length: second.local.length })
    }
    return result
  }

  mirror.writers.wakeup(first.local.key, first.local.length)

  await t.execution(
    waitFor(() => moves.length >= 2, { timeout: 5000 }),
    'both heads landed'
  )

  t.is(moves.length, 2, 'both heads landed')
  t.ok(moves[1] > moves[0], 'the second landing is on the newer head')
  t.is(mirror.stats.fastForwards, 2, 'two ordinary landings, no network rescue')

  const entry = await mirror.view.get(b4a.from('latest'))
  t.is(decode(entry.value).second, 79, 'the final value is the newer author')

  await t.execution(
    waitFor(() => mirror.writers.hintedFastForwards.size === 0),
    'the direct candidates were released'
  )
  t.absent(mirror.writers.hintedFastForward, 'no direct candidate was left behind')
})

test('untrusted-writers - a newer same-key hint during a landing is kept', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)

  const mirror = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, target.local.key)
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  const data = target.store.replicate(true)
  const stream = mirror.replicate(false)
  data.pipe(stream).pipe(data)

  let link = [data, stream]
  t.teardown(() => {
    for (const s of link) s.destroy()
  })

  mirror.writers.maxUntrustedWriters = mirror.writers.size
  const landing = holdLanding(t, mirror)

  mirror.writers.wakeup(target.local.key, target.local.length)
  await landing.started

  // keep the newer metadata off the mirror until the first landing commits:
  // otherwise the held landing picks up the later head and the next move is
  // under the minimum gap
  data.destroy()
  stream.destroy()

  for (let i = 40; i < 80; i++) await target.append(encode({ target: i }))

  const moves = []
  mirror.on('move-to', () => moves.push(mirror.system.flushes))

  // the same author moved on: the hint lands after the system reset of the
  // first landing, before its cleanup, and must outlive that cleanup
  const reset = mirror.system.reset.bind(mirror.system)
  let injected = false
  mirror.system.reset = async function (...args) {
    const result = await reset(...args)
    if (!injected) {
      injected = true
      mirror._wakeup.hint({ key: target.local.key, length: target.local.length })
    }
    return result
  }

  landing.release()

  await t.execution(
    waitFor(() => moves.length >= 1, { timeout: 5000 }),
    'the first head landed'
  )

  // now the newer metadata can arrive and the same key must still move again
  const nextData = target.store.replicate(true)
  const nextStream = mirror.replicate(false)
  nextData.pipe(nextStream).pipe(nextData)
  link = [nextData, nextStream]

  await t.execution(
    waitFor(() => moves.length >= 2, { timeout: 5000 }),
    'both heads landed'
  )

  t.is(moves.length, 2, 'both the consumed and the newer coordinate landed')
  t.ok(moves[1] > moves[0], 'the second landing is the newer coordinate')
  t.is(mirror.stats.fastForwards, 2, 'two ordinary landings, no repeat hint')

  const entry = await mirror.view.get(b4a.from('latest'))
  t.is(decode(entry.value).target, 79, 'the final value is the newer coordinate')

  await t.execution(
    waitFor(() => mirror.writers.hintedFastForwards.size === 0),
    'the direct candidates were released'
  )
  t.absent(mirror.writers.hintedFastForward, 'the consumed direct ref was released')
})

// a delayed positive wakeup may imply signed metadata that has not arrived yet:
// the seat gets one bounded grace, then the verified state decides
test('untrusted-writers - a delayed-metadata grace expires without signed progress', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const mirror = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, target.local.key)
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  const data = target.store.replicate(true)
  const stream = mirror.replicate(false)
  data.pipe(stream).pipe(data)
  t.teardown(() => {
    data.destroy()
    stream.destroy()
  })

  mirror.writers.maxUntrustedWriters = mirror.writers.size
  mirror.writers.directGraceTimeout = 300

  const landing = holdLanding(t, mirror)

  mirror.writers.wakeup(target.local.key, target.local.length)
  await landing.started

  // a positive wakeup beyond the landing, with nothing signed for it yet
  mirror.writers.wakeup(target.local.key, target.local.length + 40)

  landing.release()

  await t.execution(
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no fast-forward')), 3000)
      mirror.once('move-to', () => {
        clearTimeout(timer)
        resolve()
      })
    }),
    'the signed head lands'
  )

  const ff = mirror.writers.hintedFastForward
  t.ok(ff !== null, 'the unauthenticated announce keeps the seat for a bounded grace')
  t.ok(ff.directWatcher, 'the seat has one watcher')

  if (ff.directWatcher) {
    t.ok(ff.directWatcher.openingHint > 0, 'the announce is still ahead of the landed tip')
    t.ok(ff.directWatcher.grace !== null, 'one timer runs only after the landing')
  }

  await t.execution(
    waitFor(() => mirror.writers.hintedFastForward === null),
    'the grace expired without signed progress'
  )

  t.is(mirror.stats.fastForwards, 1, 'no second landing without signed progress')
})

// a trusted wakeup only says which key to inspect: the target is the signed
// tip, so an empty core can still land once its peers bring the metadata
test('untrusted-writers - a cold wakeup discovers the signed tip when peers arrive later', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const mirror = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, target.local.key)
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  mirror.writers.maxUntrustedWriters = mirror.writers.size

  const hex = b4a.toHex(target.local.key)

  // the one external hint arrives while the core is empty and no data peer exists
  mirror.writers.wakeup(target.local.key, target.local.length)

  let candidate = null
  await waitFor(() => {
    candidate = mirror.writers.fastForwards.get(hex)
    return candidate !== undefined && candidate.directWatcher !== null
  })

  t.is(candidate.hinted, 0, 'the announced length was not kept as a fetch hint')
  t.absent(mirror.writers.get(target.local.key), 'the wakeup did not add a Writer')
  t.is(mirror.stats.fastForwards, 0, 'nothing landed without the signed data')

  const data = target.store.replicate(true)
  const stream = mirror.replicate(false)
  data.pipe(stream).pipe(data)
  t.teardown(() => {
    data.destroy()
    stream.destroy()
  })

  await t.execution(
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no fast-forward')), 10_000)
      mirror.once('move-to', () => {
        clearTimeout(timer)
        resolve()
      })
    }),
    'the signed growth lands'
  )

  const entry = await mirror.view.get(b4a.from('latest'))
  t.is(decode(entry.value).target, 39, 'the signed tip landed')
  t.is(mirror.stats.fastForwards, 1, 'one ordinary fast-forward landed')
  t.absent(mirror.writers.get(target.local.key), 'discovery did not add the target writer')

  await waitFor(() => mirror.writers.fastForwards.get(hex) === undefined)
  t.absent(mirror.writers.hintedFastForward, 'the direct candidate was released')
})

// a stored ordinary candidate may outlive the Writer that first noticed it; a
// direct wakeup reuses it, but must still stay Writer-free and leave the
// ordinary owner with its own reference and core
test('untrusted-writers - a reused ordinary candidate stays Writer-free', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const mirror = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, target.local.key)
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  // drop the target's Writer, then retain its candidate the way a stamped owner would
  const targetWriter = mirror.writers.get(target.local.key)
  if (targetWriter !== null) await targetWriter.close()
  mirror.writers.maxUntrustedWriters = mirror.writers.size

  const id = b4a.toHex(target.local.key)
  const ff = mirror.writers.refFastForward(target.local.key)

  t.absent(mirror.writers.hintedFastForwards.has(ff), 'the retained candidate has no direct owner')
  t.is(ff.refs, 1, 'the ordinary owner holds one reference')

  mirror.writers.wakeup(target.local.key, target.local.length)

  await waitFor(() => ff.refs === 2)
  t.absent(mirror.writers.get(target.local.key), 'the wakeup did not add a Writer')
  t.is(mirror.writers.size, mirror.writers.maxUntrustedWriters, 'the capped table is unchanged')

  await t.execution(
    waitFor(() => ff.directWatcher && ff.directWatcher.core !== null),
    'the direct seat opened its own core'
  )

  const watcher = ff.directWatcher
  t.ok(watcher, 'the direct seat is attached')
  if (watcher === undefined) return

  t.is(ff.hinted, 0, 'the announced length was not kept as a fetch hint')
  t.ok(mirror.writers.hintedFastForwards.has(ff), 'the direct seat owns the candidate')

  await mirror.writers.fastForwarded(ff, {
    key: target.local.key,
    length: target.local.length
  })

  t.absent(mirror.writers.hintedFastForwards.has(ff), 'the direct seat was released')
  t.is(ff.refs, 1, 'the ordinary owner keeps its reference')
  t.is(ff.isClosed, false, 'the shared candidate is still open')
  t.is(mirror.writers.fastForwards.get(id), ff, 'the ordinary candidate is still tracked')
  t.absent(ff.directWatcher, 'the direct discovery was detached')
  t.is(watcher.core, null, 'its private core was closed')
  t.is(watcher.activeRequests.length, 0, 'no pending direct requests remain')

  mirror.writers.unrefFastForward(ff)
  t.absent(mirror.writers.fastForwards.get(id), 'the ordinary ref closes the candidate')
  t.is(ff.isClosed, true)
})

test('untrusted-writers - a refused hint stays untrusted', async function (t) {
  const checks = []
  const candidate = crypto.keyPair().publicKey

  const admin = await create(t)
  const mirror = await create(t, admin.key, {
    isTrusted(key) {
      checks.push(key)
      return false
    }
  })

  await admin.append(encode({ addWriter: mirror.local.id, weight: 1 }))
  await replicateAndSync(admin, mirror)

  mirror.writers.maxUntrustedWriters = mirror.writers.size

  await mirror.wakeup({ key: candidate, length: 1 })
  await waitFor(() => checks.some((key) => b4a.equals(key, candidate)))

  t.absent(mirror.writers.get(candidate), 'no Writer was added')
  t.absent(
    mirror.writers.fastForwards.get(b4a.toHex(candidate)),
    'no fast-forward candidate was retained'
  )
  t.is(mirror.stats.fastForwards, 0, 'nothing landed')

  await mirror.append(encode({ local: 'still' }))
  await replicateAndSync(admin, mirror)

  const entry = await admin.view.get(b4a.from('latest'))
  t.alike(decode(entry.value), { local: 'still' }, 'the local writer still appends')
})

// an undo clears the trust cache: an answer computed from the old view must
// not be cached or admitted, and the restored view decides from scratch
test('untrusted-writers - clear discards trust answers from the old view', async function (t) {
  const TrustedPeers = require('../lib/trusted.js')
  const key = crypto.keyPair().publicKey
  const reference = { length: 1 }
  const answers = []

  const trusted = new TrustedPeers(
    {
      key: crypto.keyPair().publicKey,
      system: { isGenesis: () => false, indexers: null }
    },
    {
      isTrusted: () => new Promise((resolve) => answers.push(resolve))
    }
  )

  const first = trusted.isTrusted(key, reference)
  await waitFor(() => answers.length === 1)

  trusted.clear()

  // a concurrent caller must start its own lookup, not join the stale one
  const second = trusted.isTrusted(key, reference)
  await waitFor(() => answers.length === 2)

  answers[0](true)
  t.is(await first, false, 'the old-view answer is not trusted')
  t.absent(trusted.trusted.get(b4a.toHex(key)), 'it did not repopulate the cache')

  answers[1](false)
  t.is(await second, false, 'the concurrent caller decided on its own')
  t.absent(trusted.trusted.get(b4a.toHex(key)), 'the stale lookup left no cached trust')

  // while undo restores the view, no decision is admitted at all
  trusted.pause()
  trusted.hooks.isTrusted = () => Promise.resolve(true)
  t.is(await trusted.isTrusted(key, reference), false, 'the pre-restore interval admits nothing')
  t.absent(trusted.trusted.get(b4a.toHex(key)), 'nothing is cached before the view is restored')

  trusted.resume()
  t.is(await trusted.isTrusted(key, reference), true, 'the restored view decides again')

  // a pinned key is not a view decision and survives the invalidation
  trusted.pin(key)
  trusted.pause()
  t.is(await trusted.isTrusted(key, reference), true, 'pinned trust is preserved')
  trusted.resume()

  // genesis and indexer trust are decisions about the old view too: while the
  // restore runs, only pins are admitted
  const intrinsic = new TrustedPeers(
    {
      key,
      system: { isGenesis: () => true, indexers: [{ key }] }
    },
    {}
  )

  intrinsic.pause()
  t.is(await intrinsic.isTrusted(key, reference), false, 'the restore admits only pins')
  intrinsic.resume()
  t.is(await intrinsic.isTrusted(key, reference), true, 'the restored view uses them again')
})

// clearing trust for an undo also drops the direct seats admitted from the old
// view: they must not keep reading or land a head
test('untrusted-writers - a cleared view drops its direct candidates', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, writers } = trustedRig(t, key, { length: 2 })

  ff.announceDirect(2)
  await waitFor(() => ff.directWatcher !== null && ff.directWatcher.core !== null)

  t.ok(writers.hintedFastForwards.has(ff), 'the old view admitted the direct seat')

  // no old-view decision may be admitted while the seats are released
  let pausedDuringInvalidation = false
  const invalidate = writers.invalidateDirect.bind(writers)
  writers.invalidateDirect = () => {
    pausedDuringInvalidation = writers.auto.trusted.paused
    invalidate()
  }

  writers.auto.trusted.pause()

  t.ok(pausedDuringInvalidation, 'the view pauses before its seats are invalidated')
  t.absent(writers.hintedFastForwards.has(ff), 'the old-view seat was released')
  t.absent(ff.directWatcher, 'its watcher was detached')
  t.absent(writers.fastForwards.get(ff.id), 'the direct-only candidate was closed')

  writers.auto.trusted.resume()
})

// invalidating a view keeps pinned seats and ordinary ownership: only the
// direct ref admitted from the old view is dropped
test('untrusted-writers - an undo keeps pinned and ordinary direct owners', async function (t) {
  const pinnedKey = crypto.keyPair().publicKey
  const sharedKey = crypto.keyPair().publicKey
  const { writers } = trustedRig(t, pinnedKey, { length: 2 })

  writers.auto.trusted.pin(pinnedKey)

  const pinned = writers.refFastForward(pinnedKey)
  writers.hintedFastForwards.add(pinned)
  pinned.announceDirect(2)

  const ordinary = writers.refFastForward(sharedKey)
  writers.refFastForward(sharedKey)
  writers.hintedFastForwards.add(ordinary)
  ordinary.announceDirect(2)

  await waitFor(() => pinned.directWatcher !== null && ordinary.directWatcher !== null)
  t.is(ordinary.refs, 2, 'the shared candidate has a direct and an ordinary ref')

  writers.auto.trusted.clear()

  t.ok(writers.hintedFastForwards.has(pinned), 'pinned ownership survives')
  t.ok(pinned.directWatcher, 'the pinned watcher is kept')

  t.absent(writers.hintedFastForwards.has(ordinary), 'the old-view direct ref was released')
  t.is(ordinary.refs, 1, 'the ordinary ref keeps the shared candidate')
  t.is(writers.fastForwards.get(ordinary.id), ordinary, 'the shared candidate is still tracked')
  t.absent(ordinary.directWatcher, 'only its direct reader was detached')

  writers._releaseDirect(pinned)
  writers.unrefFastForward(ordinary)
})

// a shared head an ordinary owner also read is independently justified: an
// undo may drop the direct ref without making the head unlandable
test('untrusted-writers - an ordinary read keeps a shared head valid', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers } = trustedRig(t, key, { length: 2 })

  writers.refFastForward(key)

  core.blocks.set(1, core.block(2))
  ff.announceDirect(2)

  await waitFor(() => ff.head !== null && ff.head.length === 2)

  // an ordinary owner reads the same signed head from its own path
  ff._onblock(2, core.blocks.get(1), false)
  t.is(ff.ordinaryHead, ff.head, 'the ordinary read verifies the shared head')

  writers.auto.trusted.clear()

  t.is(ff.head, ff.ordinaryHead, 'the shared head is the ordinary fallback')
  t.is(writers.fastForwards.get(ff.id), ff, 'the ordinary owner keeps the candidate')
  t.is(ff.refs, 1, 'only the direct ref was released')

  writers.unrefFastForward(ff)
})

// an undo must scrub a detached direct seat's contribution even while an
// ordinary owner keeps the candidate: the verified ordinary head is the
// fallback, a direct-only result and run may not land, and ordinary ownership
// elsewhere is untouched
test('untrusted-writers - an undo restores the fallback of a detached seat', function (t) {
  const key = crypto.keyPair().publicKey
  const otherKey = crypto.keyPair().publicKey
  const { ff, core, writers } = trustedRig(t, key)

  // a shared candidate: one ordinary owner and the direct seat that found it
  writers.refFastForward(key)
  t.ok(writers.hintedFastForwards.has(ff), 'the old view admitted the direct seat')

  core.blocks.set(0, core.block(1))
  core.blocks.set(1, core.block(2))
  core.blocks.set(2, core.block(3))

  ff._onblock(1, core.blocks.get(0), false)
  t.is(ff.ordinaryHead.length, 1, 'the ordinary head is the fallback')

  ff._onblock(3, core.blocks.get(2), true)
  t.is(ff.head.length, 3, 'the direct read moved the head past it')
  t.ok(ff.isDirectHead(), 'the head is a direct contribution')

  // an ordinary look behind the direct head keeps the latest fallback
  ff._onblock(2, core.blocks.get(1), false)
  t.is(ff.ordinaryHead.length, 2, 'the latest ordinary head is retained')

  // the direct seat is already gone, only the shared ordinary owner remains
  ff.detachDirect()
  writers._releaseDirect(ff)
  t.absent(ff.directWatcher, 'the seat was detached before the undo')
  t.absent(writers.hintedFastForwards.has(ff), 'the seat was already released')
  t.is(ff.refs, 1, 'the ordinary owner holds the shared candidate')

  const result = { direct: true, flushes: 7 }
  const run = {
    direct: true,
    cancelled: false,
    cancel() {
      this.cancelled = true
    }
  }

  ff.inflated = result
  ff.inflating = run

  // an independent ordinary candidate must keep its own verified head
  const other = writers.refFastForward(otherKey)
  other._onblock(2, core.blocks.get(0), false)
  const ordinaryResult = { direct: false, flushes: 6 }
  other.inflated = ordinaryResult

  writers.auto.trusted.clear()

  t.is(ff.head, ff.ordinaryHead, 'the ordinary fallback is back')
  t.is(ff.length, 2, 'the read cursor follows the fallback')
  t.is(ff.inflated, null, 'the direct-only result was discarded')
  t.ok(run.cancelled, 'the direct-only run was cancelled')

  t.is(other.head, other.ordinaryHead, 'ordinary ownership keeps its verified head')
  t.is(other.inflated, ordinaryResult, 'its ordinary result is untouched')

  writers.unrefFastForward(ff)
  writers.unrefFastForward(other)
})

// an answer computed before an undo must not be retried through the old view,
// or the new epoch would cache a head the restored view never named
test('untrusted-writers - a trust retry reads the restored view', async function (t) {
  const TrustedPeers = require('../lib/trusted.js')
  const { Writer } = require('../lib/writers.js')
  const key = crypto.keyPair().publicKey
  const oldView = { name: 'old' }
  const newView = { name: 'new' }
  const seen = []
  let first = true

  const auto = {
    key: crypto.keyPair().publicKey,
    system: { isGenesis: () => false, indexers: null },
    _workingView: { view: oldView },
    writers: { invalidateDirect() {} },
    openViewAt() {
      return { view: { name: 'opened' }, close: () => Promise.resolve() }
    }
  }

  const trusted = new TrustedPeers(auto, {
    isTrusted() {
      if (first) {
        first = false
        auto._workingView.view = newView
        trusted.clear()
      }

      return false
    },
    mostRecentTrusted(view, reference) {
      seen.push(reference)
      return null
    }
  })

  auto.trusted = trusted

  const writer = new Writer({ auto, _isPinned: () => false }, key, b4a.toHex(key))

  writer.latest = { views: { flushes: 1 }, trusted: null }
  writer.latestLength = 2

  await writer._updateFastForward()

  t.alike(seen, [newView], 'the retry read the restored view')
})

// a real undo keeps pinned ownership and the last ordinary head, while the
// direct head and result admitted from the old view are gone
test('untrusted-writers - a real undo restores the verified ordinary head', async function (t) {
  const topo = require('../lib/topo.js')
  const { target, mirror, undoHead } = await undoRig(t)

  const key = target.local.key
  const first = await target.local.get(0)
  const second = await target.local.get(1)
  const ff = mirror.writers.refFastForward(key)
  mirror.writers.refFastForward(key)
  mirror.writers.hintedFastForwards.add(ff)

  ff._onblock(1, first, false)
  ff._onblock(2, second, true)
  t.is(ff.ordinaryHead.length, 1, 'the ordinary read is the fallback')
  t.is(ff.head.length, 2, 'the direct read moved the head past it')
  t.ok(ff.isDirectHead(), 'the head is a direct contribution')

  ff.inflated = { direct: true, flushes: 7 }

  const pinnedKey = crypto.keyPair().publicKey
  mirror.trusted.pin(pinnedKey)
  const pinned = mirror.writers.refFastForward(pinnedKey)
  mirror.writers.hintedFastForwards.add(pinned)

  // the restored view no longer trusts the old direct key: its fresh answer
  // lets the nomination go instead of re-admitting the old-view seat
  mirror.trusted.hooks.isTrusted = (candidate) => !b4a.equals(candidate, key)

  const sort = topo.sort
  t.teardown(() => {
    topo.sort = sort
  })

  topo.sort = () => ({ undo: undoHead, view: null, tip: [] })

  const undos = mirror.stats.undos

  try {
    await mirror._processBatch([
      { key: mirror.local.key, length: mirror.local.length, hash: null, links: [] }
    ])
  } finally {
    topo.sort = sort
  }

  t.is(mirror.stats.undos, undos + 1, 'a real undo ran')
  t.is(mirror.system.bee.head().length, undoHead.length, 'the system rewound')
  t.is(
    mirror._workingBee.head().length,
    mirror.system.view.length,
    'the working bee moved to the restored view'
  )

  t.absent(mirror.writers.hintedFastForwards.has(ff), 'the old-view seat was released')
  t.is(ff.refs, 1, 'the ordinary owner kept its reference')
  t.is(ff.head, ff.ordinaryHead, 'the verified ordinary head is back')
  t.is(ff.inflated, null, 'the direct-only result was discarded')
  t.is(mirror.writers.fastForwards.get(ff.id), ff, 'the ordinary candidate is still tracked')

  t.ok(mirror.writers.hintedFastForwards.has(pinned), 'pinned ownership survives the undo')
})

// an undo may restore an empty view: the first move makes it current and the
// caller's repeat is a no-op, including for hyperbee2's EMPTY root
test('untrusted-writers - an empty restored view moves once and resumes', async function (t) {
  const topo = require('../lib/topo.js')
  const { mirror } = await undoRig(t)

  const sort = topo.sort
  t.teardown(() => {
    topo.sort = sort
  })

  topo.sort = () => ({ undo: { length: 0, key: null }, view: null, tip: [] })

  let updates = 0
  const onupdate = () => updates++
  mirror._workingBee.on('update', onupdate)
  t.teardown(() => mirror._workingBee.off('update', onupdate))

  try {
    await mirror._processBatch([
      { key: mirror.local.key, length: mirror.local.length, hash: null, links: [] }
    ])
  } finally {
    topo.sort = sort
  }

  t.is(mirror._workingBee.head().length, 0, 'the working view is empty')
  t.is(mirror.trusted.paused, false, 'trust resumed after the move')
  t.is(updates, 1, 'the empty root moved once')
})

// an undo re-decides the bounded nominations against the restored view: the
// seats reopen only the signed tip, a fresh same-key announcement coalesces
// with the carried hint and deadline, and the retry is back before any answer
test('untrusted-writers - an undo restores nominations from the signed tip', async function (t) {
  const { target, mirror, undoHead } = await undoRig(t)
  const writers = mirror.writers
  const gatedKey = crypto.keyPair().publicKey
  const retryKey = crypto.keyPair().publicKey
  const gatedDeadline = Date.now() + 40_000
  const retryDeadline = Date.now() + 30_000
  const value = 42

  await target.append(encode({ target: value }))
  const signed = target.local.length

  const seat = writers.refFastForward(target.local.key)
  writers.hintedFastForwards.add(seat)
  seat.announceDirect(signed)
  await waitFor(() => seat.directWatcher !== null && seat.directWatcher.core !== null)

  const gated = writers.refFastForward(gatedKey)
  writers.hintedFastForwards.add(gated)
  gated.announceDirect(2)
  await waitFor(() => gated.directWatcher !== null)
  gated.directWatcher.graced = true
  gated.directWatcher.deadline = gatedDeadline
  gated.directWatcher.retried = true
  gated.directWatcher.hint = 6
  gated.directWatcher.openingHint = 6

  writers.directRetryTimeout = 60_000
  writers._deferDirectAt(retryKey, 4, { deadline: retryDeadline })
  const retryDue = writers._directRetry.due
  let pauseTimer = null

  // a pinned wakeup can still enqueue a same-key retry while the view pauses
  const undo = mirror.system.undo
  mirror.system.undo = async function (head) {
    const view = await undo.call(mirror.system, head)
    writers.directRetryTimeout = 90_000
    writers._deferDirectAt(retryKey, 9, { deadline: retryDeadline - 2000 })
    pauseTimer = writers._directRetry.timer
    writers.directRetryTimeout = 60_000
    return view
  }
  t.teardown(() => {
    mirror.system.undo = undo
  })

  let release = null
  let checks = 0
  mirror.trusted.hooks.isTrusted = (candidate) => {
    if (!b4a.equals(candidate, gatedKey)) return true
    if (checks++ === 0) return new Promise((resolve) => (release = resolve))
    return true
  }

  await undoOnce(mirror, undoHead)
  await waitFor(() => release !== null, { timeout: 5000 })

  // the one retry is back before any seat answer and coalesces normally
  t.ok(writers._directRetry, 'the deferred retry was re-armed before the seats settled')
  t.is(writers._directRetry.length, 9, 'a same-key retry from the pause kept the higher length')
  t.is(writers._directRetry.deadline, retryDeadline - 2000, 'the earliest deadline wins')
  t.is(writers._directRetry.due, retryDue, 'the original absolute due survived the pause')
  t.not(writers._directRetry.timer, pauseTimer, 'the earlier due re-armed the timer')

  // a fresh announcement overtakes the pending seat check, and the carried
  // hint and budget merge with it instead of replacing it
  const fresh = writers._hintFastForward(gatedKey, 5)
  release(true)
  await fresh
  await waitFor(() => {
    const again = writers._directFastForward(gatedKey)
    return again !== null && again.directWatcher.graced
  })

  const again = writers._directFastForward(gatedKey)
  t.is(again.directWatcher.hint, 6, 'the carried unmet hint was not dropped')
  t.ok(again.directWatcher.grace !== null, 'only the time left was armed')
  t.is(again.directWatcher.deadline, gatedDeadline, 'the carried deadline survived')
  t.is(again.directWatcher.retried, true, 'the spent retry budget stayed spent')
  t.is(writers.hintedFastForwards.size, 2, 'the direct bound held')

  // the other restored seat reads the signed head it was nominated for
  const stop = replicate(target, mirror)
  t.teardown(stop)
  await t.execution(
    waitFor(
      () => {
        const restored = writers._directFastForward(target.local.key)
        if (restored === null || restored.head === null) return false
        const block = restored.head.op.value
        return restored.head.length === signed && decode(block).target === value
      },
      { timeout: 10_000 }
    ),
    'the restored nomination read the signed tip'
  )
})

// a pinned wakeup can admit a fresh seat during the pause: the restored
// coordinate coalesces into it without losing the larger hint or deadline
test('untrusted-writers - an undo coalesces a retry into a fresh seat', async function (t) {
  const { mirror, undoHead } = await undoRig(t)
  const writers = mirror.writers
  const key = crypto.keyPair().publicKey
  const deadline = Date.now() + 30_000

  mirror.trusted.pin(key)
  writers.directRetryTimeout = 60_000
  writers._deferDirectAt(key, 9, { deadline })

  const undo = mirror.system.undo
  mirror.system.undo = async function (head) {
    const view = await undo.call(mirror.system, head)
    // pinned trust is not paused: this wakeup admits a fresh same-key seat
    await writers._hintFastForward(key, 5)
    return view
  }
  t.teardown(() => {
    mirror.system.undo = undo
  })

  await undoOnce(mirror, undoHead)

  const ff = writers._directFastForward(key)
  t.ok(ff && ff.directWatcher !== null, 'the fresh seat survived the pause')
  t.is(ff.directWatcher.hint, 9, 'the larger deferred hint was not dropped')
  t.is(ff.directWatcher.deadline, deadline, 'the deferred deadline was carried')
  t.is(ff.directWatcher.retried, false, 'the coalesced coordinate did not spend the budget')
  t.absent(writers._directRetry, 'the deferred coordinate was consumed by the seat')
})

// a restored seat takes its place from a fresh candidate at the bound and
// leaves it the one deferred retry
test('untrusted-writers - a restored seat offers its displaced candidate one retry', async function (t) {
  const { mirror, undoHead } = await undoRig(t)
  const writers = mirror.writers
  const [nominatedKey, keptKey, displacedKey] = [0, 1, 2].map(() => crypto.keyPair().publicKey)

  // a direct seat admitted from the old view is carried across the pause
  const nominated = writers.refFastForward(nominatedKey)
  writers.hintedFastForwards.add(nominated)
  nominated.announceDirect(2)

  // pinned trust survives the pause: these two fresh seats fill the bound first
  mirror.trusted.pin(keptKey)
  mirror.trusted.pin(displacedKey)

  const undo = mirror.system.undo
  mirror.system.undo = async function (head) {
    const view = await undo.call(mirror.system, head)
    await writers._hintFastForward(keptKey, 2)
    await writers._hintFastForward(displacedKey, 2)
    return view
  }
  t.teardown(() => (mirror.system.undo = undo))

  writers.directRetryTimeout = 60_000
  await undoOnce(mirror, undoHead)

  await waitFor(() => writers._directFastForward(nominatedKey) && writers._directRetry !== null)
  t.ok(b4a.equals(writers._directRetry.key, displacedKey), 'the displaced seat got its one retry')

  t.ok(writers._directFastForward(keptKey), 'the first fresh seat kept its place')
  t.absent(writers._directFastForward(displacedKey), 'the displaced fresh seat was released')
  t.is(writers.hintedFastForwards.size, 2, 'the restored seat filled the bound')

  writers._retryDirect(writers._directRetry)
  await waitFor(() => writers._directFastForward(displacedKey) !== null)

  t.is(writers.hintedFastForwards.size, 2, 'the retry held the active limit')
  t.absent(writers._directRetry, 'the retry did not mint another deferred retry')
  t.ok(writers._directFastForward(nominatedKey) === null, 'the retry displaced the restored seat')
})

// a hanging nomination check holds neither the other seats nor the close: the
// retry is back at once, denied keys take nothing, and an answer from the
// closed instance reacquires nothing
test('untrusted-writers - a hanging nomination holds neither the retry nor close', async function (t) {
  const { mirror, undoHead } = await undoRig(t)
  const writers = mirror.writers
  const hangingKey = crypto.keyPair().publicKey
  const deniedKey = crypto.keyPair().publicKey
  const retryKey = crypto.keyPair().publicKey
  const checked = []
  let release = null
  let checks = 0

  const hanging = writers.refFastForward(hangingKey)
  writers.hintedFastForwards.add(hanging)
  hanging.announceDirect(2)

  const denied = writers.refFastForward(deniedKey)
  writers.hintedFastForwards.add(denied)
  denied.announceDirect(2)

  writers._deferDirectAt(retryKey, 4, { deadline: Date.now() + 30_000 })

  mirror.trusted.hooks.isTrusted = (candidate) => {
    if (b4a.equals(candidate, hangingKey)) {
      checks++
      return new Promise((resolve) => (release = resolve))
    }

    checked.push(b4a.toHex(candidate))
    return !b4a.equals(candidate, deniedKey) && !b4a.equals(candidate, retryKey)
  }

  await undoOnce(mirror, undoHead)
  await waitFor(() => release !== null, { timeout: 5000 })
  t.ok(writers._directRetry, 'the retry was re-armed before any seat answer')

  // trigger the restored entry itself instead of replacing it, then wait for
  // its trust answer and the retry slot's finally cleanup to settle
  const retry = writers._directRetry
  writers._retryDirect(retry)

  await waitFor(
    () =>
      writers._directRetry === null &&
      checked.includes(b4a.toHex(deniedKey)) &&
      checked.includes(b4a.toHex(retryKey)),
    { timeout: 5000 }
  )
  t.is(retry.timer, null, 'the running retry kept no timer')

  t.absent(writers._directFastForward(deniedKey), 'the denied seat was let go')
  t.absent(writers._directFastForward(retryKey), 'the denied retry took no seat')
  t.absent(writers._directRetry, 'the denied retry spent its slot')
  t.is(writers.hintedFastForwards.size, 0, 'the hanging seat held nothing back')

  await mirror.close()
  release(true)
  await new Promise((resolve) => setImmediate(resolve))

  t.absent(writers._directFastForward(hangingKey), 'the closed instance reacquired nothing')
  t.absent(writers._undoNominations, 'the closed instance kept no nomination')
  t.is(checks, 1, 'only the outstanding restored check ran')
})

// a second undo overlapping the first carries its unresolved seats into the
// restored decision: the carried descriptors take the bound first, so fresh
// live seats never grow it and every unresolved key is answered once
test('untrusted-writers - a second undo keeps unresolved seats within the bound', async function (t) {
  const { mirror, undoHead } = await undoRig(t)
  const writers = mirror.writers
  const keys = [0, 1, 2, 3].map(() => crypto.keyPair().publicKey)
  const gates = []

  mirror.trusted.hooks.isTrusted = (candidate) => {
    if (!keys.slice(0, 2).some((key) => b4a.equals(key, candidate))) return true
    return new Promise((resolve) => gates.push(resolve))
  }

  for (const key of keys.slice(0, 2)) {
    const ff = writers.refFastForward(key)
    writers.hintedFastForwards.add(ff)
    ff.announceDirect(2)
  }

  await undoOnce(mirror, undoHead)
  await waitFor(() => gates.length === 2, { timeout: 5000 })
  t.is(writers.hintedFastForwards.size, 0, 'both seats wait for their restored answer')

  // fresh live seats fill the bound while the first undo stays unanswered
  for (const key of keys.slice(2)) {
    const ff = writers.refFastForward(key)
    writers.hintedFastForwards.add(ff)
    ff.announceDirect(1)
  }
  t.is(writers.hintedFastForwards.size, 2, 'fresh seats took the live bound')

  await undoOnce(mirror, undoHead)
  await waitFor(() => gates.length === 4, { timeout: 5000 })

  // the first round's answers are stale and reacquire nothing
  for (const gate of gates.slice(0, 2)) gate(true)
  await new Promise((resolve) => setImmediate(resolve))
  t.is(writers.hintedFastForwards.size, 0, 'the stale round admitted nothing')

  // the second round resolves the carried seats, still within the bound
  for (const gate of gates.slice(2)) gate(true)
  await waitFor(
    () =>
      writers._directFastForward(keys[0]) !== null && writers._directFastForward(keys[1]) !== null,
    { timeout: 5000 }
  )

  t.is(writers.hintedFastForwards.size, 2, 'the carried seats kept the bound')
  t.absent(writers._directFastForward(keys[2]), 'a fresh live seat did not replace the carried one')
  t.absent(writers._directFastForward(keys[3]), 'the bound admitted no extra seat')
})

// an unready second direct candidate is displaced by third-key pressure: it
// still gets one automatic retry even though the first key never progresses
test('untrusted-writers - a displaced unready candidate retries once', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const stalled = crypto.keyPair().publicKey
  const pressure = crypto.keyPair().publicKey

  const mirror = await create(t, admin.key, {
    isTrusted: (key) =>
      b4a.equals(key, target.local.key) || b4a.equals(key, stalled) || b4a.equals(key, pressure)
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  mirror.writers.maxUntrustedWriters = mirror.writers.size
  mirror.writers.directRetryTimeout = 50

  const targetHex = b4a.toHex(target.local.key)
  const seats = () => [...mirror.writers.hintedFastForwards]

  // the first key never progresses: it is trusted but no peer serves it
  mirror.writers.wakeup(stalled, 1)
  await waitFor(() => mirror.writers.fastForwards.has(b4a.toHex(stalled)))

  // the useful key starts unready too, so it is the second candidate
  mirror.writers.wakeup(target.local.key, target.local.length)
  await waitFor(() => mirror.writers.fastForwards.has(targetHex))
  t.is(seats().length, 2, 'two direct candidates hold the bound')

  // a third key displaces the unready second candidate
  mirror.writers.wakeup(pressure, 1)
  await waitFor(() => mirror.writers.fastForwards.has(b4a.toHex(pressure)))
  t.absent(mirror.writers.fastForwards.get(targetHex), 'the unready second candidate was displaced')
  t.is(seats().length, 2, 'the bound still holds after the displacement')

  // no new announcement or peer arrives: the retry itself takes a seat back
  await t.execution(
    waitFor(() => mirror.writers.fastForwards.has(targetHex), { timeout: 3000 }),
    'the displaced candidate was retried'
  )

  t.absent(
    mirror.writers.fastForwards.get(b4a.toHex(pressure)),
    'the retry displaced the third key'
  )
  t.is(seats().length, 2, 'the retry did not exceed the bound')

  // only now is the target's signed data served
  const data = target.store.replicate(true)
  const stream = mirror.replicate(false)
  data.pipe(stream).pipe(data)
  t.teardown(() => {
    data.destroy()
    stream.destroy()
  })

  await t.execution(
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('the displaced candidate never landed')),
        5000
      )
      mirror.once('move-to', () => {
        clearTimeout(timer)
        resolve()
      })
    }),
    'the retried candidate landed'
  )

  t.absent(mirror.writers.get(target.local.key), 'the retry did not add a Writer')
  t.is(seats().length <= 2, true, 'the retry kept the direct bound')

  const entry = await mirror.view.get(b4a.from('latest'))
  t.is(decode(entry.value).target, 39, 'the retried signed tip landed')
})

// an ordinary owner can keep the candidate alive without following its signed
// tip: a displaced seat on that shared candidate still gets its one retry
test('untrusted-writers - a displaced shared seat retries once', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const stalled = crypto.keyPair().publicKey
  const pressure = crypto.keyPair().publicKey

  const mirror = await create(t, admin.key, {
    isTrusted: (key) =>
      b4a.equals(key, target.local.key) || b4a.equals(key, stalled) || b4a.equals(key, pressure)
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  // drop the author Writer, then retain its candidate the way an ordinary
  // stamp would: the direct seat below shares it with that ordinary ref
  const writer = mirror.writers.get(target.local.key)
  if (writer !== null) await writer.close()
  mirror.writers.maxUntrustedWriters = mirror.writers.size
  mirror.writers.directRetryTimeout = 50

  const shared = mirror.writers.refFastForward(target.local.key)
  t.is(shared.refs, 1, 'the ordinary owner holds one reference')

  const targetHex = b4a.toHex(target.local.key)
  const seats = () => [...mirror.writers.hintedFastForwards]

  mirror.writers.wakeup(stalled, 1)
  await waitFor(() => seats().length === 1)
  mirror.writers.wakeup(target.local.key, target.local.length)
  await waitFor(() => seats().length === 2)

  t.ok(mirror.writers.hintedFastForwards.has(shared), 'the direct seat reused the candidate')
  t.is(shared.refs, 2, 'the direct and ordinary refs share it')

  // third-key pressure displaces the unready shared seat, not the candidate
  mirror.writers.wakeup(pressure, 1)
  await waitFor(() => seats().some((ff) => b4a.equals(ff.key, pressure)))
  t.absent(mirror.writers.hintedFastForwards.has(shared), 'the shared seat was displaced')
  t.is(mirror.writers.fastForwards.get(targetHex), shared, 'the ordinary ref keeps the candidate')
  t.is(shared.refs, 1, 'only the ordinary ref was left behind')
  t.is(seats().length, 2, 'the bound still holds')

  // no fresh announcement: the retry itself takes the seat back
  await t.execution(
    waitFor(() => mirror.writers.hintedFastForwards.has(shared), { timeout: 3000 }),
    'the shared seat was retried'
  )
  t.is(shared.refs, 2, 'the retry reattached to the shared candidate')
  t.absent(
    seats().some((ff) => b4a.equals(ff.key, pressure)),
    'the retry displaced the pressure'
  )
  t.is(seats().length, 2, 'the retry kept the bound')

  // only now is the signed data served
  const stop = replicate(target, mirror)
  t.teardown(stop)

  await t.execution(
    waitFor(
      async () => {
        const entry = await mirror.view.get(b4a.from('latest'))
        return entry !== null && decode(entry.value).target === 39
      },
      { timeout: 10_000 }
    ),
    'the retried signed tip landed'
  )

  t.absent(mirror.writers.get(target.local.key), 'the retry did not add a Writer')
  t.is(mirror.writers.fastForwards.get(targetHex), shared, 'the ordinary owner kept the candidate')
  t.ok(shared.refs <= 2 && !shared.isClosed, 'the shared candidate did not leak direct refs')
  t.is(seats().length <= 2, true, 'the retry kept the direct bound')
})

// the landing context is captured when the hint arrives: a trust check that
// outlives the cleanup still leaves its coordinate a deferred reselection
test('untrusted-writers - a landing follow-up survives a slow trust check', async function (t) {
  const heldKey = crypto.keyPair().publicKey
  const secondKey = crypto.keyPair().publicKey
  const key = crypto.keyPair().publicKey
  const { ff: held, writers } = directRig(t, heldKey, { active: true })

  writers.directRetryTimeout = 50
  writers.auto._workingView = { view: null }
  let release = null
  writers.auto.trusted = {
    epoch: 0,
    isTrusted: () => new Promise((resolve) => (release = resolve)),
    isPinned: () => false
  }

  const landing = writers.refFastForward(key)
  const second = writers.refFastForward(secondKey)
  writers.hintedFastForwards.add(second)
  // the first seat is ready, so pressure cannot displace the second one
  held.inflated = { flushes: 10, version: 4 }
  writers.landing = landing

  const hint = writers._hintFastForward(key, 5)
  await waitFor(() => release !== null)

  // the landing cleanup finishes while the trust answer is still pending
  writers.landing = null
  release(true)
  await hint

  const deferred = writers._directRetry
  t.ok(deferred, 'the landing follow-up was deferred')
  if (deferred !== null) {
    t.ok(b4a.equals(deferred.key, key), 'the deferred coordinate is the follow-up')
    t.is(deferred.length, 5, 'the announced length was kept')
    writers._cancelDirectRetry()
  }

  t.teardown(() => {
    for (const ff of [landing, second]) ff.close()
  })
})

// a retry token is kept through the async trust check, so invalidating the
// view cancels the attempt instead of letting it admit a candidate later
test('untrusted-writers - invalidating a view cancels a waiting retry', async function (t) {
  const rigKey = crypto.keyPair().publicKey
  const key = crypto.keyPair().publicKey
  const { writers } = directRig(t, rigKey, { active: true })

  writers.directRetryTimeout = 10
  writers.auto._workingView = { view: null }
  let release = null
  writers.auto.trusted = {
    epoch: 0,
    isTrusted: () => new Promise((resolve) => (release = resolve)),
    isPinned: () => false
  }

  writers._deferDirectAt(key, 5)
  await waitFor(() => release !== null)

  writers.invalidateDirect()
  t.absent(writers._directRetry, 'the token was cancelled while the trust check waited')

  release(true)
  await new Promise((resolve) => setImmediate(resolve))

  const id = b4a.toHex(key)
  t.absent(writers.fastForwards.get(id), 'the cancelled retry created no candidate')
  t.absent(
    [...writers.hintedFastForwards].some((ff) => ff.id === id),
    'the cancelled retry took no seat'
  )
})

// a fresh smaller announcement may admit the key before its deferred higher
// coordinate fires: asking for the seat must carry that higher length over
test('untrusted-writers - a smaller early admission keeps a higher deferred length', async function (t) {
  const rigKey = crypto.keyPair().publicKey
  const key = crypto.keyPair().publicKey
  const { writers } = directRig(t, rigKey, { active: true })

  writers.auto._workingView = { view: null }
  writers.auto.trusted = {
    epoch: 0,
    isTrusted: () => Promise.resolve(true),
    isPinned: () => false
  }

  writers._deferDirectAt(key, 10)
  await writers._hintFastForward(key, 5)

  const ff = writers.fastForwards.get(b4a.toHex(key))
  t.ok(ff && writers.hintedFastForwards.has(ff), 'the smaller announcement admitted the key')
  if (ff !== undefined && ff !== null) {
    t.is(ff.directWatcher.hint, 10, 'the higher deferred length was not dropped')
    t.is(ff.directWatcher.retried, false, 'a plain admission did not spend the retry budget')
  }
  t.absent(writers._directRetry, 'the deferred token was consumed')
})

// a seat already spent its one grace before it was displaced: its retry keeps
// that spent state, arms no timer and still settles instead of lingering
test('untrusted-writers - a retry after an expired grace does not arm another', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers } = directRig(t, key, { active: true, length: 2 })

  writers.directRetryTimeout = 10
  writers.auto._workingView = { view: null }
  writers.auto.trusted = {
    epoch: 0,
    isTrusted: () => Promise.resolve(true),
    isPinned: () => false
  }

  ff.announceDirect(2)
  await waitFor(() => ff.directWatcher !== null)
  const deadline = Date.now() - 1
  ff.directWatcher.graced = true
  ff.directWatcher.expired = true
  ff.directWatcher.deadline = deadline

  writers._deferDirect(ff)
  t.ok(writers._directRetry, 'the displaced seat got its retry')
  t.is(writers._directRetry.deadline, deadline, 'the spent deadline was carried')

  writers._releaseDirect(ff)

  let again = null
  await waitFor(() => {
    again = writers.fastForwards.get(b4a.toHex(key))
    return again !== undefined && writers.hintedFastForwards.has(again)
  })

  const watcher = again.directWatcher
  t.ok(watcher, 'the retry has a watcher')
  t.is(watcher.graced, true, 'the retry did not arm another grace')
  t.is(watcher.expired, true, 'the retry kept the spent deadline')
  t.is(watcher.deadline, deadline, 'the retry kept the spent deadline')
  t.is(watcher.grace, null, 'the spent deadline did not arm a timer')

  await waitFor(() => watcher.activeRequests.length === 1)
  t.ok(core.settle(1, core.block(2)), 'the retry read its signed tip')

  await t.execution(
    waitFor(() => !writers.hintedFastForwards.has(again), { timeout: 2000 }),
    'the settled retry did not linger without a deadline'
  )

  t.absent(again.directWatcher, 'the settled retry was detached')
  t.teardown(() => again.close())
})

// a live grace survives a displacement with only the time it has left: the
// retry neither renews the window nor turns it into an immediate expiry
test('untrusted-writers - a displaced live grace keeps its remaining time', async function (t) {
  const key = crypto.keyPair().publicKey
  const timeout = 600
  const { ff, writers } = await expiryRig(t, key, { timeout })
  const watcher = ff.directWatcher

  writers.directRetryTimeout = 10
  writers.auto._workingView = { view: null }
  writers.auto.trusted = {
    epoch: 0,
    isTrusted: () => Promise.resolve(true),
    isPinned: () => false
  }

  t.ok(watcher.grace !== null, 'the seat is inside its one grace')
  const deadline = watcher.deadline
  t.ok(deadline > Date.now(), 'the grace has a future absolute deadline')

  await new Promise((resolve) => setTimeout(resolve, 300))

  writers._deferDirect(ff)
  const pending = writers._directRetry
  t.ok(pending, 'the graced seat got its retry')
  t.is(pending.deadline, deadline, 'the original deadline was carried')
  t.is(pending.landed, 2, 'the signed length it had reached was carried')

  writers._releaseDirect(ff)

  let again = null
  await waitFor(() => {
    again = writers.fastForwards.get(b4a.toHex(key))
    return again !== undefined && writers.hintedFastForwards.has(again)
  })

  const retried = again.directWatcher
  t.ok(retried, 'the retry has a watcher')
  t.is(retried.deadline, deadline, 'the retry kept the original deadline')
  t.is(retried.expired, false, 'a live grace was not cut to an immediate expiry')
  t.ok(retried.grace !== null, 'the remaining time runs on a timer')
  t.is(retried.landed, 2, 'the retry did not forget the signed length it reached')

  const retriedAt = Date.now()
  await waitFor(() => retried.expired, { timeout: 2000 })
  const elapsed = Date.now() - retriedAt

  t.ok(elapsed < timeout - 100, `the retry kept the remaining grace (${elapsed}ms)`)
  await waitFor(() => !writers.hintedFastForwards.has(again), { timeout: 2000 })
  t.absent(again.directWatcher, 'the carried deadline settled the seat')
  t.teardown(() => again.close())
})

// an inflated head the drain rejects is not a landing in hand: the displaced
// seat still gets its retry, while a landable one needs none
test('untrusted-writers - an unlandable inflated head does not spend the retry', function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, writers } = directRig(t, key, { active: true })

  writers.auto.system.flushes = 10
  ff.inflated = { flushes: 10, version: 4 }

  t.is(writers._isLandable(ff.inflated), false, 'the candidate is not landable')
  writers._deferDirect(ff)
  t.ok(writers._directRetry, 'the unlandable candidate still got its retry')
  writers._cancelDirectRetry()

  ff.inflated = { flushes: 20, version: 4 }
  t.is(writers._isLandable(ff.inflated), true, 'the candidate is landable')
  writers._deferDirect(ff)
  t.absent(writers._directRetry, 'a landable candidate needs no retry')
})

// a candidate shared with an ordinary owner can outlive its direct seat: a new
// announcement attaches a fresh seat, which must not inherit the retry budget
// or the announced length of the seat already displaced
test('untrusted-writers - a new seat on a former shared candidate gets its own retry', async function (t) {
  const key = crypto.keyPair().publicKey
  const { writers } = directRig(t, key, { active: true })

  writers.auto._workingView = { view: null }
  writers.auto.trusted = {
    epoch: 0,
    isTrusted: () => Promise.resolve(true),
    isPinned: () => false
  }

  // the first seat was admitted by a retry and announced a high coordinate
  writers._deferDirectAt(key, 5)
  await writers._hintFastForward(key, 5, writers._directRetry)

  const shared = writers.fastForwards.get(b4a.toHex(key))
  t.ok(shared && writers.hintedFastForwards.has(shared), 'the retry took the first seat')
  const first = shared.directWatcher
  t.ok(first !== null && first.retried, 'the retried seat spent its own budget')

  // an ordinary owner keeps the candidate once the direct seat is displaced
  writers.refFastForward(key)
  writers._releaseDirect(shared)
  t.is(shared.refs, 1, 'the ordinary ref kept the candidate')

  // a fresh, non-retry announcement attaches a new seat to that candidate
  await writers._hintFastForward(key, 3)
  const second = shared.directWatcher
  t.ok(second !== null && second !== first, 'the fresh announcement attached a new seat')
  t.is(second.retried, false, 'the new seat has its own retry budget')
  t.absent(writers._directRetry, 'the announcement did not consume a retry')

  writers._deferDirect(shared)
  const pending = writers._directRetry
  t.ok(pending, 'the new seat got its own retry')
  if (pending !== null) {
    t.is(pending.length, 3, 'the new announcement, not the stale one, was carried')
  }
  writers._cancelDirectRetry()
})

// a landing candidate can be the second seat: a third key hinted after the
// system reset must not displace its in-flight same-key follow-up
test('untrusted-writers - a landing protects its same-key follow-up from pressure', async function (t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const stalled = crypto.keyPair().publicKey
  const pressure = crypto.keyPair().publicKey

  const mirror = await create(t, admin.key, {
    isTrusted: (key) =>
      b4a.equals(key, target.local.key) || b4a.equals(key, stalled) || b4a.equals(key, pressure)
  })

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, mirror)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  const data = target.store.replicate(true)
  const stream = mirror.replicate(false)
  data.pipe(stream).pipe(data)

  let link = [data, stream]
  t.teardown(() => {
    for (const s of link) s.destroy()
  })

  mirror.writers.maxUntrustedWriters = mirror.writers.size
  mirror.writers.directGraceTimeout = 5000

  const landing = holdLanding(t, mirror)
  const moves = []
  mirror.on('move-to', () => moves.push(mirror.system.flushes))
  const targetHex = b4a.toHex(target.local.key)
  const seats = () => [...mirror.writers.hintedFastForwards]

  // the stalled key takes the first seat, the useful one the second
  mirror.writers.wakeup(stalled, 1)
  await waitFor(() => mirror.writers.fastForwards.has(b4a.toHex(stalled)))
  mirror.writers.wakeup(target.local.key, target.local.length)
  await landing.started

  t.is(seats().length, 2, 'the useful candidate is the second seat')

  // keep the newer metadata off the mirror until the first landing commits
  data.destroy()
  stream.destroy()

  for (let i = 40; i < 80; i++) await target.append(encode({ target: i }))

  // the same-key follow-up and third-key pressure arrive after the reset of
  // the landing, before fastForwarded() runs its cleanup
  const reset = mirror.system.reset.bind(mirror.system)
  let injected = false
  mirror.system.reset = async function (...args) {
    const result = await reset(...args)
    if (!injected) {
      injected = true
      mirror._wakeup.hint({ key: target.local.key, length: target.local.length })
      mirror._wakeup.hint({ key: pressure, length: 1 })
    }
    return result
  }

  landing.release()

  await t.execution(
    waitFor(() => moves.length >= 1, { timeout: 5000 }),
    'the first head landed'
  )

  t.ok(mirror.writers.fastForwards.has(targetHex), 'the landed challenger kept its seat')
  t.ok(mirror.writers.fastForwards.get(targetHex).directWatcher, 'its follow-up watcher stayed')
  t.absent(
    mirror.writers.fastForwards.get(b4a.toHex(pressure)),
    'third-key pressure did not take it'
  )

  // now the newer metadata can arrive and the same key must still move again
  const nextData = target.store.replicate(true)
  const nextStream = mirror.replicate(false)
  nextData.pipe(nextStream).pipe(nextData)
  link = [nextData, nextStream]

  await t.execution(
    waitFor(() => moves.length >= 2, { timeout: 5000 }),
    'the follow-up landed after the pressure passed'
  )

  const entry = await mirror.view.get(b4a.from('latest'))
  t.is(decode(entry.value).target, 79, 'the follow-up value landed')
  t.is(mirror.stats.fastForwards, 2, 'two ordinary landings, no repeat hint')
})

// a local core double for the direct-watcher tests: tip blocks are supplied by
// the test. A block that is not there stays pending until `settle`, unless
// `immediate` resolves it with null. `active` runs the real ActiveWriters
// consumption path, otherwise the seat only records releases and grace
// expiries.
function directRig(t, key, opts = {}) {
  const WriterFastForward = require('../lib/fast-forward.js')
  const encoding = require('../lib/encoding.js')
  const listeners = new Set()
  const pending = []
  const reads = []
  const cancelled = []

  function block(at, value = null, views = { flushes: at, system: { key, start: 0, length: 1 } }) {
    return encoding.encodeOplog({
      version: 4,
      timestamp: 0,
      links: [],
      batch: null,
      views,
      trusted: null,
      witness: null,
      approvals: null,
      optimistic: false,
      value,
      hash: null,
      weightHint: 0,
      drift: 0
    })
  }

  const core = {
    length: opts.length || 0,
    blocks: new Map(),
    pending,
    reads,
    cancelled,
    block,
    ready: () => opts.ready || Promise.resolve(),
    close: () => Promise.resolve(),
    on(name, fn) {
      listeners.add(fn)
    },
    off(name, fn) {
      listeners.delete(fn)
    },
    get(index, readOpts = {}) {
      reads.push(index)
      if (core.blocks.has(index)) return Promise.resolve(core.blocks.get(index))
      if (opts.immediate) return Promise.resolve(null)

      const session = readOpts.activeRequests || []

      return new Promise((resolve, reject) => {
        const ref = {
          index,
          session,
          resolve,
          context: {
            replicator: { queueUpdateAll() {} },
            detach(self, err) {
              cancelled.push(index)
              const i = pending.indexOf(self)
              if (i !== -1) pending.splice(i, 1)
              const j = session.indexOf(self)
              if (j !== -1) session.splice(j, 1)
              reject(err || new Error('cancelled'))
            }
          }
        }

        pending.push(ref)
        session.push(ref)
      })
    },
    settle(index, value) {
      const i = pending.findIndex((ref) => ref.index === index)
      if (i === -1) return false

      const [ref] = pending.splice(i, 1)
      const j = ref.session.indexOf(ref)
      if (j !== -1) ref.session.splice(j, 1)
      ref.resolve(value)
      return true
    },
    append(value) {
      core.blocks.set(core.length, value)
      core.length++
      for (const fn of listeners) fn()
    },
    grow() {
      core.length++
      for (const fn of listeners) fn()
    }
  }

  let writers

  if (opts.active) {
    const { ActiveWriters } = require('../lib/writers.js')
    const auto = {
      local: { key: crypto.keyPair().publicKey },
      emit() {},
      _ffEnabled: true,
      openCore: () => core,
      system: { flushes: 0, version: 4, isGenesis: () => false },
      remapped: false,
      committing: false
    }

    writers = new ActiveWriters(auto)
    writers.auto = auto
    writers.directGraceTimeout = opts.timeout || 1000
    // the test calls the real consumption path with the length a landing reached
    writers.moved = () => Promise.resolve()
    writers.rankFastForwards = () => {}
  } else {
    writers = {
      auto: { openCore: () => core },
      directGraceTimeout: opts.timeout || 25,
      released: [],
      graces: [],
      rankFastForwards() {},
      _releaseDirect(writerFastForward) {
        writers.released.push(writerFastForward)
      },
      _expireDirect(watcher) {
        writers.graces.push(watcher)
      }
    }
  }

  let ff

  if (opts.active) {
    ff = writers.refFastForward(key)
    writers.hintedFastForwards.add(ff)
  } else {
    ff = new WriterFastForward(writers, key, b4a.toHex(key), 0)
  }

  t.teardown(() => ff.close())

  return { ff, core, writers }
}

// an active direct candidate with view trust installed
function trustedRig(t, key, opts = {}) {
  const TrustedPeers = require('../lib/trusted.js')
  const rig = directRig(t, key, { active: true, ...opts })

  rig.writers.auto.writers = rig.writers
  rig.writers.auto.trusted = new TrustedPeers(rig.writers.auto, { isTrusted: () => true })

  return rig
}

// a direct seat that announced 5 while the signed tip is at 2
async function hintedRig(t, key, opts = {}) {
  const rig = directRig(t, key, { length: 2, immediate: true, active: true, ...opts })

  rig.core.blocks.set(1, rig.core.block(2, encode({ target: 1 })))
  rig.ff.announceDirect(5)
  await waitFor(() => rig.ff.head !== null && rig.ff.head.length === 2)

  return { ...rig, watcher: rig.ff.directWatcher }
}

// the same seat after the first landing armed its one grace
async function expiryRig(t, key, opts = {}) {
  const rig = await hintedRig(t, key, opts)
  await rig.writers.fastForwarded(rig.ff, { key, length: 2 })
  return rig
}

// a mirror with two local flushes to restore while a third is the current head
async function undoRig(t) {
  const admin = await create(t)
  const target = await create(t, admin.key)
  const mirror = await create(t, admin.key)

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await admin.append(encode({ addWriter: mirror.local.id, weight: 1 }))
  await replicateAndSync(admin, target, mirror)

  // the mirror never reads the target's oplog; a real undo test feeds its
  // candidate directly and only needs these signed blocks for the record
  await target.append(encode({ target: 0 }))
  await target.append(encode({ target: 1 }))
  await replicateAndSync(admin, target)

  await mirror.append(encode({ mirror: 0 }))
  await mirror.append(encode({ mirror: 1 }))
  const undoHead = { ...mirror.system.bee.head() }
  await mirror.append(encode({ mirror: 2 }))

  return { target, mirror, undoHead }
}

// run one real undo round through the pause, move and finish boundary
async function undoOnce(mirror, undoHead) {
  const topo = require('../lib/topo.js')
  const sort = topo.sort
  topo.sort = () => ({ undo: undoHead, view: null, tip: [] })

  try {
    await mirror._processBatch([
      { key: mirror.local.key, length: mirror.local.length, hash: null, links: [] }
    ])
  } finally {
    topo.sort = sort
  }
}

function holdLanding(t, auto) {
  let release = null
  let onStarted = null
  let held = true

  const started = new Promise((resolve) => {
    onStarted = resolve
  })

  const gate = new Promise((resolve) => {
    release = resolve
  })

  const apply = auto._applyFastForward.bind(auto)

  auto._applyFastForward = async function (ff) {
    if (!held) return apply(ff)
    held = false
    onStarted()
    await gate
    return apply(ff)
  }

  // release before the instance teardown closes a drain that may hold the gate
  t.teardown(() => release(), { order: -1 })

  return { started, release: () => release() }
}

test('untrusted-writers - close settles while a hint trust check hangs', async function (t) {
  const candidate = crypto.keyPair().publicKey
  let release = null

  const admin = await create(t)
  const mirror = await create(t, admin.key, {
    isTrusted(key) {
      if (!b4a.equals(key, candidate)) return false
      return new Promise((resolve) => {
        release = resolve
      })
    }
  })

  await replicateAndSync(admin, mirror)

  mirror.writers.maxUntrustedWriters = mirror.writers.size
  mirror.writers.wakeup(candidate, 1)

  await waitFor(() => release !== null)
  await mirror.close()

  release(true)
  await new Promise((resolve) => setImmediate(resolve))

  t.absent(mirror.writers.get(candidate), 'the closed instance opened nothing')
  t.absent(
    mirror.writers.fastForwards.get(b4a.toHex(candidate)),
    'the closed instance kept no candidate'
  )
  t.absent(
    [...mirror.writers.hintedFastForwards].some((ff) => b4a.equals(ff.key, candidate)),
    'the closed instance kept no direct owner'
  )
})
