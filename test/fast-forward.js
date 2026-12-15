const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const Autobee = require('../')

const encoding = require('../lib/encoding.js')

const {
  create,
  replicate,
  replicateAndSync,
  same,
  sync,
  encode,
  decode,
  dump,
  moveTo,
  apply,
  waitFor,
  within,
  encryptionKey
} = require('./helpers')

// predates the moveTo removal
test.skip('fast-forward - simple', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  for (let i = 0; i < 1000; i++) {
    await auto1.append(encode({ value: 'a' + i }))
  }

  const to = auto1.system.bee.head()

  const ff = moveTo(auto2, to)

  t.teardown(replicate(auto1, auto2))

  await t.execution(ff)

  t.alike((await ff).to, to)
  t.alike(auto1.view.head(), auto2.view.head())
  t.ok(await same(auto1, auto2))

  const node = await auto2.view.get(b4a.from('latest'))

  t.alike(node.value, encode({ value: 'a999' }))
})

test('conservative ff skips a view nobody holds whole', async function (t) {
  const auto1 = await create(t)

  for (let i = 0; i < 100; i++) {
    await auto1.append(encode({ value: 'a' + i }))
  }

  const auto2 = await create(t, auto1.key, {
    isTrusted: () => true,
    fastForward: { conservative: true }
  })

  // the only peer serves the oplog and system whole, but a view with a hole
  t.teardown(await sparseViewMirror(t, auto1, auto2))

  const head = { key: auto1.local.key, length: auto1.local.length }

  t.absent(await inflate(auto2, head), 'the fast-forward was skipped at the final check')
  t.is(auto2.stats.fastForwards, 0, 'and nothing landed')
})

test('conservative: false lands on the sparse view', async function (t) {
  const auto1 = await create(t)

  for (let i = 0; i < 100; i++) {
    await auto1.append(encode({ value: 'a' + i }))
  }

  const auto2 = await create(t, auto1.key, {
    isTrusted: () => true,
    fastForward: { conservative: false }
  })

  t.teardown(await sparseViewMirror(t, auto1, auto2))

  const head = { key: auto1.local.key, length: auto1.local.length }

  const result = await inflate(auto2, head, { force: true })
  t.ok(result, 'the ff landed despite the hole in the view')
  t.alike(result.head, auto1.system.bee.head())
})

test('conservative ff proceeds once a connected peer advertises the head whole', async function (t) {
  const auto1 = await create(t, {
    mostRecentTrusted: () => ({ key: auto1.local.key, length: auto1.local.length })
  })

  for (let i = 0; i < 1000; i++) {
    await auto1.append(encode({ value: 'a' + i }))
  }

  const auto2 = await create(t, auto1.key, {
    isTrusted: () => true,
    fastForward: { conservative: true }
  })
  t.teardown(replicate(auto1, auto2))

  await new Promise((resolve) => auto2.once('move-to', resolve))
  t.pass('the conservative fast-forward went through')

  // move-to fires before the tip is reapplied, so let the catch-up settle
  await sync(auto1, auto2)
})

test('ff onto a trusted head keeps the untrusted tip pending', async function (t) {
  let trusted = null
  let trustedCalls = 0

  const advertise = () => {
    trustedCalls++
    return trusted
  }

  const auto1 = await create(t, { mostRecentTrusted: advertise })
  const auto2 = await create(t, auto1.key, { mostRecentTrusted: advertise })

  // auto3 only ever accepts a head belonging to auto1
  const auto3 = await create(t, auto1.key, {
    isTrusted: (key) => b4a.equals(key, auto1.local.key)
  })

  await auto1.append(encode({ hello: 'world' }))
  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))

  await replicateAndSync(auto1, auto2, auto3)

  for (let i = 0; i < 100; i++) {
    await auto1.append(encode({ hello: 'world' + i }))
  }

  await replicateAndSync(auto1, auto2)

  // the only head auto3 trusts, captured before auto2 writes the tip
  trusted = { key: auto1.local.key, length: auto1.local.length }

  const TIP = 5
  for (let i = 0; i < TIP; i++) {
    await auto2.append(encode({ hello: 'tip' + i }))
  }

  const id = b4a.toString(auto2.local.key, 'hex')

  let flushesAtMove = -1
  let writerWasOpenAtMove = false
  let writerWasPendingAtMove = false

  const moved = new Promise((resolve, reject) => {
    const timer = setTimeout(reject, 10_000)
    auto3.once('move-to', () => {
      clearTimeout(timer)
      flushesAtMove = auto3.system.flushes
      // snapshot booleans here - the writer is only guaranteed to still be
      // pending at this exact instant, since the drain reapplies the tip
      // (and may gc the now-caught-up writer) as soon as this listener returns
      const writerAtMove = auto3.writers.active.get(id) || null
      writerWasOpenAtMove = !!writerAtMove
      writerWasPendingAtMove = !!writerAtMove && writerAtMove.isPending
      resolve()
    })
  })

  // wake auto3 on the tip ourselves: the ff has to find the writer already
  // there, and auto2's own announce can land after the ff has applied - the
  // idle writer was gc'd, so a late announce shows up as a closed writer
  await auto3.wakeup({ key: auto2.local.key, length: auto2.local.length })

  await replicateAndSync(auto1, auto2, auto3)

  try {
    await moved
    t.pass('auto3 fast-forwarded')
  } catch {
    t.fail('auto3 did not fast-forward')
    return
  }

  t.ok(trustedCalls > 0, 'the writers advertised a trusted head')

  t.ok(writerWasOpenAtMove, 'the woken writer was not closed by the fast-forward')
  t.ok(writerWasPendingAtMove, 'it still has the tip pending')

  // auto3 is sparse after the ff
  t.teardown(replicate(auto1, auto2, auto3))
  t.ok(await same(auto2, auto3), 'auto3 converged on the tip')

  t.ok(auto3.system.flushes > flushesAtMove, 'auto3 applied past the head it moved to')

  const info = await auto3.system.get(auto2.local.key)
  t.is(info.length, auto2.local.length, 'the woken writer was applied in full')

  const entry = await auto3.view.get(b4a.from('latest'))
  t.alike(decode(entry.value), { hello: 'tip' + (TIP - 1) }, 'the tip landed after the ff')
})

test('boot from a head ignores trust', async function (t) {
  const auto1 = await create(t)

  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'a' + i }))

  const auto2 = await create(t, auto1.key, {
    isTrusted: () => false,
    fastForward: {
      boot: { head: { key: auto1.local.key, length: auto1.local.length } }
    }
  })

  t.teardown(replicate(auto1, auto2))

  await new Promise((resolve) => auto2.once('move-to', resolve))
  t.pass('booted onto the head we were handed')

  await replicateAndSync(auto1, auto2)
  t.ok(await same(auto1, auto2), 'converged')
})

test('boot from a stale head searches for the latest', async function (t) {
  const auto1 = await create(t)

  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'a' + i }))

  const stale = { key: auto1.local.key, length: 4 }

  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'b' + i }))

  const block = await auto1.local.get(auto1.local.length - 1)
  const { views } = encoding.decodeOplog(block)
  const latest = { key: views.system.key, length: views.system.start + views.system.length }

  const auto2 = await create(t, auto1.key, {
    isTrusted: () => false,
    fastForward: { boot: { head: stale } }
  })

  t.teardown(replicate(auto1, auto2))

  const to = await new Promise((resolve) => auto2.once('move-to', resolve))
  t.alike(to, latest, 'booted onto the latest oplog head, not the length we were handed')

  await replicateAndSync(auto1, auto2)
  t.ok(await same(auto1, auto2), 'converged')
})

test('boot from a head behind the local system never moves backwards', async function (t) {
  const auto1 = await create(t)
  const early = await create(t, auto1.key)

  t.teardown(replicate(auto1, early))

  await auto1.append(encode({ addWriter: early.local.id }))
  await sync(auto1, early)

  // a writer that stops early: its latest oplog head records an old system
  for (let i = 0; i < 20; i++) await early.append(encode({ value: 'e' + i }))
  await sync(auto1, early)

  const behind = { key: early.local.key, length: early.local.length }

  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'a' + i }))

  const storage = await t.tmp()
  const auto2 = await create(t, auto1.key, { storage })

  await replicateAndSync(auto1, auto2)

  const flushes = auto2.system.flushes
  const head = auto2.system.bee.head()
  t.ok(flushes > 100, 'synced to the tip')
  await auto2.close()

  const auto3 = await create(t, auto1.key, { storage, fastForward: { boot: { head: behind } } })

  auto3.on('move-to', () => t.fail('booted backwards onto the old head'))

  await auto3.update()

  t.is(auto3.system.flushes, flushes, 'flushes did not go down')
  t.alike(auto3.system.bee.head(), head, 'still on the system head we had')
  t.is(auto3.stats.fastForwards, 0, 'no fast-forward happened')

  auto3.removeAllListeners('move-to')
  t.teardown(replicate(early, auto3))

  // an explicit move is the caller's call, it may go backwards
  t.ok(await moveTo(auto3, behind), 'an explicit move behind us still lands')
  t.ok(auto3.system.flushes < flushes, 'moveTo went backwards on purpose')
})

test('boot from a head above the last flush', async function (t) {
  const auto1 = await create(t)
  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'a' + i }))

  // a batch: only its last node carries views, so mid-batch is not a flush head
  await auto1.append([encode({ value: 'x' }), encode({ value: 'y' }), encode({ value: 'z' })])

  const mid = { key: auto1.local.key, length: auto1.local.length - 1 }

  const block = await auto1.local.get(mid.length - 1)
  const op = encoding.decodeOplog(block)
  t.absent(op.views, 'the head we boot from is not a flush head')

  const auto2 = await create(t, auto1.key, { fastForward: { boot: { head: mid } } })
  t.teardown(replicate(auto1, auto2))

  const moved = await Promise.race([
    new Promise((resolve) => auto2.once('move-to', () => resolve(true))),
    new Promise((resolve) => setTimeout(() => resolve(false), 3000))
  ])

  t.ok(moved, 'resolved the nearest flush head and booted')

  await sync(auto1, auto2)
  t.ok(await same(auto1, auto2), 'converged on the full tip')
})

test('a fast-forward asks peers to re-announce', async function (t) {
  const auto1 = await create(t, {
    mostRecentTrusted: () => ({ key: auto1.local.key, length: auto1.local.length })
  })

  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'a' + i }))

  const auto2 = await create(t, auto1.key, { isTrusted: () => true })

  let requests = 0
  const session = auto2._wakeup._session
  const broadcastLookup = session.broadcastLookup.bind(session)
  session.broadcastLookup = (req) => {
    requests++
    return broadcastLookup(req)
  }

  let requestsAtMove = -1
  auto2.once('move-to', () => {
    requestsAtMove = requests
  })

  t.teardown(replicate(auto1, auto2))

  await new Promise((resolve) => auto2.once('move-to', resolve))

  t.is(requestsAtMove, 1, 'the fast-forward requested a wakeup')

  await sync(auto1, auto2)
})

test('candidate views are opened and closed through the handlers', async function (t) {
  // the genesis writer is trusted on boot regardless of the hook, so the head
  // we want auto2 to treat as an untrusted candidate has to come from a
  // second writer. only the heads it signals as trusted are ever opened, so
  // it signals itself
  const auto1 = await create(t)
  const writer = await create(t, auto1.key, {
    mostRecentTrusted: () => ({ key: writer.local.key, length: writer.local.length })
  })

  await auto1.append(encode({ addWriter: writer.local.id, weight: 1 }))
  await replicateAndSync(auto1, writer)

  for (let i = 0; i < 200; i++) await writer.append(encode({ value: 'a' + i }))
  await replicateAndSync(auto1, writer)

  let opens = 0
  let closes = 0
  const seen = []
  let working = null
  let reopened = false

  const auto2 = await create(t, auto1.key, {
    open(bee, auto) {
      opens++
      if (bee === auto._workingBee) {
        if (working === bee) reopened = true
        working = bee
      }
      return {
        bee,
        wrapped: true,
        get: (k) => bee.get(k),
        write: (opts) => bee.write(opts)
      }
    },
    close(view) {
      closes++
      if (view && view.wrapped) seen.push('wrapped')
      if (view && view.bee === working) working = null
    },
    isTrusted: () => false,
    mostRecentTrusted: (target, reference) => {
      if (reference !== null) {
        seen.push(target && target.wrapped ? 'candidate-wrapped' : 'candidate-raw')
      }
      return { key: writer.local.key, length: writer.local.length }
    }
  })

  // the writer has to be around to serve its head
  t.teardown(replicate(auto1, writer, auto2))

  await new Promise((resolve) => auto2.once('move-to', resolve))
  await sync(auto1, writer, auto2)

  t.ok(seen.includes('candidate-wrapped'), 'mostRecentTrusted got the opened view')
  t.ok(seen.includes('wrapped'), 'close() got the opened view')

  // only the main and working views stay open, every candidate view we opened
  // along the way has to have been closed again
  t.comment('after ff: opens=' + opens + ' closes=' + closes)
  t.ok(opens > 2, 'candidate views were opened as well as the main and working views')
  t.is(opens - closes, 2, 'no candidate view was left open')
  t.absent(reopened, 'the working view was closed before reopening')
})

test('boot from an unservable head gives up after the timeout', async function (t) {
  t.timeout(60000)

  const auto1 = await create(t)
  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'a' + i }))

  const head = { key: auto1.local.key, length: auto1.local.length }

  const errors = []
  let moved = false

  const auto2 = await create(t, auto1.key, { fastForward: { boot: { head } } })
  auto2.on('error', (err) => errors.push(err))
  auto2.once('move-to', () => {
    moved = true
  })

  // no peers: the boot read times out (5s) and must not take the instance down
  await new Promise((resolve) => setTimeout(resolve, 6000))

  t.is(errors.length, 0, 'the timeout did not surface as an error')
  t.absent(auto2.closing, 'the instance is still alive')
  t.absent(moved, 'nothing was booted')

  // boot is one shot, so a peer showing up later syncs the ordinary way
  t.teardown(replicate(auto1, auto2))
  await sync(auto1, auto2)

  t.ok(await same(auto1, auto2), 'converged once a peer showed up')
})

test('close settles while a boot attempt is in flight', async function (t) {
  t.timeout(60000)

  const auto1 = await create(t)
  for (let i = 0; i < 40; i++) await auto1.append(encode({ value: 'a' + i }))

  const store = await t.tmp()
  const auto2 = await create(t, auto1.key, {
    storage: store,
    fastForward: { boot: { head: { key: auto1.local.key, length: auto1.local.length } } }
  })

  await new Promise((resolve) => setTimeout(resolve, 200))

  const started = Date.now()
  await auto2.close()
  const elapsed = Date.now() - started

  t.comment('close took ' + elapsed + 'ms')
  t.ok(elapsed < 5000, 'close did not wait out the boot timeout')
})

// after a fast-forward the system bee points into the writer's system core, and
// the local replica's announced length keeps advancing past the blocks that
// were actually fetched - a restart with no peers must still boot fully from
// storage (the reads are pinned by the persisted checkpoint, never the tip)
test('boots offline after a fast-forward', async function (t) {
  t.timeout(60000)

  const auto1 = await create(t)
  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'a' + i }))

  const storage = await t.tmp()
  const auto2 = await create(t, auto1.key, {
    storage,
    fastForward: { boot: { head: { key: auto1.local.key, length: auto1.local.length } } }
  })

  const unreplicate = replicate(auto1, auto2)

  await new Promise((resolve) => auto2.once('move-to', resolve))
  await sync(auto1, auto2)

  // advance the writer's system core: the joiner replays these through the
  // oplog, so it only ever learns the new system length, not the blocks
  const sys = auto1.system.bee.context.local
  for (let i = 0; i < 20; i++) await auto1.append(encode({ value: 'b' + i }))
  await sync(auto1, auto2)

  const remote = auto2.store.get({ key: sys.key })
  await remote.ready()
  while (remote.length < sys.length) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  t.absent(await remote.has(remote.length - 1), 'system core tip was announced but not fetched')
  await remote.close()

  // the ff left the joiner's bees referencing the writer's cores - all mode
  // must surface them so a mirror pins the full dependency set
  const pinned = await auto2.cores({ all: true })
  const hexes = pinned.views.map((k) => b4a.toString(k, 'hex'))
  t.ok(hexes.includes(b4a.toString(sys.key, 'hex')), 'all mode pins the referenced system core')
  t.ok(
    hexes.includes(b4a.toString(auto1._workingBee.context.local.key, 'hex')),
    'all mode pins the referenced view core'
  )

  const expected = await dump(auto2)

  await unreplicate()
  await auto2.close()

  // reopen with no peers attached: the boot must complete from storage alone
  const auto3 = await create(t, auto1.key, { storage })

  t.ok(auto3._bootGuard.opened, 'state boot completed offline')

  await auto3.update()
  t.is(await dump(auto3), expected, 'view intact after the offline boot')
})

test('warmup runs against the candidate view during fast-forward', async function (t) {
  const auto1 = await create(t, {
    mostRecentTrusted: () => ({ key: auto1.local.key, length: auto1.local.length })
  })

  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'a' + i }))

  const seen = []

  const auto2 = await create(t, auto1.key, {
    isTrusted: () => true,
    async warmup(view) {
      const clock = await view.get(b4a.from('clock'))
      seen.push({
        clock: clock === null ? -1 : Number(b4a.toString(clock.value)),
        fastForwards: auto2.stats.fastForwards
      })
    }
  })

  t.teardown(replicate(auto1, auto2))

  await new Promise((resolve) => auto2.once('move-to', resolve))
  await sync(auto1, auto2)

  t.ok(seen.length > 0, 'warmup ran')
  t.ok(seen[0].clock > 0, 'warmup read the candidate view, not the local one')
  t.is(seen[0].fastForwards, 0, 'warmup ran before the fast-forward was applied')
  t.is(auto2.stats.fastForwards, 1, 'the fast-forward landed')
})

test('a failing warmup rejects the fast-forward candidate', async function (t) {
  const auto1 = await create(t, {
    mostRecentTrusted: () => ({ key: auto1.local.key, length: auto1.local.length })
  })

  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'a' + i }))

  let attempts = 0
  let moved = false

  const auto2 = await create(t, auto1.key, {
    isTrusted: () => true,
    async warmup(view) {
      attempts++
      await view.get(b4a.from('clock'))
      throw new Error('warmup failed')
    }
  })

  auto2.on('move-to', () => {
    moved = true
  })

  t.teardown(replicate(auto1, auto2))

  await sync(auto1, auto2)

  t.ok(attempts > 0, 'warmup was attempted')
  t.absent(moved, 'the fast-forward candidate was rejected')
  t.is(auto2.stats.fastForwards, 0, 'no fast-forward landed')
  t.ok(await same(auto1, auto2), 'the view caught up by applying instead')
})

test('the warmup view is opened and closed through the handlers', async function (t) {
  const auto1 = await create(t, {
    mostRecentTrusted: () => ({ key: auto1.local.key, length: auto1.local.length })
  })

  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'a' + i }))

  let opens = 0
  let closes = 0
  let wrapped = false

  const auto2 = await create(t, auto1.key, {
    open(bee) {
      opens++
      return {
        bee,
        wrapped: true,
        get: (k) => bee.get(k),
        write: (opts) => bee.write(opts)
      }
    },
    close() {
      closes++
    },
    isTrusted: () => true,
    async warmup(view) {
      wrapped = !!(view && view.wrapped)
      await view.get(b4a.from('clock'))
    }
  })

  t.teardown(replicate(auto1, auto2))

  await new Promise((resolve) => auto2.once('move-to', resolve))
  await sync(auto1, auto2)

  t.ok(wrapped, 'warmup got the opened view')
  t.ok(opens > 2, 'a warmup view was opened as well as the main and working views')
  t.is(opens - closes, 2, 'the warmup view was closed again')
})

test('cancelling a fast-forward cancels the warmup reads', async function (t) {
  t.timeout(60000)

  const auto1 = await create(t)
  for (let i = 0; i < 100; i++) await auto1.append(encode({ value: 'a' + i }))

  let onStarted = null
  const started = new Promise((resolve) => {
    onStarted = resolve
  })

  let state = 'pending'
  let unreplicate = null

  const auto2 = await create(t, auto1.key, {
    fastForward: false,
    isTrusted: () => true,
    async warmup(view) {
      // cut the transport first, so the read below can never be served
      await unreplicate()
      onStarted()

      try {
        await view.get(b4a.from('clock'))
        state = 'resolved'
      } catch (err) {
        state = 'rejected:' + err.code
        throw err
      }
    }
  })

  unreplicate = replicate(auto1, auto2)

  const oplog = auto2.openCore(auto1.local.key)
  await oplog.get(auto1.local.length - 1)
  await oplog.close()

  const head = { key: auto1.local.key, length: auto1.local.length }
  const ff = auto2.writers.refFastForward(head.key)
  t.teardown(() => auto2.writers.unrefFastForward(ff))

  ff.hint(head.length)
  await ff.wait(head.length)

  const running = ff.inflate({ force: true })

  await started
  await new Promise((resolve) => setTimeout(resolve, 500))
  t.is(state, 'pending', 'the warmup read is in flight and cannot be served')

  const started_at = Date.now()
  ff.cancel()
  const result = await running

  // the run does not wait for the hook, give its rejected read a tick to land
  await new Promise((resolve) => setImmediate(resolve))
  const elapsed = Date.now() - started_at

  t.comment('cancel took ' + elapsed + 'ms')
  t.ok(elapsed < 3000, 'cancel did not wait out the blocked warmup')
  t.is(state, 'rejected:REQUEST_CANCELLED', 'closing the view cancelled the warmup read')

  t.absent(result, 'the cancelled fast-forward produced no result')
})

// a corestore that holds the oplog and system whole, and the view minus its
// first block, connected to auto2 - so nobody advertises the view contiguous
async function sparseViewMirror(t, auto1, auto2) {
  const dir = await t.tmp()
  const mirror = new Corestore(dir + '/mirror', { manifestVersion: 2 })
  t.teardown(() => mirror.close())

  const system = auto1.system.bee.head()
  const view = auto1.system.view

  const oplogCopy = mirror.get({ key: auto1.local.key })
  const systemCopy = mirror.get({ key: system.key })
  const viewCopy = mirror.get({ key: view.key })
  await Promise.all([oplogCopy.ready(), systemCopy.ready(), viewCopy.ready()])

  const s1 = auto1.store.replicate(true)
  const s2 = mirror.replicate(false)
  s1.pipe(s2).pipe(s1)

  await oplogCopy.download({ start: 0, end: auto1.local.length }).done()
  await systemCopy.download({ start: 0, end: system.length }).done()
  await viewCopy.download({ start: 1, end: view.length }).done()

  t.ok(view.length > 1, 'the view has more than one block')
  t.is(viewCopy.contiguousLength, 0, 'the mirror has a hole at the start of the view')
  t.is(systemCopy.contiguousLength, system.length, 'the mirror holds the system whole')

  s1.destroy()
  s2.destroy()
  await Promise.all([oplogCopy.close(), systemCopy.close(), viewCopy.close()])

  const s3 = mirror.replicate(true)
  const s4 = auto2.store.replicate(false)
  s3.pipe(s4).pipe(s3)

  return () => {
    s3.destroy()
    s4.destroy()
  }
}

test('an explicit move lands past a fast-forward stuck in flight, and cancels it', async function (t) {
  const auto1 = await create(t)
  for (let i = 0; i < 40; i++) await auto1.append(encode({ value: 'a' + i }))

  const auto2 = await create(t, auto1.key)
  await auto2.ready()

  // a head whose system nobody serves: the run boots and waits forever
  const bogus = b4a.alloc(32, 1)
  const stuck = auto2.writers.refFastForward(bogus)
  stuck.head = {
    key: bogus,
    length: 10,
    op: {
      views: {
        flushes: 5,
        system: { key: bogus, start: 0, length: 10 },
        view: { key: bogus, start: 0, length: 10 }
      }
    }
  }
  const background = stuck.inflate({ force: true })
  t.ok(stuck.inflating !== null, 'a fast-forward is in flight')

  t.teardown(replicate(auto1, auto2))

  const moved = await moveTo(auto2, { key: auto1.local.key, length: auto1.local.length })
  t.ok(moved, 'the explicit move landed')
  t.alike(auto2.system.bee.head(), auto1.system.bee.head(), 'on the head it was pointed at')

  // the landing passed the stuck head, so the move cancelled its run
  t.is(await background, null, 'the one in flight was cancelled')
  t.is(stuck.inflating, null, 'nothing left in flight')

  auto2.writers.unrefFastForward(stuck)
})

test('a newer head does not mask an in-flight run the move caught up', async function (t) {
  const auto = await create(t, { isTrusted: () => true })
  const flushes = auto.system.flushes

  let caughtUpCancelled = false
  let aheadCancelled = false
  let unchangedRestarted = false

  // heads advertised past the move after the runs started: each run still
  // compares the flushes it snapshotted
  const older = { op: { views: { flushes } } }
  const newer = { op: { views: { flushes: flushes + 16 } } }

  auto.writers.fastForwards.set('caught-up', {
    head: newer,
    inflating: { head: older, flushes },
    inflated: null,
    cancel() {
      caughtUpCancelled = true
    },
    inflateBackground() {}
  })

  auto.writers.fastForwards.set('still-ahead', {
    head: newer,
    inflating: { head: newer, flushes: flushes + 1 },
    inflated: null,
    cancel() {
      aheadCancelled = true
    },
    inflateBackground() {}
  })

  // the same head the run already had, not a newer one
  auto.writers.fastForwards.set('unchanged', {
    head: older,
    inflating: { head: older, flushes },
    inflated: null,
    cancel() {},
    inflateBackground() {
      unchangedRestarted = true
    }
  })

  await auto.writers.moved()

  t.ok(caughtUpCancelled, 'the run the move caught up was cancelled')
  t.absent(aheadCancelled, 'the run still ahead was left alone')
  t.absent(unchangedRestarted, 'the head the move caught up unchanged is not started again')

  auto.writers.fastForwards.clear()
  auto.writers.fastForward = null
})

test('a queued move holds back the retry after a move caught a run up', async function (t) {
  const auto = await create(t, { isTrusted: () => true })
  const flushes = auto.system.flushes

  let restarted = false

  const older = { op: { views: { flushes } } }
  const newer = { op: { views: { flushes: flushes + 16 } } }

  auto.writers.fastForwards.set('caught-up', {
    head: newer,
    inflating: { head: older, flushes },
    inflated: null,
    cancel() {},
    inflateBackground() {
      restarted = true
    }
  })

  // moveTo() records the head for the drain, which has not run yet
  auto._moveTo = { key: b4a.alloc(32, 3), length: 1 }

  try {
    await auto.writers.moved()
  } finally {
    auto._moveTo = null
  }

  t.absent(restarted, 'the queued move is the only fast-forward that runs')

  auto.writers.fastForwards.clear()
  auto.writers.fastForward = null
})

test('a newer head that joined the run a move caught up gets its own attempt', async function (t) {
  const auto1 = await create(t)
  for (let i = 0; i < 4; i++) await auto1.append(encode({ value: 'a' + i }))

  // nobody is trusted, so no candidate is discovered on its own: only the heads
  // this test hands over ever run
  const auto2 = await create(t, auto1.key, { isTrusted: () => false })
  const done = replicate(auto1, auto2)
  await sync(auto1, auto2)

  // nobody serves these systems either, so every run here stays in flight
  const unserved = b4a.alloc(32, 1)
  const behind = b4a.alloc(32, 2)

  const base = auto2.system.flushes
  const runFlushes = base + 16
  const newerFlushes = runFlushes + 16

  const head = (key, flushes) => ({
    key,
    length: 10,
    op: {
      views: {
        flushes,
        system: { key, start: 0, length: 10 },
        view: { key, start: 0, length: 10 }
      }
    }
  })

  const ff = auto2.writers.refFastForward(unserved)
  ff.head = head(unserved, runFlushes)

  const run = ff.inflate()
  t.is(ff.inflating.flushes, runFlushes, 'the head a gap ahead is in flight')

  // the newer head is advertised while that run is already a gap ahead: it
  // joins it rather than starting its own
  ff.head = head(unserved, newerFlushes)
  const joined = ff.inflate()
  t.is(joined, run, 'the newer head joined the run in flight')

  // an old head is caught up by the same move
  const old = auto2.writers.refFastForward(behind)
  old.head = head(behind, 0)
  const stale = old.inflate({ force: true, rewind: true })
  t.is(old.inflating.flushes, 0, 'an old head is in flight as well')

  // the local apply moves past the run's head, the undo leaves it caught up
  while (auto2.system.flushes < runFlushes) {
    await auto1.append(encode({ value: 'b' + auto2.system.flushes }))
    await sync(auto1, auto2)
  }

  await auto2.writers.moved()

  t.absent(await run, 'the run the move caught up gives nothing')
  t.absent(await stale, 'nor does the old one')
  t.ok(ff.inflating !== null, 'the newer head got its own attempt')
  t.is(ff.inflating && ff.inflating.flushes, newerFlushes, 'at the newer head')
  t.is(old.inflating, null, 'the old head is not started again')

  auto2.writers.unrefFastForward(ff)
  auto2.writers.unrefFastForward(old)

  await done()
})

// the head in hand, then the dance onto it, the way a writer vouching for it would
async function inflate(auto, head, opts) {
  const ff = auto.writers.refFastForward(head.key)

  try {
    ff.hint(head.length)
    await ff.wait(head.length)
    return await ff.inflate(opts)
  } finally {
    auto.writers.unrefFastForward(ff)
  }
}

test('a move requested while a drain is running still lands', async function (t) {
  const admin = await create(t)
  for (let i = 0; i < 30; i++) await admin.append(encode({ value: 'old ' + i }))

  let armed = false

  const mirror = await create(t, admin.key, {
    isTrusted: () => false,
    update() {
      if (!armed) return
      armed = false
      mirror.moveTo({ key: admin.local.key, length: admin.local.length })
    }
  })

  const done = replicate(admin, mirror)
  await sync(admin, mirror)

  const moved = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the move stayed parked')), 5000)
    mirror.once('move-to', () => {
      clearTimeout(timer)
      resolve()
    })
  })

  // the update handler runs inside the drain that applies this
  armed = true
  await admin.append(encode({ value: 'last' }))

  await t.execution(moved, 'the move landed')

  await done()
})

test('a newer head closes the view the trusted head hook was reading', async function (t) {
  const admin = await create(t)
  const writer = await create(t, admin.key)

  await admin.append(encode({ addWriter: writer.local.id }))
  await replicateAndSync(admin, writer)

  await writer.append(encode({ value: 'first' }))
  await replicateAndSync(admin, writer)

  let reading = 0

  // the writer's views are only on the writer, which the mirror never meets
  const mirror = await create(t, admin.key, {
    isTrusted: () => false,
    async mostRecentTrusted(target, reference) {
      if (reference === null) return null

      reading++

      try {
        await target.get(b4a.from('anything'))
      } finally {
        reading--
      }

      return null
    }
  })

  const done = replicate(admin, mirror)
  await sync(admin, mirror)
  await eventually(() => reading === 1)

  t.is(reading, 1, 'the hook waits on the view nobody serves')

  await writer.append(encode({ value: 'second' }))
  await replicateAndSync(admin, writer)
  await sync(admin, mirror)
  await eventually(() => false, 500)

  t.is(reading, 1, 'the read on the replaced head was let go')

  await done()
})

async function eventually(fn, ms = 2000) {
  const end = Date.now() + ms

  while (!fn() && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('a second move for the same key replaces the first, it does not land on it', async function (t) {
  const admin = await create(t)
  for (let i = 0; i < 40; i++) await admin.append(encode({ value: 'old ' + i }))

  // holds the first run in flight
  let release = null
  let warmups = 0

  const mirror = await create(t, admin.key, {
    isTrusted: () => false,
    fastForward: false,
    warmup() {
      if (warmups++ > 0) return
      return new Promise((resolve) => {
        release = resolve
      })
    }
  })

  const landings = []
  mirror.on('move-to', () => landings.push(mirror.system.flushes))

  const done = replicate(admin, mirror)

  mirror.moveTo({ key: admin.local.key, length: admin.local.length })
  await eventually(() => release !== null)
  t.ok(release !== null, 'the first move is in flight')

  for (let i = 0; i < 60; i++) await admin.append(encode({ value: 'new ' + i }))

  mirror.moveTo({ key: admin.local.key, length: admin.local.length })
  await eventually(() => mirror.writers.moving !== null && mirror.writers.moving.length === 100)

  release()
  await eventually(() => landings.length > 0)

  t.is(landings[0], admin.system.flushes, 'landed on the second head')

  await done()
})

test('own writes applied but not flushed when a fast-forward lands are reapplied', async function (t) {
  const storage = await t.tmp()

  let hold = null
  let onHold = null

  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key, {
    storage,
    async apply(nodes, view, host) {
      if (hold !== null && nodes.some((node) => decode(node.value).hold)) {
        onHold()
        await hold
      }
      await apply(nodes, view, host)
    }
  })

  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))
  await replicateAndSync(auto1, auto2)
  t.ok(auto2.writable, 'auto2 is a writer')

  for (let i = 0; i < 8; i++) await auto1.append(encode({ value: 'a' + i }))

  let release = null
  const held = new Promise((resolve) => (onHold = resolve))
  hold = new Promise((resolve) => (release = resolve))

  const writes = [
    auto2.append(encode({ value: 'b0' })),
    auto2.append(encode({ value: 'b1', hold: true }))
  ]
  await held
  writes.push(auto2.append(encode({ value: 'b2' })), auto2.append(encode({ value: 'b3' })))

  t.teardown(replicate(auto1, auto2))
  // requested while apply is held, the drain picks it up with writes still unflushed
  const moved = moveTo(auto2, { key: auto1.local.key, length: auto1.local.length })
  hold = null
  release()

  t.ok(await moved, 'auto2 fast-forwarded')
  await Promise.all(writes)
  await sync(auto1, auto2)

  t.alike([...(await appliedFrom(auto1, auto2))].sort(), [1, 2, 3, 4], 'auto1 applied all of auto2')
  t.alike(
    [...(await appliedFrom(auto2, auto2))].sort(),
    [1, 2, 3, 4],
    'auto2 applied all of its own writes'
  )
  t.ok(await same(auto1, auto2), 'same view')

  await auto2.close()
  const reopened = await create(t, auto1.key, { storage })
  t.teardown(replicate(auto1, reopened))
  await reopened.append(encode({ value: 'b4' }))
  await sync(auto1, reopened)

  t.alike(
    [...(await appliedFrom(reopened, reopened))].sort(),
    [1, 2, 3, 4, 5],
    'reopened, still has all its own writes'
  )
  t.ok(await same(auto1, reopened), 'same view after reopen')
})

test('fast-forward - a head that does not decode closes its candidate', async function (t) {
  const auto = await create(t)
  await auto.append(encode({ hello: 'world' }))

  const store = new Corestore(await t.tmp(), { manifestVersion: 2 })
  t.teardown(() => store.close())

  const bogus = store.get({ name: 'bogus-writer' })
  await bogus.ready()
  await bogus.append(b4a.from('not a valid oplog entry'))

  const s1 = auto.replicate(false)
  const s2 = store.replicate(true)

  s1.pipe(s2).pipe(s1)
  t.teardown(() => {
    s1.destroy()
    s2.destroy()
  })

  auto.moveTo({ key: bogus.key, length: 1 })

  await waitFor(() => auto.writers.moving !== null && auto.writers.moving.isClosed)

  t.ok(auto.writers.moving.isClosed, 'the candidate is closed')
  t.is(auto.writers.moving.head, null, 'and has no head')

  await auto.append(encode({ hello: 'again' }))
  t.absent(auto.closing, 'the db goes on')
})

test('a move lands on the head it names, not the newest of that writer', async function (t) {
  const auto1 = await create(t)

  for (let i = 0; i < 50; i++) await auto1.append(encode({ value: 'a' + i }))

  const head = { key: auto1.local.key, length: auto1.local.length }
  const flushes = auto1.system.flushes

  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'b' + i }))

  const auto2 = await create(t, auto1.key, { fastForward: false })
  t.teardown(replicate(auto1, auto2))

  let landed = -1
  auto2.once('move-to', () => {
    landed = auto2.system.flushes
  })

  await moveTo(auto2, head)

  t.ok(landed > 0 && landed <= flushes, 'landed on the older head')

  await sync(auto1, auto2)
  t.ok(await same(auto1, auto2), 'and applies on from there')
})

test('a queued move is the only fast-forward that runs', async function (t) {
  const auto1 = await create(t)

  for (let i = 0; i < 200; i++) await auto1.append(encode({ value: 'a' + i }))

  const store = new Corestore(await t.tmp(), { manifestVersion: 2 })
  t.teardown(() => store.close())

  // a head nobody serves, the move onto it never lands
  const unserved = store.get({ name: 'unserved' })
  await unserved.ready()

  const auto2 = await create(t, auto1.key, { isTrusted: () => true })

  auto2.moveTo({ key: unserved.key, length: 1 })
  t.teardown(replicate(auto1, auto2))

  await sync(auto1, auto2)

  t.is(auto2.stats.fastForwards, 0, 'nothing landed while the move is queued')
  t.ok(auto2.writers.moving !== null, 'the move is still queued')
  t.ok(await same(auto1, auto2), 'the db caught up by applying')
})

test('a cancelled run is not joined, the head gets a new one', async function (t) {
  const auto1 = await create(t)

  for (let i = 0; i < 100; i++) await auto1.append(encode({ value: 'a' + i }))

  const auto2 = await create(t, auto1.key, { isTrusted: () => true, fastForward: false })
  t.teardown(replicate(auto1, auto2))

  const head = { key: auto1.local.key, length: auto1.local.length }
  const ff = auto2.writers.refFastForward(head.key)
  t.teardown(() => auto2.writers.unrefFastForward(ff))

  ff.hint(head.length)
  await ff.wait(head.length)

  const cancelled = ff.inflate({ force: true })
  ff.cancel()

  const again = ff.inflate({ force: true })

  t.absent(await cancelled, 'the cancelled run gives nothing')
  t.ok(await again, 'the next request ran on its own')
})

test('a run queued behind a cancelled one never reads once the candidate closes', async function (t) {
  const auto1 = await create(t)

  for (let i = 0; i < 100; i++) await auto1.append(encode({ value: 'a' + i }))

  const auto2 = await create(t, auto1.key, { isTrusted: () => true, fastForward: false })
  const unreplicate = replicate(auto1, auto2)

  const head = { key: auto1.local.key, length: auto1.local.length }
  const ff = auto2.writers.refFastForward(head.key)

  ff.hint(head.length)
  await ff.wait(head.length)

  // the head is in hand, nobody serves the system it names
  await unreplicate()

  const first = ff.inflate({ force: true })
  ff.cancel()

  const queued = ff.inflate({ force: true })
  t.not(queued, first, 'the cancelled run is not joined')

  const closing = ff.close()
  const closed = await Promise.race([
    closing.then(() => true),
    new Promise((resolve) => setTimeout(resolve, 2000, false))
  ])

  t.ok(closed, 'the close is not held up by reads nobody serves')
  t.absent(await first, 'the cancelled run gives nothing')
  t.absent(await queued, 'nor does the one behind it')
  t.is(ff.inflating, null, 'nothing left in flight')

  auto2.writers.unrefFastForward(ff)
})

test('every candidate runs, the best two hanging do not hold a third up', async function (t) {
  const auto = await create(t, { isTrusted: () => true })

  const asked = []

  for (const flushes of [300, 200, 100]) {
    auto.writers.fastForwards.set('fake-' + flushes, {
      head: { op: { views: { flushes } } },
      inflating: null,
      inflated: null,
      cancel() {},
      close() {},
      inflateBackground() {
        asked.push(flushes)
      }
    })
  }

  auto.writers.rankFastForwards()

  t.alike(asked, [300, 200, 100], 'all three were started')
  t.is(auto.writers.fastForward.head.op.views.flushes, 300, 'the best one is still the best')

  auto.writers.fastForwards.clear()
  auto.writers.fastForward = null
})

async function appliedFrom(auto, writer) {
  const prefix = b4a.toString(writer.local.key, 'hex') + '.'
  const lengths = new Set()
  for await (const { key, value } of auto.view.createReadStream()) {
    const oplog = b4a.toString(value)
    if (b4a.toString(key).startsWith('#') && oplog.startsWith(prefix)) {
      lengths.add(Number(oplog.slice(prefix.length)))
    }
  }
  return lengths
}

test('a ready fast-forward retires a stalled apply', (t) => stalledApply(t, false))
test('a stalled apply recovers after a superseding move', (t) => stalledApply(t, true))
test('a read stream destroyed by a retiring apply does not close the db', (t) =>
  stalledApply(t, false, true))

async function stalledApply(t, superseded, stream = false) {
  const applyNodes = async (nodes, view, host) => {
    if (!nodes.some((n) => decode(n.value).stale)) await apply(nodes, view, host)
  }
  const source = await create(t, {
    mostRecentTrusted: () => ({ key: source.local.key, length: source.local.length }),
    apply: applyNodes
  })
  const unserved = source.store.get({ name: 'unserved' })
  await unserved.ready()
  const stalled = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let closeCount = 0
  let stalledView = null
  let stalledHost = null
  let published = null
  let landing = null
  let cancelled = null
  let streamed = null
  let streamRead = null
  let stalledStream = null
  let applyError = null
  const failed = Promise.withResolvers()
  const mirror = await create(t, source.key, {
    isTrusted: () => true,
    close(view) {
      if (view !== stalledView || closeCount++) return
      closed.resolve()
      if (superseded) mirror.moveTo({ key: unserved.key, length: 1 })
      if (stream) stalledStream.destroy()
      return Promise.all([view.close(), mirror.updated()])
    },
    update(view, changes) {
      const change = changes.get('view')
      if (!change.incremental) landing = change
    },
    async apply(nodes, view, host) {
      if (stalledHost === null && nodes.some((n) => decode(n.value).stale)) {
        stalledView = view
        stalledHost = host
        published = view.head()
        const w = view.write()
        w.tryPut(b4a.from('partial'), b4a.from('discard me'))
        await w.flush()

        if (stream) {
          stalledStream = view.createReadStream({ highWaterMark: 0 })
          const it = stalledStream[Symbol.asyncIterator]()
          const rsClosed = new Promise((resolve) => stalledStream.once('close', resolve))
          streamed = await it.next()
          stalled.resolve()
          await closed.promise
          await rsClosed
          try {
            await it.next()
            streamRead = 'resolved'
          } catch (err) {
            streamRead = err.code
            throw err
          }
          return
        }

        const pending = view.context.local.get(view.context.local.length, {
          wait: true,
          activeRequests: view.config.activeRequests,
          onwait: () => stalled.resolve()
        })
        try {
          await within(pending, 15000)
        } catch (err) {
          cancelled = err.code
          if (superseded) throw new Error('the retired apply failed')
          throw err
        }
        throw new Error('the pending apply read resolved')
      }
      await applyNodes(nodes, view, host)
    }
  })
  t.teardown(replicate(source, mirror))
  mirror.on('error', (err) => {
    applyError = err
    failed.resolve(err)
  })
  const moved = new Promise((resolve) => mirror.once('move-to', resolve))
  await source.append(encode({ init: true }))
  await sync(source, mirror)
  await source.append(encode({ addWriter: mirror.local.id, weight: 1 }))
  await sync(source, mirror)
  await source.append(encode({ stale: true }))
  await within(stalled.promise, 15000)
  // empty nodes raise the fast-forward gap without writing to the view
  for (let i = 0; i < 40 && !closeCount; i++) await source.append(b4a.alloc(0))
  await within(closed.promise, 15000)
  if (!superseded) {
    if (stream) {
      await within(Promise.race([moved, failed.promise.then((err) => Promise.reject(err))]), 15000)
    } else {
      await within(moved, 15000)
    }
  }
  await within(mirror.updated(), 15000)
  t.absent(applyError, 'a retired apply error was ignored')
  if (applyError) return
  if (!superseded) {
    t.ok(landing, 'the landing reported a view change')
    t.alike(landing.from, published, 'from is the previously published head')
    t.alike(landing.to, mirror.view.head(), 'to is the landed head')
    const opened = mirror.openView(landing.from)
    t.absent(await opened.view.get(b4a.from('partial')), 'from cannot read the partial write')
    await opened.close()
  }
  await mirror.append(b4a.alloc(0))
  const op = await mirror.writers.localWriter.getLatest()
  const advertised = op.views && mirror.openViewAt({ op })
  t.ok(advertised, 'the local no-op was flushed with a view range')
  if (advertised) {
    t.absent(await advertised.view.get(b4a.from('partial')), 'the advertised view is clean')
    const latest = await advertised.view.get(b4a.from('latest'))
    t.alike(latest && latest.value, encode({ addWriter: mirror.local.id, weight: 1 }))
    await advertised.close()
  }
  await source.append(encode({ fresh: true }))
  await within(sync(source, mirror), 15000)
  t.is(closeCount, 1, 'the stalled view was closed once')
  if (stream) {
    t.ok(streamed && !streamed.done, 'the stream yielded an entry before retirement')
    t.is(streamRead, 'STREAM_DESTROYED', 'the retired read stream was destroyed')
    t.absent(mirror.getLastError(), 'no error was recorded')
  } else {
    t.is(cancelled, 'REQUEST_CANCELLED', 'the pending apply read was cancelled')
  }
  t.not(mirror._applyState.view, stalledView, 'the replacement state opened a fresh view')
  t.ok(mirror._applyState.host !== stalledHost, 'later writes used a fresh host')
  t.absent(await mirror.view.get(b4a.from('partial')), 'the partial write was discarded')
  t.absent(mirror.closed, 'the db stayed open')
  t.is(mirror.stats.fastForwards, superseded ? 0 : 1, 'fast-forwards landed as expected')
  if (superseded) t.ok(mirror.writers.moving !== null, 'the queued move is still pending')
  t.ok(await same(source, mirror), 'peers converged')
  t.is([...mirror._applyCloses].length, 0, 'settled apply closes were released')
}

test('a retired local-only pass defers its prefix flush', async function (t) {
  const source = await create(t)
  let armed = false
  let stage = 0
  const closed = Promise.withResolvers()
  const appended = []
  const auto = await create(t, source.key, {
    ackThreshold: 1,
    mostRecentTrusted: () => ({ key: auto.local.key, length: auto.local.length }),
    isTrusted: () => {
      if (!armed) return true
      armed = false
      auto.append(encode({ prefix: true })).catch(() => {})
      return false
    },
    close() {
      closed.resolve()
      return closed.promise
    },
    async apply(nodes, view, host) {
      if (stage === 0 && nodes.some((n) => decode(n.value).prefix)) {
        stage = 1
        auto.append(encode({ stall: true })).catch(() => {})
      } else if (stage === 1 && nodes.some((n) => decode(n.value).stall)) {
        stage = 2
        for (let i = 0; i < 40; i++) await source.append(b4a.alloc(0))
        await within(closed.promise, 15000)
        return
      }
      await apply(nodes, view, host)
    }
  })
  auto.on('appended', (nodes) => appended.push(...nodes))
  t.teardown(replicate(source, auto))
  await source.append(encode({ init: true }))
  await within(sync(source, auto), 15000)
  await source.append(encode({ addWriter: auto.local.id, weight: 1 }))
  await within(sync(source, auto), 15000)
  auto.trusted.clear()
  armed = true
  await source.append(b4a.alloc(0))
  await within(sync(source, auto), 15000)
  await within(auto.updated(), 15000)
  const stamped = appended.filter((n) => n.views)
  t.ok(stamped.length > 0, 'the local nodes were flushed')
  for (const n of stamped) t.ok(n.trusted && n.trusted.length, 'no flush lost its trust stamp')
  t.is(auto.local.length, 2, 'the prefix and stalled nodes landed')
  t.ok(await same(source, auto), 'peers converged')
})

test('an explicit apply interrupt still emits the interrupt event', async function (t) {
  const auto = await create(t, null, {
    apply(nodes, view, host) {
      auto._closeApplyState()
      host.interrupt('waiting')
    }
  })
  const interrupted = new Promise((resolve) => auto.once('interrupt', resolve))
  auto.append(encode({ value: 'x' })).catch(() => {})
  t.is(await within(interrupted, 10000), 'waiting', 'the interrupt reason was emitted')
  t.absent(auto.closed, 'the db stayed open')
})

test('an idle move keeps the backing store open with identity view hooks', async function (t) {
  const auto = await create(t, {
    open: (bee) => bee,
    close: (view) => view.close()
  })
  const errors = []
  auto.on('error', (err) => errors.push(err))

  await auto.append(encode({ value: 'before' }))
  await within(auto.updated(), 15000)

  await moveTo(auto, { key: auto.local.key, length: auto.local.length })

  await auto.append(encode({ value: 'after' }))
  await within(auto.updated(), 15000)
  const node = await auto.view.get(b4a.from('latest'))

  t.is(errors.length, 0, 'the idle move did not error')
  t.absent(auto.getLastError(), 'no error was recorded')
  t.absent(auto.closed, 'the db stayed open')
  t.alike(node && node.value, encode({ value: 'after' }), 'the view is readable after the move')
})

test('an idle move leaves a borrowed working bee stream readable', async function (t) {
  let borrowed = null
  let pending = null
  let readOutcome = null
  const auto = await create(t, {
    open(bee) {
      if (bee.writable && borrowed === null) borrowed = bee
      return bee
    },
    close(view) {
      if (view === borrowed) return pending
    }
  })

  await auto.append(encode({ value: 'a' }))
  await within(auto.updated(), 15000)

  const stream = borrowed.createReadStream({ highWaterMark: 0 })
  const it = stream[Symbol.asyncIterator]()
  t.teardown(() => borrowed.close(), { order: -1, force: true })

  try {
    const first = await it.next()
    t.ok(first && !first.done, 'the borrowed stream yielded a record')

    const waiting = Promise.withResolvers()
    pending = borrowed.context.local.get(borrowed.context.local.length, {
      wait: true,
      activeRequests: borrowed.config.activeRequests,
      onwait: () => waiting.resolve()
    })
    pending.then(
      () => (readOutcome = 'resolved'),
      (err) => (readOutcome = 'rejected:' + err.code)
    )
    await within(waiting.promise, 15000)

    await within(moveTo(auto, { key: auto.local.key, length: auto.local.length }), 15000)

    t.is(readOutcome, null, 'the pending read was not cancelled by the move')

    const next = await within(it.next(), 15000)
    t.ok(next && !next.done, 'the borrowed stream stayed readable after the move')
  } finally {
    await it.return()
  }

  const closed = await within(
    auto.close().then(() => true),
    2000
  ).catch(() => false)
  t.ok(closed, 'close settled after cancelling the retired working bee read')
  if (!closed) return
  t.is(readOutcome, 'rejected:REQUEST_CANCELLED', 'the pending read was cancelled during shutdown')
})

test('close during boot does not start the working handler', async function (t) {
  const store = new Corestore(await t.tmp(), { manifestVersion: 2 })
  t.teardown(() => store.close())
  const waiting = Promise.withResolvers()
  let opened = 0
  const auto = new Autobee(store, null, {
    encrypted: !!encryptionKey,
    encryptionKey,
    bootstrapWeight: 3,
    wait: () => waiting.promise,
    open(bee) {
      if (bee.writable) opened++
      return bee
    }
  })

  const closing = auto.close()
  waiting.resolve()
  await within(closing, 15000)

  t.is(opened, 0, 'no working handler started during shutdown')
  t.ok(auto.closed, 'the db closed')
})

test('close cancels a pending update read before joining retired hooks', async function (t) {
  const big = b4a.alloc(256 * 1024, 1)
  const source = await create(t, {
    async apply(nodes, view, host) {
      await apply(nodes, view, host)
      if (nodes.some((n) => decode(n.value).big)) {
        const w = view.write()
        w.tryPut(b4a.from('big'), big)
        await w.flush()
      }
    }
  })
  await source.append(encode({ big: true }))
  for (let i = 0; i < 20; i++) await source.append(encode({ value: i }))

  let unreplicate = null
  let applyView = null
  let retired = false
  let readOutcome = 'not-started'
  const waiting = Promise.withResolvers()
  const mirror = await create(t, source.key, {
    isTrusted: () => true,
    fastForward: { conservative: false },
    apply(nodes, view, host) {
      applyView = view
      return apply(nodes, view, host)
    },
    close(view) {
      if (view === applyView && !retired) {
        retired = true
        return mirror.updated()
      }
    },
    async update(view, changes) {
      if (changes.get('view').incremental) return
      await unreplicate()
      view.core.onwait = () => waiting.resolve()
      readOutcome = 'pending'
      try {
        await view.get(b4a.from('big'))
        readOutcome = 'resolved'
      } catch (err) {
        readOutcome = 'rejected:' + err.code
        throw err
      }
    }
  })
  unreplicate = replicate(source, mirror)

  await within(waiting.promise, 15000)

  let closed = false
  const closing = mirror.close()
  const result = await within(
    closing.then(() => {
      closed = true
    }),
    2000
  ).catch(async (err) => {
    // cancel the read so a failed run cannot hold teardown up
    mirror.view.close().catch(() => {})
    await closing.catch(() => {})
    return err
  })

  t.absent(result instanceof Error, 'close did not wait on the pending update read')
  t.ok(closed, 'close settled without serving the missing block')
  t.is(readOutcome, 'rejected:REQUEST_CANCELLED', 'the pending update read was cancelled')
})

test('an apply error on the current state reaches error and closes the db', async function (t) {
  const sentinel = new Error('apply failed')
  let thrown = false
  const auto = await create(t, {
    apply(nodes, view, host) {
      if (!thrown) {
        thrown = true
        throw sentinel
      }
      return apply(nodes, view, host)
    }
  })
  const errors = []
  auto.on('error', (err) => errors.push(err))

  await auto.append(encode({ value: 'x' }))
  await within(auto.updated(), 15000)
  t.ok(auto.closing, 'the db started closing on the error')
  await within(auto.closing, 15000)

  t.is(errors.length, 1, 'the error event was emitted')
  t.is(errors[0], sentinel, 'with the application error')
  t.is(auto.getLastError(), sentinel, 'the last error was recorded')
  t.ok(auto.closed, 'the db closed')
})
