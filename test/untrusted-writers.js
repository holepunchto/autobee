const test = require('brittle')
const crypto = require('hypercore-crypto')
const ID = require('hypercore-id-encoding')
const b4a = require('b4a')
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

test('untrusted-writers - a trusted writer past the cap is kept for fast-forward only', async function (t) {
  const candidate = crypto.keyPair().publicKey
  const refused = crypto.keyPair().publicKey

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0
  auto.trusted.hooks.isTrusted = (key) => b4a.equals(key, candidate)

  auto.writers.wakeup(refused, 1)
  auto.writers.wakeup(candidate, 5)

  await t.execution(
    waitFor(() => auto.writers.get(refused) === null),
    'an untrusted key is dropped'
  )

  const writer = auto.writers.get(candidate)
  t.ok(writer, 'the trusted key kept its writer')
  await t.execution(
    waitFor(() => writer.core !== null),
    'and opened its core'
  )
  t.ok(writer.fastForwardOnly, 'only to trigger a fast-forward')
  t.is(writer.announcedLength, 5, 'with its hint')
})

test('untrusted-writers - a pinned writer past the cap is kept without asking', async function (t) {
  const candidate = crypto.keyPair().publicKey

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0
  auto.trusted.hooks.isTrusted = (key) => {
    if (b4a.equals(key, candidate)) t.fail('the hook was asked')
    return false
  }
  auto.trusted.pin(candidate)

  auto.writers.wakeup(candidate, 5)

  const writer = auto.writers.get(candidate)
  await t.execution(
    waitFor(() => writer.core !== null),
    'it opened its core'
  )
  t.is(writer.announcedLength, 5)
})

test('untrusted-writers - a mirror at the cap fast-forwards to a trusted writer', async function (t) {
  const admin = await create(t)
  for (let i = 0; i < 40; i++) await admin.append(encode({ value: 'a' + i }))

  const mirror = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, admin.local.key)
  })

  // only the mirror's own writer fits, the admin is hinted past the cap
  await mirror.update()
  await mirror.writers.get(admin.local.key).close()
  mirror.writers.maxUntrustedWriters = 1

  const moved = new Promise((resolve) => mirror.once('move-to', resolve))

  replicate(admin, mirror)
  await moved

  t.ok(mirror.writers.get(admin.local.key).fastForwardOnly, 'the admin applied nothing')

  await sync(admin, mirror)
  t.ok(await same(admin, mirror), 'the mirror converged on the admin')
})

test('untrusted-writers - a mirror at the cap tries every listed trusted peer', async function (t) {
  const admin = await create(t)
  for (let i = 0; i < 40; i++) await admin.append(encode({ value: 'a' + i }))

  const offline = randomWriters(2)
  let listed = 0

  const mirror = await create(t, admin.key, {
    isTrusted: () => false,
    trustedPeers: () => {
      listed++
      return [offline[0], admin.local.key, offline[1]]
    }
  })

  await mirror.update()
  await mirror.writers.get(admin.local.key).close()
  mirror.writers.maxUntrustedWriters = 1

  replicate(admin, mirror)

  const moved = new Promise((resolve) => mirror.once('move-to', resolve))

  mirror.writers.wakeup(randomWriters(1)[0], 1)
  await moved

  t.is(listed, 2, 'the peers were listed again once it landed')
  t.is(mirror.writers.discovered.length, 3, 'every listed peer is a candidate')
  t.ok(mirror.writers.get(admin.local.key).fastForwardOnly, 'the admin applied nothing')

  await sync(admin, mirror)
  t.ok(await same(admin, mirror), 'the mirror converged on the admin')

  mirror.writers.maxUntrustedWriters = 8
  await mirror.writers.refresh()

  t.is(mirror.writers.discovered.length, 0, 'the candidates are released below the cap')
})

test('untrusted-writers - a listed peer keeps its writer open', async function (t) {
  const admin = await create(t)
  for (let i = 0; i < 40; i++) await admin.append(encode({ value: 'a' + i }))

  const mirror = await create(t, admin.key, {
    isTrusted: () => false,
    trustedPeers: () => [admin.local.key]
  })

  await mirror.update()
  await mirror.writers.get(admin.local.key).close()
  mirror.writers.maxUntrustedWriters = 1

  replicate(admin, mirror)

  const landed = new Promise((resolve) => mirror.once('move-to', resolve))

  mirror.writers.wakeup(randomWriters(1)[0], 1)
  await landed
  await mirror.update()

  const writer = mirror.writers.get(admin.local.key)

  // caught up and not a head, which is when a writer is closed as idle
  writer._isSystemHead = () => false
  await mirror.writers.refresh()

  t.is(mirror.writers.get(admin.local.key), writer, 'the listed writer was kept')
  t.ok(writer.core !== null, 'with its core open')

  // nothing announces the admin from here on, only its core tells
  mirror.writers.wakeup = () => {}

  const flushes = mirror.system.flushes
  const again = new Promise((resolve) => mirror.once('move-to', resolve))

  for (let i = 0; i < 40; i++) await admin.append(encode({ value: 'b' + i }))
  await again

  t.ok(mirror.system.flushes > flushes, 'the mirror landed on a newer head')

  mirror.writers.maxUntrustedWriters = 8
  await mirror.writers.refresh()

  t.absent(writer.isRetained, 'the writer is let go below the cap')
})

test('untrusted-writers - listed peers take no ordinary writer slots', async function (t) {
  const listed = randomWriters(3)

  const auto = await create(t, {
    isTrusted: () => false,
    trustedPeers: () => listed
  })

  await auto.append(encode({ value: 'a' }))
  auto.writers.maxUntrustedWriters = 4

  auto.writers.wakeup(randomWriters(1)[0], 1)
  await waitFor(() => auto.writers.hasDiscovered)

  t.is(auto.writers.fastForwardOnlyWriters, 3, 'the listed peers count as fast-forward only')
  t.is(
    auto.writers.size - auto.writers.fastForwardOnlyWriters,
    2,
    'the ordinary writers are as before'
  )

  for (const key of listed) {
    const w = auto.writers.get(key)
    t.ok(w.fastForwardOnly && w.isRetained, 'a listed peer is retained fast-forward only')
  }

  t.ok(auto.writers.track(randomWriters(1)[0]), 'there is still room for an ordinary writer')
})

test('untrusted-writers - a listing a move overtook is asked again', async function (t) {
  const answers = []

  const auto = await create(t, {
    isTrusted: () => false,
    trustedPeers: () => new Promise((resolve) => answers.push(resolve))
  })

  await auto.append(encode({ value: 'a' }))
  auto.writers.maxUntrustedWriters = 0

  auto.writers.wakeup(randomWriters(1)[0], 1)
  await waitFor(() => answers.length === 1)

  await auto.writers.moved()
  t.is(answers.length, 1, 'the listing in flight is not joined by another')

  answers[0]([])
  await waitFor(() => answers.length === 2)
  t.absent(auto.writers.hasDiscovered, 'the overtaken listing settled nothing')

  answers[1]([])
  await waitFor(() => auto.writers.hasDiscovered)
  t.is(answers.length, 2, 'the peers were listed once more')
})

test('untrusted-writers - an empty peer listing is asked again after leaving the cap', async function (t) {
  let listed = 0

  const auto = await create(t, {
    isTrusted: () => false,
    trustedPeers: () => {
      listed++
      return []
    }
  })

  await auto.append(encode({ value: 'a' }))
  auto.writers.maxUntrustedWriters = 0

  auto.writers.wakeup(randomWriters(1)[0], 1)
  await waitFor(() => auto.writers.hasDiscovered)

  auto.writers.maxUntrustedWriters = 8
  await auto.writers.refresh()
  t.absent(auto.writers.hasDiscovered, 'the empty listing was dropped below the cap')

  auto.writers.maxUntrustedWriters = 0
  auto.writers.wakeup(randomWriters(1)[0], 1)
  await waitFor(() => auto.writers.hasDiscovered)
  t.is(listed, 2, 'the hook was asked again')
})

test('untrusted-writers - a rejected peer listing is asked again', async function (t) {
  let listed = 0

  const auto = await create(t, {
    isTrusted: () => false,
    trustedPeers: () => {
      if (listed++ === 0) throw new Error('not yet')
      return []
    }
  })

  await auto.append(encode({ value: 'a' }))
  auto.writers.maxUntrustedWriters = 0

  auto.writers.wakeup(randomWriters(1)[0], 1)
  await waitFor(() => listed === 1 && !auto.writers.discovering)
  t.absent(auto.writers.hasDiscovered, 'the rejection settled nothing')

  auto.writers.wakeup(randomWriters(1)[0], 1)
  await waitFor(() => auto.writers.hasDiscovered)
  t.is(listed, 2, 'the hook was asked again')
})

test('untrusted-writers - a writer past the cap opens no core before it is trusted', async function (t) {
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

  auto.writers.wakeup(candidate, 1)
  await candidateCheck

  await auto.update()
  t.pass('the drain does not wait for the hook')
  t.is(auto.writers.get(candidate).core, null, 'no core is opened while the hook decides')

  await auto.close()
  resolveCandidate(true)

  t.absent(auto.writers.get(candidate), 'the closed instance kept no writer')
})

test('untrusted-writers - a writer past the cap applies again once there is room', async function (t) {
  const candidate = crypto.keyPair().publicKey

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0
  auto.writers.wakeup(candidate, 1)

  const writer = auto.writers.get(candidate)
  t.ok(writer.fastForwardOnly, 'past the cap it is fast-forward only')

  auto.writers.maxUntrustedWriters = 8

  t.is(auto.writers.track(candidate), writer, 'the same writer is tracked')
  t.absent(writer.fastForwardOnly, 'and is an ordinary one again')
})

test('untrusted-writers - a hint past the cap during a local handoff leaves our writer ordinary', async function (t) {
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

  auto.writers.maxUntrustedWriters = 0
  auto.writers.wakeup(core.key, 7)

  t.ok(auto.writers.get(core.key).fastForwardOnly, 'the hint landed past the cap')

  releaseHandoff()
  await setting
  await rotated

  const local = auto.writers.localWriter
  t.ok(b4a.equals(local.key, core.key), 'the handoff adopted our incoming core')
  t.absent(local.fastForwardOnly, 'and it applies its own nodes')
  t.is(local.announcedLength, 0, 'no peer demand was recorded on it')
})

test('untrusted-writers - hints for one key past the cap ask the hook once', async function (t) {
  const candidate = crypto.keyPair().publicKey

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0

  let calls = 0
  let resolveCandidate = null

  auto.trusted.hooks.isTrusted = (key) => {
    if (!b4a.equals(key, candidate)) return false
    calls++
    return new Promise((resolve) => (resolveCandidate = resolve))
  }

  auto.writers.wakeup(candidate, 2)
  auto.writers.wakeup(candidate, 5)
  auto.writers.wakeup(candidate, 3)

  await waitFor(() => resolveCandidate !== null)
  await auto.update()

  const writer = auto.writers.get(candidate)
  t.is(calls, 1, 'the hints share one lookup')

  resolveCandidate(true)

  await t.execution(
    waitFor(() => writer.core !== null),
    'the answer opened the core'
  )
  t.is(writer.announcedLength, 5, 'the greatest hinted length was kept')
  t.is(auto.writers.get(candidate), writer, 'one writer tracks the key')
})

test('untrusted-writers - a key refused past the cap is asked again on its next hint', async function (t) {
  const candidate = crypto.keyPair().publicKey

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0

  let calls = 0

  auto.trusted.hooks.isTrusted = (key) => {
    if (!b4a.equals(key, candidate)) return false
    calls++
    if (calls === 1) return Promise.reject(new Error('hook failed'))
    return calls > 2
  }

  auto.writers.wakeup(candidate, 1)
  await t.execution(
    waitFor(() => calls === 1 && auto.writers.get(candidate) === null),
    'a rejecting hook drops the writer'
  )

  await t.execution(auto.update(), 'and does not fail the drain')

  auto.writers.wakeup(candidate, 1)
  await t.execution(
    waitFor(() => calls === 2 && auto.writers.get(candidate) === null),
    'a refusal drops it too'
  )

  auto.writers.wakeup(candidate, 4)
  await t.execution(
    waitFor(() => {
      const w = auto.writers.get(candidate)
      return w !== null && w.core !== null
    }),
    'the next hint is trusted and opens the core'
  )

  t.is(calls, 3, 'every hint asked the hook')
  t.is(auto.writers.get(candidate).announcedLength, 4)
})

test('untrusted-writers - a trusted writer past the cap applies nothing until there is room', async function (t) {
  const admin = await create(t)
  for (let i = 0; i < 5; i++) await admin.append(encode({ value: 'a' + i }))

  // no fast-forward, so applying is the only way the mirror could move
  const mirror = await create(t, admin.key, {
    fastForward: false,
    isTrusted: (key) => b4a.equals(key, admin.local.key)
  })

  await mirror.update()
  await mirror.writers.get(admin.local.key).close()
  mirror.writers.maxUntrustedWriters = 1

  const done = replicate(admin, mirror)

  await t.execution(
    waitFor(() => {
      const w = mirror.writers.get(admin.local.key)
      return w !== null && w.core !== null && w.core.length === admin.local.length
    }),
    'the mirror learned how far the admin is'
  )

  for (let i = 0; i < 3; i++) {
    await mirror.update()
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  t.ok(mirror.writers.get(admin.local.key).fastForwardOnly, 'the admin is fast-forward only')
  t.is(await length(mirror, admin.local.key), 0, 'none of its nodes were applied')

  mirror.writers.maxUntrustedWriters = 8
  mirror.writers.changed(admin.local.key, false)

  await sync(admin, mirror)
  t.ok(await same(admin, mirror), 'with room it applies and the mirror converges')

  await done()
})

test('untrusted-writers - an undo keeps what was trusted', async function (t) {
  const key = crypto.keyPair().publicKey

  const auto1 = await create(t, { isTrusted: (k) => b4a.equals(k, key) })
  const auto2 = await create(t, auto1.key, { isTrusted: (k) => b4a.equals(k, key) })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  for (const auto of [auto1, auto2]) {
    t.ok(await auto.trusted.isTrusted(key, auto._workingView.view), 'the key is trusted')
  }

  // both write on their own, so one of the two tips is undone when they meet
  for (let i = 0; i < 5; i++) await auto1.append(encode({ msg: 'one', i }))
  for (let i = 0; i < 5; i++) await auto2.append(encode({ msg: 'two', i }))

  await replicateAndSync(auto1, auto2)

  t.ok(auto1.stats.undos + auto2.stats.undos > 0, 'a tip was undone')

  for (const auto of [auto1, auto2]) {
    t.ok(auto.trusted.trusted.get(b4a.toHex(key)), 'the answer is still cached')
  }
})

test('untrusted-writers - a freed slot promotes a waiting trusted writer', async function (t) {
  const [a, b, trusted] = randomWriters(3)

  const auto = await create(t, { isTrusted: (key) => b4a.equals(key, trusted) })
  await auto.append(encode({ init: true }))
  await auto.update()

  // the local writer is ordinary too, so three fills a cap of three
  auto.writers.maxUntrustedWriters = 3

  auto.writers.wakeup(a, 1)
  auto.writers.wakeup(b, 1)
  t.is(auto.writers.active.size, 3, 'the cap is full of ordinary writers')

  auto.writers.wakeup(trusted, 1)
  t.ok(auto.writers.get(trusted).fastForwardOnly, 'the trusted writer only triggers a ff')

  await auto.writers.get(a).close()

  auto.writers.wakeup(trusted, 2)
  t.absent(auto.writers.get(trusted).fastForwardOnly, 'the freed slot promoted it')
  t.is(auto.writers.active.size, 3, 'and promoting it allocated nothing')
})

test('untrusted-writers - the fast-forward-only count tracks the flag', async function (t) {
  const [a, b] = randomWriters(2)

  const auto = await create(t, { isTrusted: () => true })
  await auto.append(encode({ init: true }))
  await auto.update()

  const flagged = () => [...auto.writers.active.values()].filter((w) => w.fastForwardOnly).length

  auto.writers.maxUntrustedWriters = 1

  auto.writers.wakeup(a, 1)
  auto.writers.wakeup(b, 1)
  t.is(auto.writers.fastForwardOnlyWriters, flagged(), 'the count matches past the cap')

  auto.writers.maxUntrustedWriters = 4
  auto.writers.wakeup(a, 2)
  t.is(auto.writers.fastForwardOnlyWriters, flagged(), 'and after a promotion')

  await auto.writers.get(b).close()
  t.is(auto.writers.fastForwardOnlyWriters, flagged(), 'and after a close')
  t.is(auto.writers.fastForwardOnlyWriters, 0, 'nothing is left counted')
})

test('untrusted-writers - a writer added at the top weight past the cap is checked for a fast-forward', async function (t) {
  const admin = await create(t)
  const top = await create(t, admin.key)
  const low = await create(t, admin.key)

  await admin.append(encode({ addWriter: low.local.id, weight: admin.bootstrapWeight - 1 }))
  await admin.append(encode({ addWriter: top.local.id, weight: admin.bootstrapWeight }))
  await replicateAndSync(admin, top, low)

  await low.append(encode({ msg: 'from low' }))
  await top.append(encode({ msg: 'from top' }))
  await replicateAndSync(admin, top, low)

  // the admin is the only head, so nobody announces the other two
  await admin.append(encode({ msg: 'links them' }))

  const mirror = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, top.local.key)
  })

  // only our own writer and the admin fit
  mirror.writers.maxUntrustedWriters = 2

  const done = replicate(admin, mirror)

  await t.execution(
    waitFor(() => {
      const w = mirror.writers.get(top.local.key)
      return w !== null && w.fastForward !== null
    }),
    'the trusted top weight writer became a fast-forward candidate'
  )

  t.ok(mirror.writers.get(top.local.key).fastForwardOnly, 'it applies nothing')
  t.absent(mirror.writers.get(low.local.key), 'a lower weight is not tracked')

  await done()
})

test('untrusted-writers - a top weight writer past the cap with no head yet is kept', async function (t) {
  const admin = await create(t)
  const top = await create(t, admin.key)

  const mirror = await create(t, admin.key, {
    isTrusted: (key) => b4a.equals(key, top.local.key)
  })

  await admin.append(encode({ init: true }))
  await replicateAndSync(admin, mirror)

  mirror.writers.maxUntrustedWriters = 2

  await admin.append(encode({ addWriter: top.local.id, weight: admin.bootstrapWeight }))
  await replicateAndSync(admin, mirror)

  await t.execution(
    waitFor(() => {
      const w = mirror.writers.get(top.local.key)
      return w !== null && w.core !== null
    }),
    'the trusted writer opened its core'
  )

  for (let i = 0; i < 3; i++) {
    await mirror.update()
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  const writer = mirror.writers.get(top.local.key)

  t.ok(writer, 'it is not closed as idle while its head is unknown')
  t.ok(writer.fastForwardOnly, 'and still applies nothing')
})

test('untrusted-writers - a trust check from before a top weight grant is run again', async function (t) {
  const admin = await create(t)
  const top = await create(t, admin.key)

  let asked = 0
  let release = null

  // the first answer is from before the grant, and comes in after it
  const mirror = await create(t, admin.key, {
    isTrusted: (key) => {
      if (!b4a.equals(key, top.local.key)) return false
      if (asked++ > 0) return true
      return new Promise((resolve) => {
        release = () => resolve(false)
      })
    }
  })

  await admin.append(encode({ init: true }))
  await replicateAndSync(admin, mirror)

  mirror.writers.maxUntrustedWriters = 2
  mirror.writers.wakeup(top.local.key, 1)

  await t.execution(
    waitFor(() => release !== null),
    'the check is running'
  )

  await admin.append(encode({ addWriter: top.local.id, weight: admin.bootstrapWeight }))
  await replicateAndSync(admin, mirror)

  release()

  await t.execution(
    waitFor(() => {
      const w = mirror.writers.get(top.local.key)
      return w !== null && w.core !== null
    }),
    'the grant got its own check'
  )
})
