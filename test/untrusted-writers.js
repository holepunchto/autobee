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
  const fillers = randomWriters(128)
  const values = fillers.map((key) => encode({ addWriter: ID.encode(key) }))
  values.push(encode({ addWriter: target.local.id, weight: 1 }))

  await admin.append(values)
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

// a sparse core can learn a newer signed length while the older tip is still
// being fetched: the pending read is preempted so the newer tip is not masked
test('untrusted-writers - signed growth preempts a pending direct tip read', async function (t) {
  const WriterFastForward = require('../lib/fast-forward.js')
  const encoding = require('../lib/encoding.js')
  const key = crypto.keyPair().publicKey
  const cancelled = []

  function block(length) {
    return encoding.encodeOplog({
      version: 4,
      timestamp: 0,
      links: [],
      batch: null,
      views: { flushes: length, system: { key, start: 0, length: 1 } },
      trusted: null,
      witness: null,
      approvals: null,
      optimistic: false,
      value: null,
      hash: null,
      weightHint: 0,
      drift: 0
    })
  }

  const core = {
    length: 2,
    blocks: new Map([[0, block(0)]]),
    listeners: new Set(),
    ready: () => Promise.resolve(),
    close: () => Promise.resolve(),
    on(name, fn) {
      this.listeners.add(fn)
    },
    off(name, fn) {
      this.listeners.delete(fn)
    },
    get(index, opts) {
      if (this.blocks.has(index)) return Promise.resolve(this.blocks.get(index))

      const session = opts.activeRequests

      return new Promise((resolve, reject) => {
        const ref = {
          context: {
            replicator: { queueUpdateAll() {} },
            detach(self, err) {
              const i = session.indexOf(self)
              if (i !== -1) session.splice(i, 1)
              cancelled.push(index)
              reject(err || new Error('cancelled'))
            }
          }
        }

        session.push(ref)
      })
    },
    append(value) {
      this.blocks.set(this.length, value)
      this.length++
      for (const fn of this.listeners) fn()
    }
  }

  const writers = {
    auto: { openCore: () => core },
    rankFastForwards() {},
    _releaseDirect() {
      t.fail('the direct seat was released on a signed append')
    }
  }

  const ff = new WriterFastForward(writers, key, b4a.toHex(key), 0, true)
  t.teardown(() => ff.close())

  ff.announceDirect(2)

  await t.execution(
    waitFor(() => ff.directWatcher && ff.directWatcher.activeRequests.length === 1),
    'one pending tip read'
  )

  const watcher = ff.directWatcher
  t.ok(watcher, 'the seat read the signed tip')
  if (watcher === undefined) return

  t.is(watcher.length, 2, 'the older signed tip is being read')

  core.append(block(2))

  await t.execution(
    waitFor(() => ff.head !== null && ff.head.length === 3),
    'the newer signed tip is read'
  )

  t.alike(cancelled, [1], 'the pending read was preempted')
  t.is(watcher.length, 3, 'the past read did not mask the new tip')
})

// an append that lands after the read loop's last look but before the reading
// flag is cleared cannot start a read itself: the settle must pick it up
test('untrusted-writers - signed growth appended while a tip read settles is not dropped', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers } = directCoreRig(t, key, 2)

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
  const { ff, core, writers } = directCoreRig(t, key, 2)

  ff.announceDirect(2)

  await waitFor(() => ff.directWatcher && ff.directWatcher.activeRequests.length === 1)

  const watcher = ff.directWatcher
  t.ok(watcher, 'the seat reads the signed tip')
  if (watcher === undefined) return

  // a positive wakeup beyond the verified tip, while its block is in flight
  ff.announceDirect(5)
  t.is(watcher.pending, true, 'the newer announce is pending')

  t.ok(core.settle(1, core.block(2)), 'the older tip was read')

  await waitFor(() => ff.head !== null && ff.head.length === 2)
  await waitFor(() => watcher.reading === false)

  t.is(watcher.pending, true, 'the older completion did not spend the newer announce')
  t.is(writers.released.length, 0, 'the seat was not released')
  t.is(writers.graces.length, 0, 'the completion did not start a grace')
})

// an append is the observation of its length: an announce that comes after it
// is not spent by the read of that already-seen length
test('untrusted-writers - an announce after a signed append survives its read', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core } = directCoreRig(t, key, 2)

  ff.announceDirect(2)

  await waitFor(() => ff.directWatcher && ff.directWatcher.activeRequests.length === 1)

  const watcher = ff.directWatcher
  t.ok(watcher, 'the seat reads the signed tip')
  if (watcher === undefined) return

  // the signed length grows, the newer tip block is not here yet
  core.grow()

  // the same author announces again before the newer tip is read
  ff.announceDirect(5)
  t.is(watcher.pending, true, 'the newer announce is pending')

  await waitFor(() => ff.directWatcher.activeRequests.some((request) => request.index === 2))
  t.ok(core.settle(2, core.block(3)), 'the newer tip was read')

  await waitFor(() => ff.head !== null && ff.head.length === 3)
  await waitFor(() => watcher.reading === false)

  t.is(watcher.pending, true, 'the append observation did not spend the newer announce')
})

// an announce older than the verified tip is still spent by that tip
test('untrusted-writers - a newer verified tip spends an older announce', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core } = directCoreRig(t, key, 1)

  core.blocks.set(0, core.block(1))

  ff.announceDirect(1)

  await waitFor(
    () => ff.directWatcher !== null && ff.directWatcher.reading === false && ff.head !== null
  )

  const watcher = ff.directWatcher
  t.ok(watcher, 'the seat read the verified tip')
  if (watcher === undefined) return

  ff.announceDirect(4)
  t.is(watcher.pending, true, 'the announce is newer than the tip read')

  await waitFor(() => watcher.reading === false)

  core.append(core.block(2))

  await waitFor(() => ff.head !== null && ff.head.length === 2)
  await waitFor(() => watcher.reading === false)

  t.is(watcher.pending, false, 'the verified tip that saw the announce spent it')
})

// a grace that starts while an older tip is being read is not cancelled by
// that already-started read completing
test('untrusted-writers - an older tip read cannot cancel a newer grace', async function (t) {
  const key = crypto.keyPair().publicKey
  const { ff, core, writers } = directCoreRig(t, key, 2)

  ff.announceDirect(2)

  await waitFor(() => ff.directWatcher && ff.directWatcher.activeRequests.length === 1)

  const watcher = ff.directWatcher
  t.ok(watcher, 'the seat reads the signed tip')
  if (watcher === undefined) return

  // a landing for an earlier head starts the one bounded grace meanwhile
  t.is(watcher.graceFor(1), true, 'the post-landing grace started')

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
  t.alike(
    writers.graces.map((g) => g.length),
    [1],
    'the grace ran once for the landing it guarded'
  )
})

// a hint that arrives while the direct core opens is newer than the cached tip:
// landing on the old tip must not spend it, and signed growth during its one
// bounded grace still lands
test('untrusted-writers - an opening hint follows growth past a cached signed tip', async function (t) {
  const key = crypto.keyPair().publicKey
  let release = null
  const ready = new Promise((resolve) => {
    release = resolve
  })
  const { ff, core, writers } = directLandingRig(t, key, { length: 2, ready })

  core.blocks.set(1, core.block(2, encode({ target: 1 })))

  ff.announceDirect(5)

  await waitFor(() => ff.directWatcher !== null)
  t.is(ff.directWatcher.core, null, 'the hint arrives while the core opens')

  release()
  await waitFor(() => ff.head !== null && ff.head.length === 2)
  t.alike(decode(ff.head.op.value), { target: 1 }, 'the cached signed value was read')

  const watcher = ff.directWatcher
  await writers.fastForwarded(ff, { key, length: 2 })

  t.is(ff.directWatcher, watcher, 'the old tip landing kept the direct seat')
  if (ff.directWatcher !== watcher) return
  t.ok(watcher.grace !== null, 'one bounded grace followed the opening hint')

  core.append(core.block(5, encode({ target: 4 })))

  await waitFor(() => ff.head !== null && ff.head.length === 3)
  t.alike(decode(ff.head.op.value), { target: 4 }, 'the signed growth was read')
  t.is(watcher.grace, null, 'the signed growth cancelled the grace')

  await writers.fastForwarded(ff, { key, length: 3 })
  t.absent(ff.directWatcher, 'the newer signed landing consumed the seat')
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
  const { ff, core, writers } = directLandingRig(t, key, { length: 4, ready })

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
  const { ff, core, writers } = directLandingRig(t, key, { length: 5, ready })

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
// an opening hint ahead of the reached length seeds the same bounded grace
test('untrusted-writers - a shared landing keeps an opening hint while it opens', async function (t) {
  const key = crypto.keyPair().publicKey
  let release = null
  const ready = new Promise((resolve) => {
    release = resolve
  })
  const { ff, core, writers } = directLandingRig(t, key, { length: 2, ready })

  core.blocks.set(1, core.block(2, encode({ target: 1 })))

  ff.announceDirect(5)
  await waitFor(() => ff.directWatcher !== null)

  const watcher = ff.directWatcher
  t.is(watcher.core, null, 'the shared candidate lands while the core opens')

  await writers.fastForwarded(ff, { key, length: 2 })

  t.is(ff.directWatcher, watcher, 'the shared landing kept the direct seat')
  if (ff.directWatcher !== watcher) return
  t.ok(watcher.grace !== null, 'the reached length seeded one bounded grace')

  release()
  await waitFor(() => ff.head !== null && ff.head.length === 2)
  t.ok(watcher.grace !== null, 'the equal cached read did not cancel the grace')

  core.append(core.block(5, encode({ target: 4 })))
  await waitFor(() => ff.head !== null && ff.head.length === 3)
  t.alike(decode(ff.head.op.value), { target: 4 }, 'the signed growth was read')
  t.is(watcher.grace, null, 'signed growth still preempts the grace')

  await writers.fastForwarded(ff, { key, length: 3 })
  t.absent(ff.directWatcher, 'the newer signed landing consumed the seat')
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

  const remaining = [...mirror.writers.fastForwards.values()].filter((ff) => ff.direct)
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

  const direct = () => [...mirror.writers.fastForwards.values()].filter((ff) => ff.direct)

  t.is(direct().length, 2, 'the two direct candidates compete')
  t.ok(mirror.writers.fastForwards.has(b4a.toHex(stalled)), 'the stalled one keeps its seat')
  t.ok(mirror.writers.fastForwards.has(b4a.toHex(target.local.key)), 'so does the useful one')

  // a third key at the bound does not displace the landable candidate
  mirror.writers.wakeup(pressure, 1)
  await new Promise((resolve) => setImmediate(resolve))
  t.is(direct().length, 2, 'the bound of two holds')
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
  t.is(direct().length, 2, 'the bound still holds')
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
    waitFor(() => [...mirror.writers.fastForwards.values()].every((ff) => !ff.direct)),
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
    waitFor(() => [...mirror.writers.fastForwards.values()].every((ff) => !ff.directWatcher)),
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
    t.is(ff.directWatcher.pending, false, 'the grace spends the announce signal')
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

  t.absent(ff.direct, 'the retained candidate is an ordinary one')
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

// a local core double for the direct-watcher timing tests: tip blocks are
// supplied by the test, and a block read that cannot be served yet stays
// pending until the test settles it
function directCoreRig(t, key, length = 0) {
  const WriterFastForward = require('../lib/fast-forward.js')
  const encoding = require('../lib/encoding.js')
  const listeners = new Set()
  const pending = []
  const reads = []

  function block(at) {
    return encoding.encodeOplog({
      version: 4,
      timestamp: 0,
      links: [],
      batch: null,
      views: { flushes: at, system: { key, start: 0, length: 1 } },
      trusted: null,
      witness: null,
      approvals: null,
      optimistic: false,
      value: null,
      hash: null,
      weightHint: 0,
      drift: 0
    })
  }

  const core = {
    length,
    blocks: new Map(),
    pending,
    reads,
    block,
    ready: () => Promise.resolve(),
    close: () => Promise.resolve(),
    on(name, fn) {
      listeners.add(fn)
    },
    off(name, fn) {
      listeners.delete(fn)
    },
    get(index, opts) {
      reads.push(index)
      if (core.blocks.has(index)) return Promise.resolve(core.blocks.get(index))

      return new Promise((resolve, reject) => {
        const ref = {
          index,
          session: opts.activeRequests,
          resolve,
          context: {
            replicator: { queueUpdateAll() {} },
            detach(self, err) {
              const i = pending.indexOf(self)
              if (i !== -1) pending.splice(i, 1)
              const j = ref.session.indexOf(self)
              if (j !== -1) ref.session.splice(j, 1)
              reject(err || new Error('cancelled'))
            }
          }
        }

        pending.push(ref)
        opts.activeRequests.push(ref)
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

  const writers = {
    auto: { openCore: () => core },
    directGraceTimeout: 25,
    released: [],
    graces: [],
    rankFastForwards() {},
    _releaseDirect(writerFastForward) {
      writers.released.push(writerFastForward)
    },
    _graceDirect(watcher, at) {
      writers.graces.push({ watcher, length: at })
    }
  }

  const ff = new WriterFastForward(writers, key, b4a.toHex(key), 0, true)
  t.teardown(() => ff.close())

  return { ff, core, writers }
}

// a direct seat over the real ActiveWriters consumption path: the private core
// can stay unready while the test announces, lands or grows the signed tip
function directLandingRig(t, key, opts = {}) {
  const { ActiveWriters } = require('../lib/writers.js')
  const encoding = require('../lib/encoding.js')
  const listeners = new Set()

  function block(at, value) {
    return encoding.encodeOplog({
      version: 4,
      timestamp: 0,
      links: [],
      batch: null,
      views: { flushes: at, system: { key, start: 0, length: 1 } },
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
    ready: () => opts.ready || Promise.resolve(),
    close: () => Promise.resolve(),
    on(name, fn) {
      listeners.add(fn)
    },
    off(name, fn) {
      listeners.delete(fn)
    },
    get(index) {
      return Promise.resolve(core.blocks.get(index) || null)
    },
    append(value) {
      core.blocks.set(core.length, value)
      core.length++
      for (const fn of listeners) fn()
    },
    block
  }

  const auto = {
    local: { key: crypto.keyPair().publicKey },
    emit() {},
    _ffEnabled: true,
    openCore: () => core,
    system: { flushes: 0, version: 4, isGenesis: () => false },
    remapped: false,
    committing: false
  }

  const writers = new ActiveWriters(auto)
  writers.auto = auto
  writers.directGraceTimeout = opts.directGraceTimeout || 1000
  // the test calls the real consumption path with the length a landing reached
  writers.moved = async () => {}
  writers.rankFastForwards = () => {}

  const ff = writers.refFastForward(key, true)
  writers.hintedFastForwards.add(ff)
  t.teardown(() => ff.close())

  return { ff, core, writers }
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
