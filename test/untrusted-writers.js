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
  t.is(ff.hinted, 40, 'the highest hinted length was merged')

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
  t.teardown(() => {
    data.destroy()
    stream.destroy()
  })

  mirror.writers.maxUntrustedWriters = mirror.writers.size
  const landing = holdLanding(t, mirror)

  mirror.writers.wakeup(target.local.key, target.local.length)
  await landing.started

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
    waitFor(() => moves.length >= 2, { timeout: 5000 }),
    'both heads landed'
  )

  t.is(moves.length, 2, 'both the consumed and the newer coordinate landed')
  t.ok(moves[1] > moves[0], 'the second landing is the newer coordinate')
  t.is(mirror.stats.fastForwards, 2, 'two ordinary landings, no repeat hint')

  const entry = await mirror.view.get(b4a.from('latest'))
  t.is(decode(entry.value).target, 79, 'the final value is the newer coordinate')

  await t.execution(
    waitFor(() => [...mirror.writers.fastForwards.values()].every((ff) => !ff.direct)),
    'the direct candidates were released'
  )
  t.absent(mirror.writers.hintedFastForward, 'the consumed direct ref was released')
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
})
