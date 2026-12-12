const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const uncaughts = require('uncaughts')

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
  waitFor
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

  const auto2 = await create(t, auto1.key, {
    open(bee, auto) {
      opens++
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

test('a deferred batch is covered by a fast-forward and never applied', async function (t) {
  t.timeout(60000)

  const applied = []
  const offers = []
  let armed = false

  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key, {
    onblock(roomKey, writerKey, firstSeq, count) {
      offers.push({ roomKey, writerKey, firstSeq, count })
      return !armed
    },
    apply(nodes, view, host) {
      for (const node of nodes) applied.push(b4a.toString(node.key, 'hex') + '.' + node.length)
      return apply(nodes, view, host)
    }
  })
  const auto3 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await auto1.append(encode({ addWriter: auto3.local.id }))
  await replicateAndSync(auto1, auto2, auto3)
  t.ok(auto2.writable && auto3.writable, 'both joiners are writers')

  offers.length = 0
  const before = await dump(auto2)
  const firstSeq = auto1.local.length
  const denied = new Set(
    [1, 2, 3].map((i) => b4a.toString(auto1.local.key, 'hex') + '.' + (firstSeq + i))
  )

  // auto3 applies the batch first, so its head covers it
  const done13 = replicate(auto1, auto3)

  const done12 = replicate(auto1, auto2)
  t.teardown(done12)

  armed = true
  await auto1.append([
    encode({ msg: 'deferred-1' }),
    encode({ msg: 'deferred-2' }),
    encode({ msg: 'deferred-3' })
  ])

  await waitFor(() => offers.length > 0).catch(() => {})
  t.ok(offers.length > 0, 'the batch was offered')
  if (offers.length === 0) return
  await auto2.updated()
  t.is(await dump(auto2), before, 'the batch is parked, not applied')
  t.is(offers.length, 1, 'the batch was offered once')

  await waitFor(async () => {
    const info = await auto3.system.get(auto1.local.key)
    return info !== null && info.length === auto1.local.length
  }).catch(() => {})
  const covered = await auto3.system.get(auto1.local.key)
  t.is(covered && covered.length, auto1.local.length, 'auto3 applied the deferred batch')
  await done13()

  // auto3 is now far enough ahead, a head we never tracked while parked
  for (let i = 0; i < 20; i++) await auto3.append(encode({ msg: 'ahead-' + i }))

  const landed = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 10_000)
    auto2.once('move-to', (to) => {
      clearTimeout(timer)
      resolve(to)
    })
  })

  const done23 = replicate(auto2, auto3)
  t.teardown(done23)
  await auto2.wakeup({ key: auto3.local.key, length: auto3.local.length })

  const block = await auto3.local.get(auto3.local.length - 1)
  const { views } = encoding.decodeOplog(block)

  const to = await landed
  t.ok(to, 'a normal fast-forward landed while the room was parked')
  t.ok(to && b4a.equals(to.key, views.system.key), 'it landed on the newly tracked head')
  t.absent(
    applied.find((ref) => denied.has(ref)),
    'apply never saw the covered batch during the landing'
  )

  // still parked: the landing must reconcile the writers it covered
  const writer = auto2.writers.get(auto1.local.key)
  const coveredBySystem = await auto2.system.get(auto1.local.key)
  await auto2.wakeup({ key: auto1.local.key, length: auto1.local.length })

  t.is(auto2._deferred, true, 'the reconciliation drain stayed parked')
  t.is(coveredBySystem.length, auto1.local.length, 'the landed system covered the batch')
  t.is(writer.length, coveredBySystem.length, 'the parked drain moved the writer cursor')
  t.absent(auto2._hasUnappliedWriters(), 'no covered writer looks unapplied after the landing')
  t.ok(writer.isClosed, 'the covered writer was retired while parked')

  armed = false
  const retryOffers = offers.length
  await auto2.update()

  t.absent(
    applied.find((ref) => denied.has(ref)),
    'the covered batch was not applied, even after an explicit retry'
  )
  t.is(
    offers.slice(retryOffers).filter((o) => b4a.equals(o.writerKey, auto1.local.key)).length,
    0,
    'the covered batch was not offered again'
  )

  // the landing left sparse views, keep a stream open while they read back
  const connected = replicate(auto1, auto2, auto3)
  t.teardown(connected)
  await sync(auto1, auto2, auto3)
  t.ok(await same(auto1, auto2, auto3), 'all peers converge')
})

for (const late of ['resolve', 'reject']) {
  test(`fast-forward - a held async onblock yields to a landing (${late})`, async function (t) {
    t.timeout(60000)

    const applied = []
    const offers = []
    let armed = false
    let release = null

    const auto1 = await create(t)
    const auto2 = await create(t, auto1.key, {
      onblock(roomKey, writerKey, firstSeq, count) {
        offers.push({ roomKey, writerKey, firstSeq, count })
        if (!armed || release !== null) return true
        return new Promise((resolve, reject) => {
          release = late === 'reject' ? () => reject(new Error('late rejection')) : resolve
        })
      },
      apply(nodes, view, host) {
        for (const node of nodes) applied.push(b4a.toString(node.key, 'hex') + '.' + node.length)
        return apply(nodes, view, host)
      }
    })

    await auto1.append(encode({ addWriter: auto2.local.id }))
    await replicateAndSync(auto1, auto2)
    t.ok(auto2.writable, 'auto2 is a writer')

    offers.length = 0
    const before = await dump(auto2)
    const firstSeq = auto1.local.length
    const covered = new Set(
      [1, 2, 3].map((i) => b4a.toString(auto1.local.key, 'hex') + '.' + (firstSeq + i))
    )

    const done12 = replicate(auto1, auto2)
    t.teardown(done12)

    const landed = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 10_000)
      auto2.once('move-to', (to) => {
        clearTimeout(timer)
        resolve(to)
      })
    })

    armed = true
    await auto1.append([
      encode({ msg: 'held-1' }),
      encode({ msg: 'held-2' }),
      encode({ msg: 'held-3' })
    ])

    await waitFor(() => release !== null)
    const settle = release

    t.absent(auto2.getLastError(), 'the pending result was awaited, not treated as an error')
    t.is(await dump(auto2), before, 'the held batch was not applied')
    t.is(auto2._deferred, false, 'a held offer is not a denial')

    // auto1 is already tracked: its newer head can inflate while the offer waits
    for (let i = 0; i < 20; i++) await auto1.append(encode({ msg: 'ahead-' + i }))

    const waking = auto2.wakeup({ key: auto1.local.key, length: auto1.local.length })

    const to = await landed
    t.ok(to, 'the fast-forward landed while the hook result was held')
    t.is(
      offers.filter((o) => o.firstSeq === firstSeq && o.count === 3).length,
      1,
      'the held batch was not offered again before the landing'
    )
    t.is(auto2._deferred, false, 'abandoning the offer did not park the room')
    t.absent(
      applied.find((ref) => covered.has(ref)),
      'apply never saw the covered batch'
    )

    const escapes = []
    const onEscape = (err) => escapes.push(err)
    uncaughts.on(onEscape)
    t.teardown(() => uncaughts.off(onEscape))

    settle(true)
    await waking
    await auto2.updated()
    await new Promise((resolve) => setTimeout(resolve, 200))

    t.is(escapes.length, 0, 'a late settlement did not escape as an unhandled rejection')
    t.absent(auto2.getLastError(), 'a late settlement did not take the error path')
  })
}

test('fast-forward - a move queued inside onblock abandons that offer', async function (t) {
  t.timeout(60000)

  const applied = []
  const offers = []
  let armed = false
  let release = null
  let auto2 = null

  const auto1 = await create(t)
  auto2 = await create(t, auto1.key, {
    onblock(roomKey, writerKey, firstSeq, count) {
      offers.push({ roomKey, writerKey, firstSeq, count })
      if (!armed || release !== null) return true

      auto2.moveTo({ key: auto1.local.key, length: auto1.local.length })

      return new Promise((resolve) => {
        release = resolve
      })
    },
    apply(nodes, view, host) {
      for (const node of nodes) applied.push(b4a.toString(node.key, 'hex') + '.' + node.length)
      return apply(nodes, view, host)
    }
  })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.ok(auto2.writable, 'auto2 is a writer')

  offers.length = 0
  const firstSeq = auto1.local.length
  const covered = new Set(
    [1, 2, 3].map((i) => b4a.toString(auto1.local.key, 'hex') + '.' + (firstSeq + i))
  )

  const done12 = replicate(auto1, auto2)
  t.teardown(done12)

  const landed = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 10_000)
    auto2.once('move-to', (to) => {
      clearTimeout(timer)
      resolve(to)
    })
  })

  armed = true
  await auto1.append([
    encode({ msg: 'held-1' }),
    encode({ msg: 'held-2' }),
    encode({ msg: 'held-3' })
  ])

  await waitFor(() => release !== null)
  const settle = release

  t.absent(auto2.getLastError(), 'the pending result was not treated as an error')
  t.is(auto2._deferred, false, 'a held offer is not a denial')

  const to = await landed
  t.ok(to, 'the queued move landed while the hook result was held')
  t.is(
    offers.filter((o) => o.firstSeq === firstSeq && o.count === 3).length,
    1,
    'the held batch was not offered again'
  )
  t.is(auto2._deferred, false, 'abandoning the offer did not park the room')
  t.absent(
    applied.find((ref) => covered.has(ref)),
    'apply never saw the moved-over batch'
  )

  settle(true)
  await auto2.updated()

  t.absent(auto2.getLastError(), 'the late grant did not take the error path')
})

test('fast-forward - an offer preempted by a move that closes for good is offered again', async function (t) {
  t.timeout(60000)

  const applied = []
  const offers = []
  const decisions = []
  let armed = false
  let moving = false

  // a head nobody serves: the move onto it stays live and never lands
  const store = new Corestore(await t.tmp(), { manifestVersion: 2 })
  t.teardown(() => store.close())

  const unserved = store.get({ name: 'unserved' })
  await unserved.ready()

  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key, {
    onblock(roomKey, writerKey, firstSeq, count) {
      offers.push({ roomKey, writerKey, firstSeq, count })
      if (!armed) return true

      // the move that takes the first offer over is queued from the hook
      if (!moving) {
        moving = true
        auto2.moveTo({ key: unserved.key, length: 1 })
      }

      return new Promise((resolve, reject) => decisions.push({ resolve, reject }))
    },
    apply(nodes, view, host) {
      for (const node of nodes) applied.push(b4a.toString(node.key, 'hex') + '.' + node.length)
      return apply(nodes, view, host)
    }
  })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.ok(auto2.writable, 'auto2 is a writer')

  const done12 = replicate(auto1, auto2)
  t.teardown(done12)

  offers.length = 0
  const firstSeq = auto1.local.length
  const hexRoot = b4a.toString(auto1.local.key, 'hex')
  const covered = [1, 2, 3].map((i) => hexRoot + '.' + (firstSeq + i))
  const offered = () => offers.filter((o) => o.firstSeq === firstSeq).length
  const appliedLength = async () => {
    const info = await auto2.system.get(auto1.local.key)
    return info === null ? 0 : info.length
  }

  armed = true
  await auto1.append([
    encode({ msg: 'offered-1' }),
    encode({ msg: 'offered-2' }),
    encode({ msg: 'offered-3' })
  ])

  await waitFor(() => auto2.writers._admissionHeld !== null)
  t.ok(
    b4a.equals(auto2.writers._admissionHeld.key, auto1.local.key),
    'the move holds the offer it preempted'
  )

  await auto2.updated()
  t.ok(auto2.writers.moving !== null, 'the move is the active candidate')

  // a replacement is queued, and the active move closes for good before the
  // drain installs it: the hold now belongs to the replacement
  const current = auto2.writers.moving
  auto2.moveTo({ key: unserved.key, length: 1 })
  await current.close()
  t.ok(current.isClosed && current.head === null, 'the active move closed for good')

  await eventually(() => auto2.writers.moving !== null && auto2.writers.moving !== current)
  t.ok(auto2.writers.moving !== current, 'the replacement move is installed')
  t.ok(
    auto2.writers._admissionHeld !== null &&
      b4a.equals(auto2.writers._admissionHeld.key, auto1.local.key),
    'the replacement kept the hold'
  )
  // the drain settles: with the hold kept it skips the offer and finishes
  await eventually(() => auto2._draining === null || decisions.length > 1)
  t.is(decisions.length, 1, 'nothing was offered again while the replacement lives')

  // the replacement closes for good too: the preempted offer is offered again
  await auto2.writers.moving.close()
  await waitFor(() => decisions.length === 2)
  t.is(offered(), 2, 'the preempted offer was made again')

  // a late rejection of the abandoned offer decides nothing
  const escapes = []
  const onEscape = (err) => escapes.push(err)
  uncaughts.on(onEscape)
  t.teardown(() => uncaughts.off(onEscape))

  decisions[0].reject(new Error('late rejection'))
  // one turn of the loop for the runtime to report an unhandled rejection
  await new Promise((resolve) => setTimeout(resolve, 0))

  t.is(decisions.length, 2, 'the retry is the only decision pending')
  t.is(offered(), 2, 'the late rejection did not ask again')
  t.is(escapes.length, 0, 'the late rejection did not escape as an unhandled rejection')
  t.absent(auto2.getLastError(), 'the late rejection did not take the error path')
  t.is(auto2._deferred, false, 'the late rejection did not park the room')
  t.is(await appliedLength(), firstSeq, 'nothing applied on the old offer')

  decisions[1].resolve(true)
  await waitFor(async () => (await appliedLength()) === firstSeq + 3)

  t.alike(
    [...new Set(applied)].filter((ref) => covered.includes(ref)),
    covered,
    'the reoffered batch applied'
  )
  t.is(await appliedLength(), firstSeq + 3, 'the new decision stands')
  t.is(offered(), 2, 'and was not offered again')
  t.is(auto2.writers._admissionHeld, null, 'nothing is held once the replacement ended')
  t.absent(auto2.getLastError(), 'the room is healthy')
  t.absent(auto2.closing, 'and stays open')
})

test('a saved local write replays its chain and membership after a landing while parked', async function (t) {
  t.timeout(60000)

  const offers = []
  const applied = []
  let allow = true

  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key, {
    // the recovery below is ours to reach, never an automatic landing
    fastForward: false,
    onblock(roomKey, writerKey, firstSeq, count) {
      offers.push({ roomKey, writerKey, firstSeq, count })
      return allow
    },
    apply(nodes, view, host) {
      applied.push(nodes.map((node) => b4a.toString(node.key, 'hex') + '.' + node.length))
      return apply(nodes, view, host)
    }
  })
  const auto3 = await create(t, auto1.key)
  const auto4 = await create(t, auto1.key)
  const auto5 = await create(t, auto1.key)

  // the fork writer never sees the parked writer admitted
  await auto1.append(encode({ addWriter: auto5.local.id }))
  await replicateAndSync(auto1, auto3, auto4, auto5)
  t.ok(auto5.writable, 'the fork writer is a writer')
  t.absent(
    auto2.writable || auto3.writable || auto4.writable,
    'the parked writer and neither middle writer is admitted'
  )

  // the chain: auto1's three-block range admits auto3, auto3's batch admits
  // auto4, and auto1's grant of the parked writer below links both
  const linkedFrom = auto1.local.length
  await auto1.append([
    encode({ msg: 'linked-1' }),
    encode({ addWriter: auto3.local.id }),
    encode({ msg: 'linked-3' })
  ])
  const linkedTo = auto1.local.length
  t.is(linkedTo, linkedFrom + 3, 'the linked range is one three-block batch')

  await replicateAndSync(auto1, auto3)
  t.ok(auto3.writable, 'the linked range admitted the first middle writer')
  await auto3.append(encode({ msg: 'middle', addWriter: auto4.local.id }))
  const middleTo = auto3.local.length

  const middleBlock = await auto3.local.get(middleTo - 1)
  t.ok(
    encoding
      .decodeOplog(middleBlock)
      .links.some((link) => b4a.equals(link.key, auto1.local.key) && link.length === linkedTo),
    'the first middle batch links the range auto1 applied'
  )

  await replicateAndSync(auto1, auto3, auto4)
  t.ok(auto4.writable, 'the first middle batch admitted the second middle writer')
  await auto4.append(encode({ msg: 'last' }))
  const lastTo = auto4.local.length

  const lastBlock = await auto4.local.get(lastTo - 1)
  t.ok(
    encoding
      .decodeOplog(lastBlock)
      .links.some((link) => b4a.equals(link.key, auto3.local.key) && link.length === middleTo),
    'the second middle batch links the first'
  )

  // its grant closes the chain the saved write below links
  await auto1.append(encode({ addWriter: auto2.local.id }))
  const grantedTo = auto1.local.length
  t.is(grantedTo, linkedTo + 1, 'the grant is the next node of the chain writer')

  await replicateAndSync(auto1, auto2, auto3, auto4)
  t.ok(auto2.writable, 'the chain admitted the parked writer')

  const appliedRemote = await auto2.system.get(auto1.local.key)
  const appliedMiddle = await auto2.system.get(auto3.local.key)
  const appliedLast = await auto2.system.get(auto4.local.key)
  t.is(appliedRemote.length, grantedTo, 'the room applied the multi-block range and the grant')
  t.is(appliedMiddle.length, middleTo, 'and the batch that admits the first middle writer')
  t.is(appliedLast.length, lastTo, 'and the one that admits the second')

  // a new range the scheduler denies parks the room
  allow = false
  offers.length = 0

  const done12 = replicate(auto1, auto2)
  t.teardown(done12)

  await auto1.append(encode({ msg: 'deferred' }))
  await waitFor(() => offers.length > 0).catch(() => {})
  t.ok(offers.length > 0, 'the new range was offered')
  if (offers.length === 0) return
  await auto2.updated()
  t.is(auto2._deferred, true, 'the denial parked the room')

  // saved while parked: it links auto4's batch and the grant of itself
  await auto2.append(encode({ msg: 'saved' }))
  await waitFor(() => auto2.local.length === 1).catch(() => {})
  t.is(auto2.local.length, 1, 'the saved write is in the local core')
  t.is(auto2.writers.localWriter.appliedLength, 1, 'the saved write is history this room applied')

  const savedLinks = encoding.decodeOplog(await auto2.local.get(0)).links
  t.ok(
    savedLinks.some((link) => b4a.equals(link.key, auto1.local.key) && link.length === grantedTo),
    'the saved write links the batch that grants it'
  )

  // auto5 never saw the chain
  for (let i = 0; i < 6; i++) await auto5.append(encode({ msg: 'ahead-' + i }))
  const ahead = auto5.local.length

  const branchRemote = await auto5.system.get(auto1.local.key)
  const branchMiddle = await auto5.system.get(auto3.local.key)
  const branchLast = await auto5.system.get(auto4.local.key)
  const branchLocal = await auto5.system.get(auto2.local.key)
  t.is(branchRemote.length, linkedFrom, 'the other branch never applied the linked range')
  t.absent(branchMiddle, 'nor admitted the first middle writer')
  t.absent(branchLast, 'nor the second')
  t.absent(branchLocal, 'nor admitted the parked writer whose write is built on them')

  const done25 = replicate(auto2, auto5)
  t.teardown(done25)

  // the heads the landing installed, before anything can be replayed on top
  let landedHeads = null
  let appliedAtLanding = 0
  auto2.once('move-to', () => {
    landedHeads = auto2.system.heads.slice()
    appliedAtLanding = applied.length
  })

  const landed = await moveTo(auto2, { key: auto5.local.key, length: ahead })
  t.ok(landed, 'the room landed on the other branch')
  t.ok(
    landedHeads !== null &&
      !landedHeads.some((h) =>
        [auto1, auto2, auto3, auto4].some((auto) => b4a.equals(h.key, auto.local.key))
      ),
    'the landed state has no head of the dependency chain or the saved write'
  )
  t.is(auto2._deferred, true, 'the room is still parked')
  t.ok(
    await auto2.writers.localWriter._isAppliedLocally(0, 1),
    'the landing left the saved write as proof it applied and still holds'
  )

  const permits = offers.length
  await auto2.append(encode({ msg: 'fresh' }))

  await waitFor(async () => {
    const info = await auto2.system.get(auto2.local.key)
    return info !== null && info.length === 2
  }).catch(() => {})

  t.alike([...(await appliedFrom(auto2, auto2))].sort(), [1, 2], 'both local writes applied')
  t.is(auto2.local.length, 2, 'both are durably in the local core')
  t.ok(auto2.writable, 'the replayed grant made the parked writer a member again')
  t.ok(
    await auto2.writers.localWriter._isAppliedLocally(0, 2),
    'replaying did not outgrow what this room applied and persisted'
  )
  t.is(auto2._deferred, true, 'the public append did not reopen admission')
  t.is(offers.length, permits, 'recovery asked the scheduler for nothing')
  t.absent(
    offers.find(
      (o) =>
        (b4a.equals(o.writerKey, auto1.local.key) && o.firstSeq < grantedTo) ||
        (b4a.equals(o.writerKey, auto3.local.key) && o.firstSeq < middleTo) ||
        (b4a.equals(o.writerKey, auto4.local.key) && o.firstSeq < lastTo)
    ),
    'none of the replayed ranges was offered'
  )

  const deferred = await auto2.system.get(auto1.local.key)
  const restoredMiddle = await auto2.system.get(auto3.local.key)
  const restoredLast = await auto2.system.get(auto4.local.key)
  t.is(deferred.length, grantedTo, 'the deferred suffix stayed deferred while the chain replayed')
  t.is(
    restoredMiddle && restoredMiddle.length,
    middleTo,
    'the first middle batch came back behind the range it links'
  )
  t.is(restoredLast && restoredLast.length, lastTo, 'and the second behind the first')

  // the range was restored whole and each admitting batch came back in order
  const hexRoot = b4a.toString(auto1.local.key, 'hex')
  const hexMiddle = b4a.toString(auto3.local.key, 'hex')
  const hexLast = b4a.toString(auto4.local.key, 'hex')
  const replayed = applied.slice(appliedAtLanding)
  const rootBatch = replayed.findIndex((batch) => batch.includes(hexRoot + '.' + (linkedFrom + 1)))
  const middleBatch = replayed.findIndex((batch) => batch.includes(hexMiddle + '.' + middleTo))
  const lastBatch = replayed.findIndex((batch) => batch.includes(hexLast + '.' + lastTo))

  t.alike(
    replayed[rootBatch],
    [1, 2, 3].map((i) => hexRoot + '.' + (linkedFrom + i)),
    'the replayed range went in as one batch'
  )
  t.ok(middleBatch > rootBatch, 'the first middle batch waited for the admission it depends on')
  t.ok(lastBatch > middleBatch, 'and the second waited for its own')

  // the suffix after the replayed range still needs its own grant
  allow = true
  await auto2.update()

  await waitFor(async () => {
    const info = await auto2.system.get(auto1.local.key)
    return info !== null && info.length === auto1.local.length
  }).catch(() => {})

  t.is(
    (await auto2.system.get(auto1.local.key)).length,
    auto1.local.length,
    'the granted suffix applied'
  )
  t.ok(
    offers.some((o) => b4a.equals(o.writerKey, auto1.local.key) && o.firstSeq >= grantedTo),
    'the new suffix was offered'
  )
})

test('fast-forward - a local core adopted with history is not replay proof', async function (t) {
  // a room whose writer links its history to another writer's batch
  const auto1 = await create(t)
  const author = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: author.local.id }))
  await replicateAndSync(auto1, author)
  t.ok(author.writable, 'the other room admitted its writer')

  await auto1.append(encode({ msg: 'linked' }))
  await replicateAndSync(auto1, author)

  await author.append(encode({ msg: 'adopted' }))
  const links = encoding.decodeOplog(await author.local.get(0)).links
  t.ok(
    links.some((link) => b4a.equals(link.key, auto1.local.key)),
    'the adopted core links another writer'
  )

  // a room that never applied any of it adopts that core as its local writer
  const auto2 = await create(t, { fastForward: false, onblock: () => false })
  t.teardown(replicate(auto2, author))

  // the history is on this store before it is adopted, as an existing core would be
  const fetched = auto2.store.get({ key: author.local.key, active: true })
  await fetched.ready()
  t.ok(await fetched.get(0, { timeout: 5000 }), 'the adopted history is on disk')
  await fetched.close()

  await auto2.setLocal(author.local.key)
  await eventually(() => b4a.equals(auto2.writers.localWriter.key, author.local.key))
  await auto2.updated()

  t.is(auto2.writers.localWriter.core.length, 1, 'the adopted core has history on disk')
  t.is(auto2.writers.localWriter.replayBound, 0, 'but persisted blocks are not proof by themselves')

  const linked = auto2.writers.get(auto1.local.key)
  t.is(linked === null ? 0 : linked.replayLength, 0, 'and prove nothing of the writer they link')
  t.absent(await auto2.system.get(auto1.local.key), 'the batch it links was not replayed')

  // a checkpoint install records a length for this writer without a batch this
  // room applied. the blocks are on disk and linked, the retreat is not proof
  const w = auto2.writers.localWriter
  w.length = 1
  w.systemHead = null
  await w._updateSystem()

  t.is(w.length, 0, 'the retreat dropped the imported length')
  t.is(w.replayBound, 0, 'and a checkpoint-only interval is not local proof')
  t.is(w.appliedLength, 0, 'the checkpoint added no applied history')
  t.absent(await w._isAppliedLocally(0, 1), 'no batch this room applied backs it')
})

test('fast-forward - local replay proof needs the whole batch on disk', async function (t) {
  const auto = await create(t, { fastForward: false, onblock: () => false })
  const w = auto.writers.localWriter

  await auto.append(encode({ msg: 'saved' }))

  // a second batch was applied while queued: its block is not in the core yet
  w._recordApplied(0, 2)

  t.is(w.appliedLength, 2, 'the applied batch is recorded')
  t.ok(await w._isAppliedLocally(0, 1), 'a batch wholly on disk proves')
  t.absent(await w._isAppliedLocally(0, 2), 'a missing block is not proof')

  // an endpoint after a gap this room did not apply certifies nothing
  const gapped = await create(t, { fastForward: false, onblock: () => false })
  gapped.writers.localWriter._recordApplied(1, 2)

  t.is(gapped.writers.localWriter.appliedLength, 0, 'the gap did not advance the prefix')
  t.absent(
    await gapped.writers.localWriter._isAppliedLocally(1, 2),
    'and the later batch is not proof'
  )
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
