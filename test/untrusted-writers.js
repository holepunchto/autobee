const test = require('brittle')
const crypto = require('hypercore-crypto')
const ID = require('hypercore-id-encoding')
const b4a = require('b4a')
const encoding = require('../lib/encoding.js')
const { create, replicate, replicateAndSync, sync, same, encode, waitFor } = require('./helpers')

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

test('untrusted-writers - an answer from before a clear decides but is not cached', async function (t) {
  const TrustedPeers = require('../lib/trusted.js')
  const key = crypto.keyPair().publicKey
  const reference = { length: 1 }
  const answers = []

  const trusted = new TrustedPeers(
    {
      key: crypto.keyPair().publicKey,
      system: { isGenesis: () => false, indexers: null }
    },
    { isTrusted: () => new Promise((resolve) => answers.push(resolve)) }
  )

  const first = trusted.isTrusted(key, reference)
  await waitFor(() => answers.length === 1)
  const joined = trusted.isTrusted(key, reference)
  t.is(answers.length, 1, 'the second caller joined the pending lookup')

  // an undo drops what was cached, the lookup in flight is left to answer
  trusted.clear()

  const second = trusted.isTrusted(key, reference)
  await waitFor(() => answers.length === 2)

  // revoking is best effort: the old answer still decides for who asked
  answers[0](true)
  t.is(await first, true, 'the answer in flight decides its caller')
  t.is(await joined, true, 'and the caller that joined it')
  t.absent(trusted.trusted.get(b4a.toHex(key)), 'it is not cached past the clear')

  answers[1](true)
  t.is(await second, true, 'the lookup after the clear decides on its own')
  t.ok(trusted.trusted.get(b4a.toHex(key)), 'and is cached')

  t.is(await trusted.isTrusted(key, reference), true, 'the cached answer serves')
  t.is(answers.length, 2, 'without asking the hook')

  // a pin is not a view decision, a clear keeps it
  const pinned = crypto.keyPair().publicKey
  trusted.pin(pinned)
  trusted.clear()
  t.is(await trusted.isTrusted(pinned, reference), true, 'pinned trust is preserved')
  t.is(answers.length, 2, 'without asking the hook')
})

test('untrusted-writers - a rejected trust hook stays observable', async function (t) {
  const TrustedPeers = require('../lib/trusted.js')
  const key = crypto.keyPair().publicKey
  const reference = { length: 1 }
  const lookups = []

  const trusted = new TrustedPeers(
    {
      key: crypto.keyPair().publicKey,
      system: { isGenesis: () => false, indexers: null }
    },
    {
      isTrusted: () =>
        new Promise((resolve, reject) => {
          lookups.push({ resolve, reject })
        })
    }
  )

  const first = trusted.isTrusted(key, reference)
  await waitFor(() => lookups.length === 1)

  trusted.clear()

  const second = trusted.isTrusted(key, reference)
  await waitFor(() => lookups.length === 2)

  lookups[0].reject(new Error('refused'))
  await t.exception(first, /refused/, 'the hook rejection is observable')

  // the old lookup's cleanup must leave the current one in place
  const third = trusted.isTrusted(key, reference)
  t.is(lookups.length, 2, 'the later caller joined the current lookup')

  lookups[1].resolve(true)
  t.is(await second, true, 'the current lookup is still there')
  t.is(await third, true, 'and its answer reaches every caller')
})

test('untrusted-writers - a trusted key is admitted through the ordinary writer at the cap', async function (t) {
  const candidate = crypto.keyPair().publicKey
  const refused = crypto.keyPair().publicKey

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0

  let resolveCandidate = null
  let resolveRefused = null
  let candidateStarted = null
  let refusedStarted = null
  const candidateCheck = new Promise((resolve) => (candidateStarted = resolve))
  const refusedCheck = new Promise((resolve) => (refusedStarted = resolve))

  auto.trusted.hooks.isTrusted = (key) => {
    if (b4a.equals(key, candidate)) {
      candidateStarted()
      return new Promise((resolve) => (resolveCandidate = resolve))
    }
    if (b4a.equals(key, refused)) {
      refusedStarted()
      return new Promise((resolve) => (resolveRefused = resolve))
    }
    return false
  }

  const exemptions = trackExemptions(auto.writers)

  // two hints for the trusted key while its check is in flight, and one refused
  auto.writers.wakeup(candidate, 2)
  auto.writers.wakeup(candidate, 5)
  auto.writers.wakeup(refused, 1)

  await Promise.all([candidateCheck, refusedCheck])
  t.is(auto.writers.get(candidate), null, 'the unresolved key adds no writer')
  t.is(auto.writers.get(refused), null, 'a refused key adds no writer')

  resolveRefused(false)
  await Promise.all(exemptions.get(b4a.toHex(refused)))
  t.is(auto.writers.get(refused), null, 'a negative answer leaves it out')

  resolveCandidate(true)
  await Promise.all(exemptions.get(b4a.toHex(candidate)))

  const writer = auto.writers.get(candidate)
  t.ok(writer, 'the positive answer admitted a writer')
  t.is(writer.announcedLength, 5, 'the greatest of the two announced lengths was delivered')
  t.is(
    auto.writers.active.get(b4a.toHex(candidate)),
    writer,
    'it is the one ordinary writer for the key'
  )
  t.absent(
    auto.writers.fastForwards.get(b4a.toHex(candidate)),
    'no fast-forward candidate was added'
  )
})

test('untrusted-writers - a trust check released after close opens nothing', async function (t) {
  const candidate = crypto.keyPair().publicKey

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0

  let resolveCandidate = null
  let candidateStarted = null
  const candidateCheck = new Promise((resolve) => (candidateStarted = resolve))

  auto.trusted.hooks.isTrusted = (key) => {
    if (!b4a.equals(key, candidate)) return false
    candidateStarted()
    return new Promise((resolve) => (resolveCandidate = resolve))
  }

  const exemptions = trackExemptions(auto.writers)

  auto.writers.wakeup(candidate, 1)
  await candidateCheck

  await auto.close()
  resolveCandidate(true)
  await Promise.all(exemptions.get(b4a.toHex(candidate)))

  t.absent(auto.writers.get(candidate), 'the closed instance opened no writer')
  t.absent(auto.writers.fastForwards.get(b4a.toHex(candidate)), 'and kept no candidate')
})

test('untrusted-writers - a refused wakeup during a local handoff keeps the incoming core ours', async function (t) {
  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  const core = auto.store.get({ name: 'rotate-target' })
  await core.ready()

  // a remote owner already tracks the incoming key, as if hinted before the rotation
  const remote = auto.writers.add(core.key)

  // no gc while the handoff is held open
  auto.writers.refresh = () => Promise.resolve()

  // pause the handoff exactly where it waits for that remote owner to close
  let releaseHandoff = null
  let handoffStarted = null
  const handoff = new Promise((resolve) => (handoffStarted = resolve))
  const remoteClose = remote.close.bind(remote)
  remote.close = async () => {
    const closing = remoteClose()
    handoffStarted()
    await new Promise((resolve) => (releaseHandoff = resolve))
    await closing
  }

  const rotated = new Promise((resolve) => auto.once('rotate-local-writer', resolve))
  const setting = auto.setLocal(core.key)
  await handoff

  t.ok(
    b4a.equals(auto.local.key, core.key),
    'the incoming core is authoritative before the handoff'
  )
  t.absent(auto.writers.get(core.key), 'the remote owner left the table')

  auto.writers.maxUntrustedWriters = 0

  let resolveCandidate = null
  let candidateStarted = null
  const candidateCheck = new Promise((resolve) => (candidateStarted = resolve))

  auto.trusted.hooks.isTrusted = (key) => {
    if (!b4a.equals(key, core.key)) return false
    candidateStarted()
    return new Promise((resolve) => (resolveCandidate = resolve))
  }

  const exemptions = trackExemptions(auto.writers)

  // an untrusted peer's hint for our incoming core is refused, then trusted
  auto.writers.wakeup(core.key, 7)
  await candidateCheck

  resolveCandidate(true)
  await Promise.all(exemptions.get(b4a.toHex(core.key)))

  t.absent(auto.writers.get(core.key), 'no replacement remote writer was created while we rotate')

  releaseHandoff()
  await setting
  await rotated

  const local = auto.writers.localWriter
  t.ok(b4a.equals(local.key, core.key), 'the handoff adopted our incoming core')
  t.is(local.announcedLength, 0, 'and no peer demand was recorded on it')
  t.is(auto.writers.active.get(b4a.toHex(core.key)), local, 'exactly one writer tracks it')
})

test('untrusted-writers - a denial from an undone view is asked again', async function (t) {
  const candidate = crypto.keyPair().publicKey

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0

  let calls = 0
  let resolveCandidate = null
  let candidateStarted = null
  const candidateCheck = new Promise((resolve) => (candidateStarted = resolve))

  auto.trusted.hooks.isTrusted = (key) => {
    if (!b4a.equals(key, candidate)) return false

    calls++

    if (calls === 1) {
      candidateStarted()
      return new Promise((resolve) => (resolveCandidate = resolve))
    }

    // the view the undo restored trusts it
    return true
  }

  auto.writers.wakeup(candidate, 3)
  await candidateCheck

  // what an undo does: the cache is dropped before the answer lands
  auto.trusted.clear()

  resolveCandidate(false)

  await t.execution(
    waitFor(() => auto.writers.get(candidate) !== null),
    'the restored view admitted'
  )

  t.is(calls, 2, 'the restored view decided again')
  t.is(auto.writers.get(candidate).announcedLength, 3, 'the hint kept its length')
  t.is(auto.writers.exemptions.size, 0, 'the record settled')
})

test('untrusted-writers - an admission in flight over an undo still admits', async function (t) {
  const candidate = crypto.keyPair().publicKey

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0

  let calls = 0
  let resolveCandidate = null
  let candidateStarted = null
  const candidateCheck = new Promise((resolve) => (candidateStarted = resolve))

  auto.trusted.hooks.isTrusted = (key) => {
    if (!b4a.equals(key, candidate)) return false

    calls++
    candidateStarted()
    return new Promise((resolve) => (resolveCandidate = resolve))
  }

  auto.writers.wakeup(candidate, 3)
  await candidateCheck

  auto.trusted.clear()
  resolveCandidate(true)

  await t.execution(
    waitFor(() => auto.writers.get(candidate) !== null),
    'the answer in flight admitted'
  )

  // revoking is best effort, but the undo still gets to drop the answer
  t.is(calls, 1, 'nothing was asked again')
  t.absent(auto.trusted.trusted.get(b4a.toHex(candidate)), 'it is not cached past the undo')
  t.is(auto.writers.exemptions.size, 0, 'the record settled')
})

test('untrusted-writers - cap-refused exemptions are bounded and coalesced', async function (t) {
  const keys = randomWriters(3)

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0
  auto.writers.maxExemptions = 2

  const calls = []
  const lookups = new Map()
  const [first, second, third] = keys.map((key) => b4a.toHex(key))
  const candidates = new Set([first, second, third])

  auto.trusted.hooks.isTrusted = (key) => {
    const hex = b4a.toHex(key)
    // the local writer is looked up by ordinary drains, the hints are not
    if (!candidates.has(hex)) return false
    calls.push(hex)
    return new Promise((resolve, reject) => lookups.set(hex, { resolve, reject }))
  }

  auto.writers.wakeup(keys[0], 1)
  auto.writers.wakeup(keys[0], 4)
  auto.writers.wakeup(keys[1], 1)
  auto.writers.wakeup(keys[2], 2)

  t.is(calls.length, 2, 'the duplicate and the hint past the budget started no lookup')
  t.is(auto.writers.exemptions.size, 2, 'the budget bounds the held hints')

  // the stalled hooks are not waited on by a drain
  await auto.update()
  t.pass('a stalled exemption does not block the drain')

  // a definite negative frees a slot and is not asked again
  lookups.get(second).resolve(false)
  await t.execution(
    waitFor(() => auto.writers.exemptions.size === 1),
    'the negative freed a slot'
  )
  t.is(calls.length, 2, 'a stable negative was not retried')

  auto.writers.wakeup(keys[2], 2)
  await t.execution(
    waitFor(() => calls.length === 3),
    'the dropped hint was retried'
  )

  // a throwing hook frees its slot too
  lookups.get(third).reject(new Error('hook refused'))
  await t.execution(
    waitFor(() => auto.writers.exemptions.size === 1),
    'the throwing hook freed a slot'
  )

  auto.writers.wakeup(keys[2], 2)
  await t.execution(
    waitFor(() => calls.length === 4),
    'the later announcement asked again'
  )

  lookups.get(first).resolve(true)
  lookups.get(third).resolve(true)
  await t.execution(
    waitFor(() => auto.writers.exemptions.size === 0),
    'every record settled'
  )

  const a = auto.writers.get(keys[0])
  t.ok(a, 'the trusted hint was admitted')
  t.is(a.announcedLength, 4, 'the greatest coalesced length was announced')

  const c = auto.writers.get(keys[2])
  t.ok(c, 'the retried hint was admitted')
  t.is(c.announcedLength, 2, 'and kept its length')
})

test('untrusted-writers - a pinned hint is not stranded behind stalled exemptions', async function (t) {
  const [blocked, alsoBlocked, pinned] = randomWriters(3)

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0
  auto.writers.maxExemptions = 2

  const waiting = new Set([b4a.toHex(blocked), b4a.toHex(alsoBlocked)])
  const lookups = new Map()
  let calls = 0

  auto.trusted.hooks.isTrusted = (key) => {
    const hex = b4a.toHex(key)
    if (!waiting.has(hex)) return false
    calls++
    return new Promise((resolve) => lookups.set(hex, resolve))
  }

  // unrelated lookups fill the budget
  auto.writers.wakeup(blocked, 1)
  auto.writers.wakeup(alsoBlocked, 1)
  await t.execution(
    waitFor(() => lookups.size === 2),
    'the blocking lookups started'
  )

  t.is(auto.writers.exemptions.size, 2, 'the budget is full')

  // a new key the host pins needs neither lookup nor slot
  auto.trusted.pin(pinned)
  auto.writers.wakeup(pinned, 2)

  t.ok(auto.writers.get(pinned), 'the pinned hint was admitted')
  t.is(calls, 2, 'and needed no view lookup')
  t.is(auto.writers.exemptions.size, 2, 'nor an exemption slot')

  // a pin that lands while its own hint waits decides that record too: the slot
  // goes back now, the call it cannot take back keeps counting until it settles
  auto.trusted.pin(alsoBlocked)
  auto.writers.wakeup(alsoBlocked, 3)

  const kept = auto.writers.get(alsoBlocked)
  t.ok(kept, 'the kept hint was admitted once its author was pinned')
  t.is(calls, 2, 'still without a further lookup')
  t.is(auto.writers.exemptions.size, 1, 'the pinned record released its slot')
  t.is(auto.writers._lookups, 2, 'its outstanding lookup still counts')

  lookups.get(b4a.toHex(alsoBlocked))(false)
  await t.execution(
    waitFor(() => auto.writers._lookups === 1),
    'the settled lookup released its call'
  )

  t.is(calls, 2, 'and was not asked again')
  t.is(auto.writers.get(alsoBlocked), kept, 'the admitted writer stays')
})

async function storedDrain(auto) {
  const buf = await auto.local.getUserData('autobee/previous-drain')
  return buf === null ? 0 : encoding.decodePreviousDrain(buf)
}

test('untrusted-writers - the boot cursor does not pass an unresolved exemption', async function (t) {
  const key = crypto.keyPair().publicKey

  let resolveLookup = null
  let lookupStarted = null
  const started = new Promise((resolve) => (lookupStarted = resolve))

  const auto = await create(t, {
    isTrusted(k) {
      if (!b4a.equals(k, key)) return false
      lookupStarted()
      return new Promise((resolve) => (resolveLookup = resolve))
    }
  })

  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0
  auto.writers.maxExemptions = 1

  auto.previousDrain = 1000
  await auto._storeBoot()
  t.is(await storedDrain(auto), 1000, 'a settled cursor persists')

  auto.writers.wakeup(key, 3)
  await started

  auto.previousDrain = 2000
  await auto._storeBoot()
  t.is(await storedDrain(auto), 1000, 'an unresolved exemption holds the cursor')

  // capacity frees while the exemption waits: an ordinary hint now tracks the
  // writer, so its announce cannot be the bump that releases the cursor
  auto.writers.maxUntrustedWriters = 2
  auto.writers.wakeup(key, 3)
  await auto.update()

  t.ok(auto.writers.get(key), 'the ordinary hint tracked the writer')

  resolveLookup(true)

  await t.execution(
    waitFor(async () => (await storedDrain(auto)) === 2000),
    'the cursor advanced'
  )
  t.pass('the settled exemption lets the cursor advance')
})

function trackExemptions(writers) {
  const pending = new Map()
  const admit = writers._runExemption.bind(writers)

  writers._runExemption = (record) => {
    const promise = admit(record)
    const hex = b4a.toHex(record.key)
    if (!pending.has(hex)) pending.set(hex, [])
    pending.get(hex).push(promise)
    return promise
  }

  return pending
}
