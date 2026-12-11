const test = require('brittle')
const crypto = require('hypercore-crypto')
const ID = require('hypercore-id-encoding')
const b4a = require('b4a')
const encoding = require('../lib/encoding.js')
const {
  create,
  replicate,
  replicateAndSync,
  sync,
  same,
  encode,
  waitFor,
  moveTo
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

test('untrusted-writers - clear discards trust answers from the old view', async function (t) {
  const TrustedPeers = require('../lib/trusted.js')
  const key = crypto.keyPair().publicKey
  const reference = { length: 1 }
  const answers = []
  const heads = []

  const trusted = new TrustedPeers(
    {
      key: crypto.keyPair().publicKey,
      system: { isGenesis: () => false, indexers: null }
    },
    {
      isTrusted: () => new Promise((resolve) => answers.push(resolve)),
      mostRecentTrusted: () => new Promise((resolve) => heads.push(resolve))
    }
  )

  // two callers join the first lookup, then the view they were read against goes
  const first = trusted.isTrusted(key, reference)
  await waitFor(() => answers.length === 1)
  const joined = trusted.isTrusted(key, reference)
  t.is(answers.length, 1, 'the second caller joined the pending lookup')

  trusted.clear()

  // a concurrent caller must start its own lookup, not join the stale one
  const second = trusted.isTrusted(key, reference)
  await waitFor(() => answers.length === 2)

  answers[0](true)
  t.is(await first, false, 'the old-view answer is not trusted')
  t.is(await joined, false, 'the caller that joined the old lookup is not trusted')
  t.absent(trusted.trusted.get(b4a.toHex(key)), 'it did not repopulate the cache')

  answers[1](false)
  t.is(await second, false, 'the new lookup decides independently')
  t.absent(trusted.trusted.get(b4a.toHex(key)), 'the stale lookup left no cached trust')

  // a signed head read before the view changed is obsolete too
  const signed = trusted.mostRecentTrusted(null, reference)
  await waitFor(() => heads.length === 1)
  trusted.clear()
  heads[0]({ key, length: 3 })
  t.is(await signed, null, 'the obsolete signed head is dropped')

  // while undo restores the view, no decision is admitted at all
  trusted.pause()
  trusted.hooks.isTrusted = () => Promise.resolve(true)
  t.is(await trusted.isTrusted(key, reference), false, 'the pre-restore interval admits nothing')
  t.is(await trusted.mostRecentTrusted(null, reference), null, 'and reports no trusted head')
  t.absent(trusted.trusted.get(b4a.toHex(key)), 'nothing is cached before the view is restored')

  // a pinned key is not a view decision and survives the invalidation
  trusted.pin(key)
  t.is(await trusted.isTrusted(key, reference), true, 'pinned trust is preserved')

  trusted.resume()
  trusted.hooks.isTrusted = () => Promise.resolve(true)
  const restoredKey = crypto.keyPair().publicKey
  t.is(await trusted.isTrusted(restoredKey, reference), true, 'the restored view decides again')

  // genesis and indexer trust are decisions about the old view too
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

test('untrusted-writers - a lookup belongs to the epoch that registered it', async function (t) {
  const TrustedPeers = require('../lib/trusted.js')
  const key = crypto.keyPair().publicKey
  const reference = { length: 1 }
  const hex = b4a.toHex(key)

  const auto = {
    key: crypto.keyPair().publicKey,
    system: { isGenesis: () => false, indexers: null }
  }

  // a hook that clears synchronously cannot register its lookup in the new epoch
  let release = null
  let calls = 0
  const sync = new TrustedPeers(auto, {
    isTrusted() {
      calls++
      if (calls === 1) {
        sync.clear()
        return new Promise((resolve) => (release = resolve))
      }
      return true
    }
  })

  const first = sync.isTrusted(key, reference)
  await waitFor(() => release !== null)

  const second = sync.isTrusted(key, reference)
  t.is(calls, 2, 'the invalidated lookup was not registered in the new epoch')

  release(true)
  t.is(await first, false, 'the pre-clear lookup is not trusted')
  t.is(await second, true, 'the new lookup decides independently')

  // the same promise reused by a later epoch is owned by the newer lookup
  let sharedRelease = null
  const shared = new Promise((resolve) => (sharedRelease = resolve))
  const reused = new TrustedPeers(auto, { isTrusted: () => shared })

  const sharedFirst = reused.isTrusted(key, reference)
  await waitFor(() => reused.pending.get(hex) === shared)

  const oldMap = reused.pending
  let oldDeletes = 0
  oldMap.delete = (k) => {
    oldDeletes++
    return Map.prototype.delete.call(oldMap, k)
  }

  reused.clear()

  const newMap = reused.pending
  let newDeletes = 0
  newMap.delete = (k) => {
    newDeletes++
    return Map.prototype.delete.call(newMap, k)
  }

  const sharedSecond = reused.isTrusted(key, reference)
  t.is(reused.pending.get(hex), shared, 'the new epoch registered the same promise')

  sharedRelease(true)
  t.is(await sharedFirst, false, 'the old promise answers the old epoch with false')
  t.is(await sharedSecond, true, 'the new epoch gets its answer')
  t.is(oldDeletes, 1, 'the old lookup cleaned up only its own map')
  t.is(newDeletes, 1, 'the new lookup cleaned up its own map')
})

test('untrusted-writers - a fresh author trust answer survives the head lookup undo', async function (t) {
  const TrustedPeers = require('../lib/trusted.js')
  const { Writer } = require('../lib/writers.js')
  const headKey = crypto.keyPair().publicKey
  const authorKey = crypto.keyPair().publicKey
  const oldView = { name: 'old' }
  const newView = { name: 'new' }
  const seen = []
  let release = null

  const auto = {
    key: crypto.keyPair().publicKey,
    system: { isGenesis: () => false, indexers: null },
    _workingView: { view: oldView }
  }

  auto.trusted = new TrustedPeers(auto, {
    isTrusted(key, reference) {
      if (b4a.equals(key, headKey)) return new Promise((resolve) => (release = resolve))
      seen.push(reference)
      return true
    }
  })

  const hinted = []
  const writers = {
    auto,
    refFastForward(key) {
      const ff = {
        key,
        length: 0,
        hint(length) {
          this.length = length
        }
      }
      hinted.push(ff)
      return ff
    },
    unrefFastForward() {}
  }

  const writer = new Writer(writers, authorKey, b4a.toHex(authorKey))
  writer.latest = { views: { flushes: 1 }, trusted: [{ key: headKey, length: 2 }] }
  writer.latestLength = 2

  const update = writer._updateFastForward()
  await waitFor(() => release !== null)

  // the undo restores a view that trusts the author, not the stamped head
  auto._workingView.view = newView
  auto.trusted.clear()
  release(false)
  await update

  t.alike(seen, [newView], 'the author lookup started against the restored view')
  t.is(hinted.length, 1, 'the fresh author answer authorized the head')
  if (hinted.length === 1) {
    t.is(hinted[0].key, headKey, 'the candidate follows the stamped head')
    t.is(hinted[0].length, 2, 'at its stamped length')
  }
})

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

  const writer = new Writer({ auto }, key, b4a.toHex(key))

  writer.latest = { views: { flushes: 1 }, trusted: null }
  writer.latestLength = 2

  await writer._updateFastForward()

  t.alike(seen, [newView], 'the retry read the restored view')
})

test('untrusted-writers - a cached local answer from before the restore is discarded', async function (t) {
  const Autobee = require('../index.js')
  const TrustedPeers = require('../lib/trusted.js')
  const key = crypto.keyPair().publicKey
  const oldView = { name: 'old' }
  const restoredView = { name: 'restored' }

  const trusted = new TrustedPeers(
    {
      key: crypto.keyPair().publicKey,
      system: { isGenesis: () => false, indexers: null }
    },
    {}
  )

  const ctx = {
    trusted,
    local: { key },
    _workingView: { view: oldView }
  }

  // warm the positive answer against the view the consumer is about to leave
  t.is(await trusted.isTrusted(key, oldView), true, 'the old view trusts the local writer')

  const local = Autobee.prototype.isLocalTrusted.call(ctx)

  // a completed restore: the working view swaps and trust resumes before the answer lands
  trusted.pause()
  t.absent(trusted.trusted.get(b4a.toString(key, 'hex')), 'the undo dropped the cached positive')
  ctx._workingView.view = restoredView
  trusted.resume()

  t.is(ctx._workingView.view, restoredView, 'the working view was swapped')
  t.not(ctx._workingView.view, oldView, 'the old view is gone')
  t.is(trusted.paused, false, 'trust resumed on the restored view')
  t.is(await local, false, 'a cached pre-swap answer does not decide')

  // an explicit pin is not a view decision
  trusted.pin(key)
  t.is(
    await Autobee.prototype.isLocalTrusted.call(ctx),
    true,
    'a pinned local writer stays trusted'
  )
})

test('untrusted-writers - an undo restores the view before trust resumes', async function (t) {
  const topo = require('../lib/topo.js')
  const auto = await create(t)

  await auto.append(encode({ message: 'undo me' }))

  let atResume = null
  if (auto.trusted.resume) {
    const resume = auto.trusted.resume.bind(auto.trusted)
    auto.trusted.resume = () => {
      atResume = auto._workingBee.head().length
      resume()
    }
  }

  let updates = 0
  const onupdate = () => updates++
  auto._workingBee.on('update', onupdate)
  t.teardown(() => auto._workingBee.off('update', onupdate))

  const sort = topo.sort
  topo.sort = () => ({ undo: { length: 0, key: null }, view: null, tip: [] })
  t.teardown(() => {
    topo.sort = sort
  })

  try {
    await auto._processBatch([
      { key: auto.local.key, length: auto.local.length, hash: null, links: [] }
    ])
  } finally {
    topo.sort = sort
  }

  t.is(auto._workingBee.head().length, 0, 'the working view is restored')
  t.is(atResume, 0, 'trust resumed only after the working view moved')
  t.is(auto.trusted.paused, false, 'trust resumed after the move')
  t.is(updates, 1, 'the empty root moved once')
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

test('untrusted-writers - an invalidated answer asks the restored view again', async function (t) {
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

    // the restored view gives a definite answer instead of hanging a second call
    return false
  }

  auto.writers.wakeup(candidate, 3)
  await candidateCheck

  // what a landing does to the view: the epoch moves before the answer lands
  auto.trusted.pause({ keepCached: true })
  auto.trusted.resume()

  resolveCandidate(true)

  await t.execution(
    waitFor(() => calls === 2),
    'the restored view decided again'
  )
  await t.execution(
    waitFor(() => auto.writers.exemptions.size === 0),
    'the record settled'
  )

  t.absent(auto.writers.get(candidate), 'the pre-landing answer did not admit')
  t.absent(
    auto.writers.fastForwards.get(b4a.toHex(candidate)),
    'and no fast-forward candidate was made'
  )
})

test('untrusted-writers - an answer during a restore is kept for the restored view', async function (t) {
  const candidate = crypto.keyPair().publicKey
  const late = crypto.keyPair().publicKey

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0

  let calls = 0
  let release = null
  let started = null
  const lookupStarted = new Promise((resolve) => (started = resolve))

  auto.trusted.hooks.isTrusted = (key) => {
    if (!b4a.equals(key, candidate) && !b4a.equals(key, late)) return false

    calls++

    if (calls === 1) {
      started()
      return new Promise((resolve) => (release = resolve))
    }

    return true
  }

  const exemptions = trackExemptions(auto.writers)

  auto.writers.wakeup(candidate, 3)
  await lookupStarted

  auto.trusted.pause()
  release(true)

  // the paused answer settles without asking anything further
  await Promise.all(exemptions.get(b4a.toHex(candidate)))

  t.is(calls, 1, 'the paused interval asked nothing')
  t.is(auto.writers.exemptions.size, 1, 'the hint is kept')
  t.absent(auto.writers.get(candidate), 'the paused positive did not admit')

  auto.trusted.resume()
  await auto.writers.moved()

  await t.execution(
    waitFor(() => auto.writers.get(candidate) !== null),
    'the restored view admitted'
  )

  t.is(calls, 2, 'the restored view decided again')
  t.is(auto.writers.get(candidate).announcedLength, 3, 'the kept hint kept its length')
  t.is(auto.writers.exemptions.size, 0, 'the record settled')

  // a hint that only ever sees the pause is not asked at all, so a resume
  // before the move cannot mistake the paused denial for a stable one
  auto.trusted.pause()
  auto.writers.wakeup(late, 4)

  t.is(calls, 2, 'no lookup started while paused')
  t.is(auto.writers.exemptions.size, 1, 'the paused hint waits')

  auto.trusted.resume()
  await auto.writers.moved()

  await t.execution(
    waitFor(() => auto.writers.get(late) !== null),
    'the move asked the restored view'
  )

  const settled = auto.writers.get(late)
  t.is(calls, 3, 'the restored view decided')
  t.is(settled && settled.announcedLength, 4, 'at its length')
  t.is(auto.writers.exemptions.size, 0, 'the paused record settled')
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

test('untrusted-writers - a full budget evicts the least recently hinted idle exemption', async function (t) {
  const [stalled, renewed, idle, fresh] = randomWriters(4)
  const hex = b4a.toHex

  const auto = await create(t, { isTrusted: () => false })
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.writers.maxUntrustedWriters = 0
  auto.writers.maxExemptions = 3

  let release = null
  let started = null
  const lookupStarted = new Promise((resolve) => (started = resolve))

  auto.trusted.hooks.isTrusted = (key) => {
    if (!b4a.equals(key, stalled)) return false
    started()
    return new Promise((resolve) => (release = resolve))
  }

  // the oldest record is an outstanding lookup, so it is not idle
  auto.writers.wakeup(stalled, 1)
  await lookupStarted

  // a paused view leaves its hints idle instead of asking
  auto.trusted.pause()
  auto.writers.wakeup(renewed, 5)
  auto.writers.wakeup(idle, 2)

  t.is(auto.writers.exemptions.size, 3, 'the budget is full')

  // a repeat at a smaller length keeps the record and its greatest length,
  // but makes it the most recently hinted one
  auto.writers.wakeup(renewed, 1)
  auto.writers.wakeup(fresh, 4)

  const exemptions = auto.writers.exemptions
  const renewedRecord = exemptions.get(hex(renewed))
  const freshRecord = exemptions.get(hex(fresh))

  t.ok(exemptions.has(hex(stalled)), 'the outstanding lookup kept its slot')
  t.ok(exemptions.has(hex(renewed)), 'the repeated hint kept its slot')
  t.absent(exemptions.has(hex(idle)), 'the least recently hinted idle record was evicted')
  t.ok(exemptions.has(hex(fresh)), 'the new hint took the freed slot')
  t.is(exemptions.size, 3, 'the budget still bounds the held hints')
  t.is(renewedRecord && renewedRecord.length, 5, 'the repeated hint kept the greatest length')
  t.is(freshRecord && freshRecord.length, 4, 'the new hint kept its length')

  // the stalled answer lands on the view its record was asked against before
  release(false)
  await t.execution(
    waitFor(() => exemptions.get(hex(stalled)).inflight === false),
    'the stalled lookup settled'
  )
})

test('untrusted-writers - a pinned hint is not stranded behind stalled exemptions', async function (t) {
  const [blocked, alsoBlocked, pinned, idle] = randomWriters(4)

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

  const writer = auto.writers.get(pinned)
  t.ok(writer, 'the pinned hint was admitted')
  t.is(writer.announcedLength, 2, 'at its hinted length')
  t.is(calls, 2, 'and needed no view lookup')
  t.is(auto.writers.exemptions.size, 2, 'nor an exemption slot')

  // a pin that lands while its own hint waits decides that record too
  auto.trusted.pin(alsoBlocked)
  auto.writers.wakeup(alsoBlocked, 3)

  const kept = auto.writers.get(alsoBlocked)
  t.ok(kept, 'the kept hint was admitted once its author was pinned')
  t.is(kept.announcedLength, 3, 'with the greatest length')
  t.is(calls, 2, 'still without a further lookup')
  t.is(auto.writers.exemptions.size, 1, 'the pinned record released its slot')
  t.is(auto.writers._lookups, 2, 'its outstanding lookup still counts')

  // its old answer releases the call without deciding the pinned key again
  lookups.get(b4a.toHex(alsoBlocked))(false)
  await t.execution(
    waitFor(() => auto.writers._lookups === 1),
    'the settled lookup released its call'
  )

  t.is(calls, 2, 'and was not asked again')
  t.is(auto.writers.get(alsoBlocked), kept, 'the admitted writer stays')
  t.is(kept.announcedLength, 3, 'at the greatest length')

  // an idle record (a hint that only ever saw the pause) must not become a
  // handed-off slot with no work left when the host pins its key
  auto.trusted.pause()
  auto.writers.wakeup(idle, 1)

  t.is(auto.writers.exemptions.size, 2, 'the paused hint holds a slot')

  auto.trusted.resume()
  auto.trusted.pin(idle)
  auto.writers.wakeup(idle, 4)

  const promoted = auto.writers.get(idle)
  t.ok(promoted, 'the pinned idle record was admitted')
  t.is(promoted && promoted.announcedLength, 4, 'at the greatest length')
  t.is(auto.writers.exemptions.size, 1, 'and its idle slot was dropped')
  t.is(calls, 2, 'without a view lookup')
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

test('untrusted-writers - the boot cursor waits for an admitted writer to open', async function (t) {
  const key = crypto.keyPair().publicKey

  const auto = await create(t)
  await auto.append(encode({ init: true }))
  await auto.update()

  auto.previousDrain = 3000
  await auto._storeBoot()
  t.is(await storedDrain(auto), 3000, 'a settled cursor persists')

  // a hint admitted to a Writer whose core is not open yet: the handoff is not done
  const writer = auto.writers.add(key)
  t.is(writer.core, null, 'the writer is tracked before it opens')

  auto.previousDrain = 4000
  await auto._storeBoot()
  t.is(await storedDrain(auto), 3000, 'an unopened admitted writer holds the cursor')

  await writer.close()

  await auto._storeBoot()
  t.is(await storedDrain(auto), 4000, 'the closed writer lets the cursor advance')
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

test('untrusted-writers - a landing replaces the view for unresolved answers', async function (t) {
  const admin = await create(t)
  await admin.append(encode({ value: 'landing' }))

  const candidate = crypto.keyPair().publicKey
  const settled = crypto.keyPair().publicKey
  const pinned = crypto.keyPair().publicKey

  let release = null
  let started = null
  const lookupStarted = new Promise((resolve) => (started = resolve))

  const mirror = await create(t, admin.key, {
    isTrusted(key) {
      if (b4a.equals(key, settled)) return true
      if (b4a.equals(key, candidate)) {
        started()
        return new Promise((resolve) => (release = resolve))
      }
      return false
    }
  })

  t.teardown(replicate(admin, mirror))

  // a positive settled before the landing keeps the README cache contract
  const oldView = mirror._workingView.view
  t.is(
    await mirror.trusted.isTrusted(settled, oldView),
    true,
    'the old view trusts the settled key'
  )
  mirror.trusted.pin(pinned)

  const epoch = mirror.trusted.epoch
  const pending = mirror.trusted.isTrusted(candidate, oldView)
  await lookupStarted

  // the actual landing replaces the working view
  await moveTo(mirror, { key: admin.local.key, length: admin.local.length })

  t.is(mirror.trusted.paused, false, 'trust resumed after the landing')
  t.is(mirror.trusted.epoch, epoch + 1, 'the landing advanced the epoch')

  release(true)
  t.is(await pending, false, 'the old-view answer cannot authorize')
  t.absent(mirror.trusted.trusted.get(b4a.toHex(candidate)), 'and does not repopulate the cache')

  mirror.trusted.hooks.isTrusted = (key) => b4a.equals(key, candidate)
  t.is(
    await mirror.trusted.isTrusted(candidate, mirror._workingView.view),
    true,
    'a fresh answer decides on the replaced view'
  )
  t.is(
    await mirror.trusted.isTrusted(settled, mirror._workingView.view),
    true,
    'the settled positive survives the ordinary landing'
  )
  t.is(
    await mirror.trusted.isTrusted(pinned, mirror._workingView.view),
    true,
    'pinned trust survives the landing'
  )
})

test('untrusted-writers - a deferred tip decides again after a restore', async function (t) {
  const TrustedPeers = require('../lib/trusted.js')
  const encoding = require('../lib/encoding.js')
  const { ActiveWriters, Writer } = require('../lib/writers.js')

  const headKey = crypto.keyPair().publicKey
  const deniedHead = crypto.keyPair().publicKey
  const lateHead = crypto.keyPair().publicKey
  const oldView = { name: 'old' }
  const restoredView = { name: 'restored' }
  const lateView = { name: 'late' }
  const lookups = []
  let trustedHead = null
  let blockedHead = null
  let releaseLookup = null

  const auto = {
    key: crypto.keyPair().publicKey,
    system: { isGenesis: () => false, indexers: null, flushes: 0 },
    _workingView: { view: oldView },
    bumpSoon() {},
    openViewAt: () => ({ view: { name: 'opened' }, close: () => Promise.resolve() })
  }

  auto.trusted = new TrustedPeers(auto, {
    isTrusted(key, reference) {
      lookups.push(reference)

      if (blockedHead !== null && b4a.equals(key, blockedHead)) {
        blockedHead = null
        return new Promise((resolve) => (releaseLookup = resolve))
      }

      return trustedHead !== null && b4a.equals(key, trustedHead)
    }
  })

  const writers = Object.create(ActiveWriters.prototype)
  const hints = []
  writers.auto = auto
  writers.active = new Map()
  writers.exemptions = new Map()
  writers.pending = []
  writers.fastForwards = new Map()
  writers.moving = null
  writers.updateLocalState = () => Promise.resolve()
  writers.refFastForward = (key) => {
    const ff = {
      key,
      length: 0,
      hint(length) {
        this.length = length
      }
    }
    hints.push(ff)
    return ff
  }
  writers.unrefFastForward = () => {}

  let fetches = 0

  function addWriter(authorKey, stampedKey, decode = false) {
    const block = encoding.encodeOplog({
      version: 4,
      timestamp: 1,
      links: [],
      batch: null,
      views: { flushes: 1, system: { key: authorKey, start: 0, length: 2 }, view: null },
      trusted: [{ key: stampedKey, length: 2 }],
      witness: null,
      approvals: null,
      optimistic: false,
      value: null,
      hash: null,
      weightHint: 0,
      drift: 0
    })

    const w = new Writer(writers, authorKey, b4a.toHex(authorKey))
    w.latestRequested = 2
    w.core = {
      key: authorKey,
      length: 2,
      setActive() {},
      get: () => {
        fetches++
        return Promise.resolve(block)
      }
    }

    if (decode) {
      w.latest = encoding.decodeOplog(block)
      w.latestLength = 2
    }

    writers.active.set(w.id, w)
    return w
  }

  const granted = addWriter(crypto.keyPair().publicKey, headKey)
  const denied = addWriter(crypto.keyPair().publicKey, deniedHead)

  // the view is being restored: no trust decision may advance a writer yet
  auto.trusted.pause()
  await Promise.all([granted._fetchLatestBackground(2), denied._fetchLatestBackground(2)])

  t.is(hints.length, 0, 'nothing advances while the view is restored')
  t.is(granted.latestLength, 2, 'the granted tip is already decoded')
  t.is(denied.latestLength, 2, 'the denied tip is already decoded')

  // the restored view trusts only one of the stamped heads
  auto._workingView.view = restoredView
  trustedHead = headKey
  auto.trusted.resume()

  writers.onTrustResumed()

  await waitFor(() => hints.length === 1)
  await waitFor(() => lookups.length === 3)

  t.alike(lookups, [restoredView, restoredView, restoredView], 'only the affected tips retried')
  t.ok(b4a.equals(hints[0].key, headKey), 'the granted writer follows its stamped head')
  t.is(hints[0].length, 2, 'at its stamped length')
  t.is(granted.fastForward, hints[0], 'the granted writer owns the candidate')
  t.is(denied.fastForward, null, 'a restored view that still denies grants nothing')
  t.is(fetches, 2, 'the retry reused both decoded tips, no refetch or append')
  t.is(denied.deferred, false, 'a stable denial is cleared')

  // a resumed retry can itself be invalidated by a later restore that finishes
  // after that resume walked the writers: it must decide again from the decoded
  // tip instead of waiting for a tick that may never come
  const late = addWriter(crypto.keyPair().publicKey, lateHead, true)
  blockedHead = lateHead
  late.deferred = true

  writers.onTrustResumed()

  t.is(lookups.length, 4, 'the marked tip was retried by the resume')
  t.ok(releaseLookup !== null, 'its lookup is in flight')

  // the restore completes and its move walks the writers while the retry is out
  auto.trusted.pause()
  auto._workingView.view = lateView
  trustedHead = lateHead
  auto.trusted.resume()
  writers.onTrustResumed()

  t.is(lookups.length, 4, 'the resume has nothing to retry behind the in-flight lookup')

  // the stale answer lands after that move: it cannot decide, and retries now
  releaseLookup(true)

  await waitFor(() => hints.length === 2)

  t.alike(lookups.slice(3), [restoredView, lateView, lateView], 'the stale answer retried')
  t.ok(b4a.equals(hints[1].key, lateHead), 'the late writer follows its stamped head')
  t.is(late.fastForward, hints[1], 'from the tip already decoded')
  t.is(fetches, 2, 'no refetch for the late retry')

  // settled results are final: a resume has nothing left to retry
  writers.onTrustResumed()

  t.is(granted.deferred, false, 'a granted tip is settled')
  t.is(denied.deferred, false, 'a stable denial is settled')
  t.is(late.deferred, false, 'an invalidated retry settles on the restored view')
  t.is(lookups.length, 6, 'settled tips are not retried')
  t.is(hints.length, 2, 'and cannot grant later')
})
