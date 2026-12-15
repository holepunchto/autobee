const test = require('brittle')
const Corestore = require('corestore')
const {
  create,
  replicate,
  replicateAndSync,
  encode,
  same,
  decode,
  waitFor,
  apply
} = require('./helpers')
const b4a = require('b4a')
const ProtomuxWakeup = require('protomux-wakeup')

const encoding = require('../lib/encoding.js')

test('wakeup - replication', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key)

  await auto1.append(encode({ hello: 'world' }))
  await auto1.append(encode({ addWriter: auto2.local.id }))

  await replicateAndSync(auto1, auto2, auto3)

  await auto2.append(encode({ hello: 'from auto2' }))

  t.comment('sync 2<>3')
  await replicateAndSync(auto2, auto3)

  // one head
  t.is(auto1._wakeup._coupler.coupled.size, 1)
  t.is(auto2._wakeup._coupler.coupled.size, 1)

  t.ok(await same(auto2, auto3))
})

test('wakeup - trusted advertisement', async function (t) {
  t.plan(6)

  const views = []
  const trustChecks = []

  const auto1 = await create(t, {
    mostRecentTrusted: (view) => {
      views.push(view)
      return { key: auto1.local.key, length: auto1.local.length }
    }
  })

  const auto2 = await create(t, auto1.key, { isTrusted: () => false })

  const auto3 = await create(t, auto1.key, {
    isTrusted: (key) => {
      trustChecks.push(key)
      return b4a.equals(key, auto1.local.key)
    }
  })

  await auto1.append(encode({ hello: 'world' }))
  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))

  await replicateAndSync(auto1, auto2, auto3)

  const MESSAGES = 100
  for (let i = 0; i < MESSAGES; i++) {
    await auto1.append(encode({ hello: 'world' + i }))
  }
  await auto3.writers.refresh()

  await replicateAndSync(auto1, auto2)

  const moved = new Promise((resolve, reject) => {
    const timer = setTimeout(reject, 10_000)
    auto3.once('move-to', () => {
      clearTimeout(timer)
      resolve()
    })
  })

  await auto2.append(encode({ hello: 'from auto2' }))

  t.comment('sync 2<>3')

  await replicateAndSync(auto1, auto2, auto3)

  try {
    await moved
    t.pass('moved')
  } catch {
    t.fail('did not move')
    return
  }

  // replicate since auto3 is sparse now
  t.teardown(replicate(auto1, auto3))
  t.ok(await same(auto2, auto3))

  // All up to date
  {
    const view = auto3._workingBee
    const entry = await view.get(b4a.from('latest'))
    const data = decode(entry.value)

    t.alike(data, { hello: 'from auto2' })
  }

  t.ok(views.length > 0, 'auto1 was asked what it trusts when flushing')
  t.is(views[0], auto1._workingView.view, 'the advertiser is asked against its own view')

  t.ok(
    trustChecks.some((key) => b4a.equals(key, auto1.local.key)),
    'auto3 was asked whether it trusts the advertised head'
  )
})

test('wakeup - via store', async function (t) {
  const dir = await t.tmp()

  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  let auto3 = await create(t, auto1.key, { storage: dir })

  const a2c3 = auto3.store.get(auto2.local.key)

  await auto1.append(encode({ hello: 'world' }))
  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))

  await replicateAndSync(auto1, auto3, auto2)

  await a2c3.ready()

  t.is(auto2.local.length, a2c3.length, 'auto3 got auto1 writer')
  await a2c3.close()
  t.ok(
    auto3.store.cores.map.has(auto2.local.discoveryKey.toString('hex')),
    'auto2 core loaded in auto3 before reopening'
  )
  await auto3.close()

  t.comment('reopen auto3 to clear corestore cores')
  auto3 = await create(t, auto1.key, { storage: dir })

  t.absent(
    auto3.store.cores.map.has(auto2.local.key.toString('hex')),
    'auto2 core not loaded in auto3 store after reopen'
  )

  // Only replicate stores so no wakeup protomux messages
  t.teardown(replicate(auto1.store, auto3.store))

  await auto3.writers.refresh()

  t.absent(
    auto3.store.cores.map.has(auto2.local.key.toString('hex')),
    'auto2 core not loaded in auto3 store after reopen'
  )
  t.absent(
    auto3.writers.has(auto2.local.key.toString('hex')),
    'auto2 core not loaded as active writer in auto3 after reopen'
  )

  await auto2.append(encode({ foo: 'bar' }))
  await replicateAndSync(auto1, auto2)

  t.ok(await same(auto3, auto2), 'autobees match')
  {
    const entry = await auto3.view.get(b4a.from('latest'))
    const data = decode(entry.value)
    t.alike(data, { foo: 'bar' }, 'auto3 has updates from auto3')
  }
})

test('wakeup - previous drain', async function (t) {
  const dir = await t.tmp()

  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key, { storage: dir })

  await auto1.append(encode({ hello: 'world' }))
  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))

  await replicateAndSync(auto1, auto3, auto2)

  await auto3.writers.refresh()

  t.absent(
    auto3.writers.has(auto2.local.key.toString('hex')),
    'auto2 core not loaded as active writer in auto3 after reopen'
  )

  await auto2.append(encode({ foo: 'bar' }))
  await replicateAndSync(auto1, auto2, auto3)
  await auto3.update()

  const previousDrain = auto3.previousDrain
  const localKey = auto3.local.key

  await auto3.close()

  const store = new Corestore(dir, { manifestVersion: 2 })
  t.teardown(() => store.close())

  const local = store.get({ key: localKey })
  await local.ready()

  const buf = await local.getUserData('autobee/previous-drain')
  t.is(encoding.decodePreviousDrain(buf).timestamp, previousDrain)
})

test('wakeup - the drain is not stored early once the round applied', async function (t) {
  const auto = await create(t)
  await auto.update()

  let stores = 0
  auto._applyWakeupHints = async () => [{ key: auto.local.key, length: 1 }]
  auto._storeDrain = async () => stores++

  auto._needsUpdate = true
  await auto._flushWakeup()
  t.is(stores, 0, 'held back until the boot head is stored')

  auto._needsUpdate = false
  await auto._flushWakeup()
  t.is(stores, 1, 'stored straight away when nothing was applied')
})

test('wakeup - previous drain does not skip an unapplied writer', async function (t) {
  const dir = await t.tmp()

  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key, { storage: dir })

  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))
  await replicateAndSync(auto1, auto2, auto3)

  await auto2.append(encode({ hello: 'head' }))
  await replicateAndSync(auto1, auto2, auto3)

  await auto2.append(encode({ hello: 'dep' }))
  await replicateAndSync(auto1, auto2)
  await auto1.append(encode({ hello: 'world' }))

  await auto3.close()

  const store = new Corestore(dir, { manifestVersion: 2 })
  const core = store.get({ key: auto1.local.key })
  await core.ready()
  const done = replicate(auto1.local, core)
  await core.download({ start: 0, end: auto1.local.length }).done()
  await done()
  await store.close()

  const blocked = await create(t, auto1.key, { storage: dir })
  await blocked.update()
  t.is(
    (await blocked.system.get(auto1.local.key)).length,
    1,
    'auto1 node is blocked on its dependency'
  )
  await blocked.close()

  const reopened = await create(t, auto1.key, { storage: dir })
  await replicateAndSync(auto2, reopened)
  await reopened.update()
  t.is(
    (await reopened.system.get(auto1.local.key)).length,
    auto1.local.length,
    'auto1 node applied after reopen'
  )
})

test('wakeup - previous drain does not skip an unknown optimistic writer', async function (t) {
  const dir = await t.tmp()

  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key, { storage: dir })
  const auto4 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))
  await replicateAndSync(auto1, auto2, auto3)

  await auto2.append(encode({ hello: 'dep' }))
  await replicateAndSync(auto2, auto4)
  await auto4.append(encode({ hello: 'optimistic' }), { optimistic: true })

  const group = auto3.wakeupCapability.discoveryKey
  await auto3.close()

  const store = new Corestore(dir, { manifestVersion: 2 })
  const core = store.get({ key: auto4.local.key, group })
  await core.ready()
  const done = replicate(auto4.local, core)
  await core.download({ start: 0, end: auto4.local.length }).done()
  await done()
  await store.close()

  const blocked = await create(t, auto1.key, { storage: dir })
  await blocked.update()
  t.ok(blocked.writers.has(b4a.toString(auto4.local.key, 'hex')), 'auto4 is opened on boot')
  t.absent(await blocked.system.get(auto4.local.key), 'auto4 node is blocked on its dependency')
  await blocked.close()

  const reopened = await create(t, auto1.key, { storage: dir })
  await replicateAndSync(auto2, reopened)
  await reopened.update()

  const info = await reopened.system.get(auto4.local.key)
  t.ok(info && info.length === auto4.local.length, 'auto4 node applied after reopen')
})

test('wakeup - blocks stored while closed survive a crash before they apply', async function (t) {
  const dir = await t.tmp()

  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key, { storage: dir })

  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))
  await replicateAndSync(auto1, auto2, auto3)

  const group = auto3.wakeupCapability.discoveryKey
  await auto3.close()

  // a push proof lands auto2's blocks on disk while auto3 is closed
  await auto2.append(encode({ hello: 'while closed' }))
  const store = new Corestore(dir, { manifestVersion: 2 })
  const core = store.get({ key: auto2.local.key, group })
  await core.ready()
  const done = replicate(auto2.local, core)
  await core.download({ start: 0, end: auto2.local.length }).done()
  await done()
  await store.close()

  // the process dies as they apply, after the drain was stored and before the boot head
  const crashing = await create(t, auto1.key, {
    storage: dir,
    apply(nodes, view, host) {
      if (nodes.some((node) => b4a.equals(node.key, auto2.local.key))) host.interrupt('crash')
      return apply(nodes, view, host)
    }
  })
  await crashing.update()
  t.is(crashing.interrupted, 'crash', 'died before applying')
  await crashing.close()

  const reopened = await create(t, auto1.key, { storage: dir })
  await reopened.update()

  const info = await reopened.system.get(auto2.local.key)
  t.ok(info && info.length === auto2.local.length, 'auto2 node applied offline after reopen')

  const drain = encoding.decodePreviousDrain(
    await reopened.local.getUserData('autobee/previous-drain')
  )
  t.is(drain.heads.length, 0, 'no unapplied head left once applied')
})

test('wakeup - a peer announce is never stored as an unapplied head', async function (t) {
  const auto = await create(t)
  await auto.append(encode({ hello: 'world' }))

  let stores = 0
  const stored = []
  const storeDrain = auto._storeDrain.bind(auto)
  auto._storeDrain = function () {
    stores++
    stored.push(...this.writers.unappliedHeads())
    return storeDrain()
  }

  // unproven lengths for cores that never open, a crash mid-round must not find them stored
  const announced = []
  for (let i = 0; i < 8; i++) announced.push({ key: b4a.alloc(32, i + 1), length: 100 })
  auto.hintWakeup(announced)
  await auto.update()

  t.ok(stores > 0, 'the drain was stored')
  t.is(stored.length, 0, 'no announced head in any stored drain')
})

test('wakeup - handle malicious wakeup', async function (t) {
  const auto1 = await create(t)
  await auto1.append(encode({ hello: 'world' }))

  // a peer that is not a real writer, wired up over raw protomux-wakeup, announcing
  // a core filled with data that is not a valid oplog encoding
  const attackerStore = new Corestore(await t.tmp(), { manifestVersion: 2 })
  t.teardown(() => attackerStore.close())

  const bogus = attackerStore.get({ name: 'bogus-writer' })
  await bogus.ready()
  await bogus.append([b4a.from('not a valid oplog entry'), b4a.from('still garbage')])

  const s1 = auto1.replicate(false)
  const s2 = attackerStore.replicate(true)

  s1.pipe(s2).pipe(s1)
  t.teardown(() => {
    s1.destroy()
    s2.destroy()
  })

  const attackerWakeup = new ProtomuxWakeup()
  attackerWakeup.addStream(s2)

  attackerWakeup.session(auto1.wakeupCapability.key, {
    discoveryKey: auto1.wakeupCapability.discoveryKey,
    onpeeractive(peer, session) {
      session.announce(peer, [{ key: bogus.key, length: bogus.length }])
    }
  })

  const id = b4a.toString(bogus.key, 'hex')

  const writer = await new Promise((resolve) => {
    auto1.on('writer', function onwriter(w) {
      if (w.id !== id) return
      auto1.off('writer', onwriter)
      resolve(w)
    })
  })

  await waitFor(() => writer.isFrozen)
  t.ok(writer.isFrozen, 'writer is marked frozen after failing to decode bogus data')
  t.absent(auto1.closing, 'autobase did not close itself over the bad writer data')

  // autobase as a whole should still be fully functional afterwards
  await auto1.append(encode({ still: 'alive' }))

  const entry = await auto1.view.get(b4a.from('latest'))
  t.alike(
    decode(entry.value),
    { still: 'alive' },
    'autobase keeps processing writes after a bad writer'
  )
})

test('wakeup - a landed head is announced after its writer is gone', async function (t) {
  let trusted = null

  const admin = await create(t)
  const target = await create(t, admin.key)
  const sender = await create(t, admin.key, {
    isTrusted: (key) => trusted !== null && b4a.equals(key, trusted)
  })

  trusted = target.local.key

  await admin.append(encode({ addWriter: target.local.id, weight: 1 }))
  await replicateAndSync(admin, target)
  await replicateAndSync(admin, sender)

  // connected before the landing: the landing itself has to push the head
  const watcher = await wakeupPeer(t, sender)

  for (let i = 0; i < 40; i++) await target.append(encode({ target: i }))

  const key = target.local.key
  const length = target.local.length

  const targetSender = replicate(target, sender)

  await t.execution(
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no fast-forward')), 10_000)
      sender.once('move-to', () => {
        clearTimeout(timer)
        resolve()
      })
    }),
    'the sender landed on the target'
  )

  await targetSender()

  await waitFor(() => watcher.announces.some((hint) => b4a.equals(hint.key, key)))
  t.is(findAnnounce(watcher, key).length, length, 'the connected peer heard the exact landing')

  const writer = sender.writers.get(key)
  t.ok(writer, 'the landed writer is still open')
  await writer.close()
  t.absent(sender.writers.get(key), 'the landed writer is gone')
  t.absent(
    [...sender.writers.heads()].some((core) => b4a.equals(core.key, key)),
    'its head is gone too'
  )

  // the activation push is its own path: silence it so the lookup alone answers
  sender._wakeup._bumpWakeupPeer = () => {}

  // a peer that becomes active now gets the cached coordinate from the lookup
  const fresh = await wakeupPeer(t, sender)
  fresh.announces.length = 0
  fresh.session.lookup(fresh.peer)

  await waitFor(() => fresh.announces.some((hint) => b4a.equals(hint.key, key)))
  t.is(findAnnounce(fresh, key).length, length, 'the lookup response carries the landing')
})

async function wakeupPeer(t, auto) {
  const store = new Corestore(await t.tmp(), { manifestVersion: 2 })
  t.teardown(() => store.close())

  const a = auto.replicate(false)
  const b = store.replicate(true)
  a.pipe(b).pipe(a)
  t.teardown(() => {
    a.destroy()
    b.destroy()
  })

  const wakeup = new ProtomuxWakeup()
  t.teardown(() => wakeup.destroy())
  wakeup.addStream(b)

  const announces = []
  let peer = null
  let onactive = null

  const session = wakeup.session(auto.wakeupCapability.key, {
    discoveryKey: auto.wakeupCapability.discoveryKey,
    onpeeractive(p) {
      peer = p
      if (onactive !== null) onactive(p)
    },
    onannounce(hints) {
      announces.push(...hints)
    }
  })

  await new Promise((resolve) => {
    if (peer !== null) resolve()
    else onactive = resolve
  })

  return { store, session, announces, peer }
}

function findAnnounce(peer, key) {
  return peer.announces.find((hint) => b4a.equals(hint.key, key))
}
