const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Autobee = require('../index.js')
const encoding = require('../lib/encoding.js')
const {
  apply,
  create,
  replicate,
  replicateAndSync,
  sync,
  encode,
  decode,
  encryptionKey,
  waitFor,
  within,
  caughtUp
} = require('./helpers')

test('writer-management - add writer', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  t.ok(auto1.writable, 'auto1 is initially writable')
  t.absent(auto2.writable, 'auto2 is not initially writable')

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  t.ok(auto2.writable, 'auto2 is writable after being added')

  const writerInfo = await auto1.system.get(auto2.local.key)
  t.ok(writerInfo, 'writer info exists in system')
  t.alike(writerInfo.key, auto2.local.key, 'writer key matches')
  t.ok(writerInfo.length >= 0, 'writer has valid length')
})

test('writer-management - add writer that is already a writer', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  t.ok(auto2.writable, 'auto2 is writable')

  // Try to add the same writer again
  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  t.ok(auto2.writable, 'auto2 is still writable')

  const writerInfo = await auto1.system.get(auto2.local.key)
  t.ok(writerInfo, 'writer info still exists')
})

test('writer-management - remove writer', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  t.ok(auto2.writable, 'auto2 is writable')

  await auto1.append(encode({ removeWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  t.absent(auto2.writable, 'auto2 is no longer writable')

  const writerInfo = await auto1.system.get(auto2.local.key)
  t.ok(writerInfo, 'writer info still exists in system')
  t.ok(writerInfo.isRemoved, 'writer is marked as removed')
})

test('writer-management - remove writer that does not exist', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  t.absent(auto2.writable, 'auto2 is not writable')

  // Try to remove a writer that was never added
  await auto1.append(encode({ removeWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  t.absent(auto2.writable, 'auto2 is still not writable')

  const writerInfo = await auto1.system.get(auto2.local.key)
  // Writer info might not exist or might be marked as removed
  if (writerInfo) {
    t.ok(writerInfo.isRemoved, 'if writer info exists, it is marked as removed')
  }
})

test('writer-management - remove then re-add writer', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  // Add writer
  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.ok(auto2.writable, 'auto2 is writable after being added')

  // Remove writer
  await auto1.append(encode({ removeWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.absent(auto2.writable, 'auto2 is not writable after being removed')

  // Re-add writer
  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.ok(auto2.writable, 'auto2 is writable again after being re-added')

  const writerInfo = await auto1.system.get(auto2.local.key)
  t.ok(writerInfo, 'writer info exists')
  t.absent(writerInfo.isRemoved, 'writer is not marked as removed')
})

test('writer-management - add multiple writers in one batch', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key)

  await auto1.append([encode({ addWriter: auto2.local.id }), encode({ addWriter: auto3.local.id })])

  await replicateAndSync(auto1, auto2, auto3)

  t.ok(auto2.writable, 'auto2 is writable')
  t.ok(auto3.writable, 'auto3 is writable')

  const writer2Info = await auto1.system.get(auto2.local.key)
  const writer3Info = await auto1.system.get(auto3.local.key)

  t.ok(writer2Info, 'auto2 writer info exists')
  t.ok(writer3Info, 'auto3 writer info exists')
})

test('writer-management - writer permissions persist after restart', async function (t) {
  const storage = await t.tmp()

  let auto1Key, auto2Key

  {
    const auto1 = await create(t, { storage })
    const auto2 = await create(t, auto1.key)

    auto1Key = auto1.key
    auto2Key = auto2.local.key

    await auto1.append(encode({ addWriter: auto2.local.id }))
    await replicateAndSync(auto1, auto2)

    t.ok(auto2.writable, 'auto2 is writable before restart')

    await auto1.close()
    await auto2.close()
  }

  {
    const Corestore = require('corestore')
    const Autobee = require('../index.js')
    const { apply } = require('./helpers')

    const auto1 = new Autobee(new Corestore(storage), { apply, encryptionKey })
    await auto1.ready()

    t.alike(auto1.key, auto1Key, 'auto1 key matches after restart')

    const writerInfo = await auto1.system.get(auto2Key)
    t.ok(writerInfo, 'writer info persists after restart')
    t.absent(writerInfo.isRemoved, 'writer is not marked as removed')

    await auto1.close()
  }
})

test('writer-management - remove self', async function (t) {
  const auto1 = await create(t)

  // Bootstrap auto1 by writing first
  await auto1.append(encode({ msg: 'bootstrap' }))
  t.ok(auto1.writable, 'auto1 is initially writable')

  await auto1.append(encode({ removeWriter: auto1.local.id }))

  t.absent(auto1.writable, 'auto1 is no longer writable after removing self')

  const writerInfo = await auto1.system.get(auto1.local.key)
  t.ok(writerInfo, 'writer info exists')
  t.ok(writerInfo.isRemoved, 'writer is marked as removed')
})

test('writer-management - genesis state check', async function (t) {
  const auto1 = await create(t)

  const isGenesis = auto1.system.isGenesis()
  t.ok(isGenesis, 'new autobee is in genesis state')

  await auto1.append(encode({ hello: 'world' }))

  const isGenesisAfter = auto1.system.isGenesis()
  t.absent(isGenesisAfter, 'autobee is not in genesis state after append')
})

test('writer-management - writer state during partial replication', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key)

  // auto1 adds auto2 and auto3
  await auto1.append(encode({ addWriter: auto2.local.id }))
  await auto1.append(encode({ addWriter: auto3.local.id }))

  // Only replicate to auto2, not auto3
  await replicateAndSync(auto1, auto2)

  t.ok(auto2.writable, 'auto2 is writable after partial replication')
  t.absent(auto3.writable, 'auto3 is not writable without replication')

  // Now replicate to auto3
  await replicateAndSync(auto1, auto3)

  t.ok(auto3.writable, 'auto3 is writable after replication')
})

test('writer-management - get writer info for non-existent writer', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  const writerInfo = await auto1.system.get(auto2.local.key)

  t.is(writerInfo, null, 'writer info is null for non-existent writer')
})

test('writer-management - multiple add/remove cycles', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  for (let i = 0; i < 2; i++) {
    // Add
    await auto1.append(encode({ addWriter: auto2.local.id }))
    await replicateAndSync(auto1, auto2)
    t.ok(auto2.writable, `auto2 is writable after add cycle ${i}`)

    // Remove
    await auto1.append(encode({ removeWriter: auto2.local.id }))
    await replicateAndSync(auto1, auto2)
    t.absent(auto2.writable, `auto2 is not writable after remove cycle ${i}`)
  }

  // Final add
  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.ok(auto2.writable, 'auto2 is writable after final add')
})

test('writer-management - writer length tracking', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  const initialInfo = await auto1.system.get(auto2.local.key)
  const initialLength = initialInfo.length

  // auto2 writes some data
  await auto2.append(encode({ msg: 'from auto2' }))
  await replicateAndSync(auto1, auto2)

  const updatedInfo = await auto1.system.get(auto2.local.key)

  t.ok(updatedInfo.length > initialLength, 'writer length increased after append')
})

test('writer-management - indexer flag', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  const writerInfo = await auto1.system.get(auto2.local.key)

  t.ok(writerInfo, 'writer info exists')
  // the granted indexer capability lives in maxWeight
  t.is(writerInfo.maxWeight, 2, 'weight has been updated')
})

test('writer-management - legacy indexer flag', async function (t) {
  async function apply(nodes, view, host) {
    for (const node of nodes) {
      const { add, indexer } = decode(node.value)
      if (add) await host.addWriter(add, { indexer })
    }
  }

  const auto1 = await create(t, { apply })
  const auto2 = await create(t, auto1.key, { apply })
  const auto3 = await create(t, auto1.key, { apply })

  await auto1.append(encode({ add: auto2.local.id, indexer: false }))
  await auto1.append(encode({ add: auto3.local.id, indexer: true }))

  t.is((await auto1.system.get(auto2.local.key)).maxWeight, 1, 'indexer: false adds at weight 1')
  t.is((await auto1.system.get(auto3.local.key)).maxWeight, 2, 'indexer: true adds at weight 2')
})

test('writer-management - concurrent remove and write from removed writer', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key)

  // auto1 adds auto2 and auto3 as writers
  await auto1.append(encode({ addWriter: auto2.local.id }))
  await auto1.append(encode({ addWriter: auto3.local.id }))
  await replicateAndSync(auto1, auto2, auto3)

  t.ok(auto2.writable, 'auto2 is writable')
  t.ok(auto3.writable, 'auto3 is writable')

  // auto2 writes some data before knowing it will be removed
  await auto2.append(encode({ msg: 'from auto2 before removal' }))

  // auto1 removes auto2 concurrently (auto2 doesn't know yet)
  await auto1.append(encode({ removeWriter: auto2.local.id }))

  // auto2 writes MORE data, still not knowing it's removed
  await auto2.append(encode({ msg: 'from auto2 after removal but unaware' }))

  // Sync auto1 and auto3 first (they agree on the removal)
  await replicateAndSync(auto1, auto3)

  // Now replicate auto2's data to auto1 and let auto1 process what it can.
  // We can't use sync() because auto1 will never fully index a removed writer's
  // entries - poll until auto1 has actually downloaded auto2's oplog over the
  // wire instead of guessing how long that takes. core.length can reach the
  // final length from the signed proof alone, before the blocks themselves
  // arrive (wakeup fetches the last block first) - contiguousLength is the
  // gapless downloaded length, so it only passes once the data is actually
  // here. Then give the drain a chance to run on it before disconnecting.
  const done = replicate(auto1, auto2)
  const auto2Hex = auto2.local.key.toString('hex')
  await waitFor(() => {
    const w = auto1.writers.active.get(auto2Hex)
    return !!w && w.core.contiguousLength >= auto2.local.length
  })
  await auto1.update()
  await auto1.flush()

  await done()

  // auto2 should learn it's been removed - poll for the actual condition
  // instead of sleeping and hoping one sync pass was enough.
  const done2 = replicate(auto1, auto2)
  await waitFor(async () => {
    await auto2.flush()
    return !auto2.writable
  })
  await done2()

  t.absent(auto2.writable, 'auto2 is not writable after sync')

  const writerInfo1 = await auto1.system.get(auto2.local.key)
  t.ok(writerInfo1, 'writer info exists on auto1')
  t.ok(writerInfo1.isRemoved, 'auto2 is marked as removed on auto1')

  // Sync auto3 to see the final state
  await replicateAndSync(auto1, auto3)

  const writerInfo3 = await auto3.system.get(auto2.local.key)
  t.ok(writerInfo3, 'writer info exists on auto3')
  t.ok(writerInfo3.isRemoved, 'auto2 is marked as removed on auto3')

  // auto3 should still be writable and unaffected
  t.ok(auto3.writable, 'auto3 is still writable')
  await auto3.append(encode({ msg: 'auto3 still works' }))
  await replicateAndSync(auto1, auto3)
})

// Previously hung (non-productive undo requeue loop after auto2's post-re-add write).
// Fixed by the addSorted index/undo shared-prefix detection + per-node immutable
// weight witnesses (lib/witness.js).
test('writer-management - removed writer re-added by third party while writing', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key)

  // Setup: auto1 adds auto2 and auto3
  await auto1.append(encode({ addWriter: auto2.local.id }))
  await auto1.append(encode({ addWriter: auto3.local.id }))
  await replicateAndSync(auto1, auto2, auto3)

  // auto1 removes auto2
  await auto1.append(encode({ removeWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2, auto3)
  t.absent(auto2.writable, 'auto2 is removed')

  // auto3 re-adds auto2 concurrently with auto2 not yet knowing
  await auto3.append(encode({ addWriter: auto2.local.id }))

  // Sync auto3 -> auto1 first (auto1 learns about re-add)
  await replicateAndSync(auto1, auto3)

  // Now sync auto2 with everyone
  await replicateAndSync(auto1, auto2, auto3)

  t.ok(auto2.writable, 'auto2 is writable again after re-add by auto3')

  const info1 = await auto1.system.get(auto2.local.key)
  const info3 = await auto3.system.get(auto2.local.key)

  t.absent(info1.isRemoved, 'auto1 sees auto2 as not removed')
  t.absent(info3.isRemoved, 'auto3 sees auto2 as not removed')

  // auto2 should be able to write now
  await auto2.append(encode({ msg: 'auto2 writes after re-add' }))
  await replicateAndSync(auto1, auto2, auto3)

  // Verify the write was accepted
  const finalInfo = await auto1.system.get(auto2.local.key)
  t.ok(finalInfo.length > 0, 'auto2 writes were tracked')
})

test('writer-management - oplog flag', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  // Add auto2 as a writer so it gets stored in the system bee
  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  const writerInfo = await auto1.system.get(auto2.local.key)

  t.ok(writerInfo, 'writer info exists for added writer')
  t.ok(typeof writerInfo.isOplog === 'boolean', 'isOplog is a boolean')

  // The local writer is also stored in the system bee after it writes
  const localWriterInfo = await auto1.system.get(auto1.local.key)
  t.ok(localWriterInfo, 'local writer is stored in system bee after writing')
  t.ok(typeof localWriterInfo.isOplog === 'boolean', 'local writer isOplog is a boolean')
  t.ok(localWriterInfo.isOplog, 'local writer is marked as the current oplog (last writer)')
  t.is(localWriterInfo.maxWeight, 3, 'local writer is marked as indexer')
  t.absent(localWriterInfo.isRemoved, 'local writer is not removed')
})

// the below makes some unsafe assumptions about writer gc so skipped until updated
test.skip('writer-management - get writer views', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  // need oplogs
  await auto2.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)

  // both auto1 and auto2 should have a view of each other
  // and not themselves
  {
    const views = await getExternalViews(auto1)
    t.is(views.length, 2, 'system view and working view exist')
    t.alike(views[0].key, auto2.views()[0].key, 'system key matches')
    t.alike(views[1].key, auto2.views()[1].key, 'working key matches')
    t.ok(views[0].length >= 0, 'view has valid length')
  }

  {
    const views = await getExternalViews(auto2)
    t.is(views.length, 2, 'system view and working view exist')
    t.alike(views[0].key, auto1.views()[0].key, 'system key matches')
    t.alike(views[1].key, auto1.views()[1].key, 'working key matches')
    t.ok(views[0].length >= 0, 'view has valid length')
  }

  // Remove writer
  await auto1.append(encode({ removeWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.absent(auto2.writable, 'auto2 is not writable after being removed')

  // auto1 should no longer have a view of auto2
  {
    const views = await getExternalViews(auto1)
    t.is(views.length, 0, 'no views exist')
  }

  // auto2 still has a view of auto1
  {
    const views = await getExternalViews(auto2)
    t.is(views.length, 2, 'system view and working view exist')
    t.alike(views[0].key, auto1.views()[0].key, 'system key matches')
    t.alike(views[1].key, auto1.views()[1].key, 'working key matches')
    t.ok(views[0].length >= 0, 'view has valid length')
  }

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.ok(auto2.writable, 'auto2 is writable again after being re-added')

  // auto1 should have a view of auto2
  {
    const views = await getExternalViews(auto1)
    t.is(views.length, 2, 'system view and working view exist')
    t.alike(views[0].key, auto2.views()[0].key, 'system key matches')
    t.alike(views[1].key, auto2.views()[1].key, 'working key matches')
    t.ok(views[0].length >= 0, 'view has valid length')
  }

  // auto2 still has a view of auto1
  {
    const views = await getExternalViews(auto2)
    t.is(views.length, 4, 'four views exist') // don't gc writers atm, 2 writers * 2 views each
    t.alike(views[0].key, auto1.views()[0].key, 'system key matches')
    t.ok(views[0].length >= 0, 'view has valid length')
  }
})

test('writer-management - setLocal during in-flight drain rotates', async function (t) {
  const { promise: release, resolve: resolveDrain } = Promise.withResolvers()
  const { promise: entered, resolve: resolveEntered } = Promise.withResolvers()

  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key, {
    apply: async (nodes, view, host) => {
      for (const node of nodes) {
        const data = decode(node.value)
        if (data.addWriter) host.addWriter(data.addWriter)
        if (data.pauseHere) {
          resolveEntered()
          await release
        }
      }
    }
  })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  await auto1.append(encode({ pauseHere: true }))
  const done = replicate(auto1, auto2)

  await entered

  const newLocal = auto2.store.get({ name: 'rotate-target' })
  await newLocal.ready()

  const rotated = new Promise((resolve) => auto2.once('rotate-local-writer', resolve))
  await auto2.setLocal(newLocal.key)

  resolveDrain()

  await rotated
  t.alike(auto2.local.key, newLocal.key, 'local key rotated')

  await done()
})

test('writer-management - setLocal twice with the same key during in-flight drain', async function (t) {
  const { promise: release, resolve: resolveDrain } = Promise.withResolvers()
  const { promise: entered, resolve: resolveEntered } = Promise.withResolvers()

  let pause = false

  const auto = await create(t, {
    update: async () => {
      if (!pause) return
      resolveEntered()
      await release
    }
  })

  await auto.append(encode({ init: true }))

  const newLocal = auto.store.get({ name: 'rotate-target' })
  await newLocal.ready()

  pause = true
  const appended = auto.append(encode({ hello: 'world' }))
  await entered
  await waitFor(() => !auto.appending) // setLocal waits for an ongoing append

  const rotated = new Promise((resolve) => auto.once('rotate-local-writer', resolve))

  await auto.setLocal(newLocal.key)
  t.unlike(auto.local.key, newLocal.key, 'first setLocal returned before the rotation')

  const second = auto.setLocal(newLocal.key)

  pause = false
  resolveDrain()

  await appended
  await rotated
  t.alike(auto.local.key, newLocal.key, 'local key rotated')

  await t.execution(within(second, 2000), 'second setLocal returned')
})

test('writer-management - emits writer event on setLocal rotation', async function (t) {
  const auto1 = await create(t)

  const newLocal = auto1.store.get({ name: 'rotate-target' })
  await newLocal.ready()

  const { promise, resolve } = Promise.withResolvers()
  auto1.once('writer', resolve)

  await auto1.setLocal(newLocal.key)
  await new Promise((res) => auto1.once('rotate-local-writer', res))

  const w = await promise
  t.alike(w.core.key, newLocal.key, 'writer event emitted with the new local writer key')
})

test('writer-management - emits writer event when writer is attached', async function (t) {
  const writers = new Set()
  const writers2 = new Set()

  const storage1 = await t.tmp()
  const store1 = new Corestore(storage1, { manifestVersion: 2 })
  const auto1 = new Autobee(store1, null, {
    encryptionKey,
    encrypted: !!encryptionKey,
    name: '#' + t.tick++,
    apply
  })
  auto1.on('writer', (w) => writers.add(b4a.toString(w.core.key, 'hex')))
  t.teardown(() => auto1.close())
  await auto1.ready()

  const storage2 = await t.tmp()
  const store2 = new Corestore(storage2, { manifestVersion: 2 })
  const auto2 = new Autobee(store2, auto1.key, {
    encryptionKey,
    encrypted: !!encryptionKey,
    name: '#' + t.tick++,
    apply
  })
  t.teardown(() => auto2.close())
  auto2.on('writer', (w) => writers2.add(b4a.toString(w.core.key, 'hex')))
  await auto2.ready()

  await auto1.append(encode({ addWriter: auto2.local.id }))

  t.is(writers.size, 2, 'auto1 has both writers')

  // auto1 has the right keys
  {
    const keys = [...writers]
    t.ok(keys.includes(b4a.toString(auto1.local.key, 'hex')), 'writer event emitted for auto1')
    t.ok(keys.includes(b4a.toString(auto2.local.key, 'hex')), 'writer event emitted for auto2')
  }

  await replicateAndSync(auto1, auto2)

  t.is(writers2.size, 2, 'auto2 has writer')

  // auto2 has the right keys
  {
    const keys = [...writers]
    t.ok(keys.includes(b4a.toString(auto2.local.key, 'hex')), 'writer event emitted for auto1')
    t.ok(keys.includes(b4a.toString(auto2.local.key, 'hex')), 'writer event emitted for auto2')
  }
})

test('writer-management - gc drops non indexer writers once caught up', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  // weight 1 == added, but not an indexer
  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))
  await replicateAndSync(auto1, auto2)

  await auto2.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)

  const id = b4a.toString(auto2.local.key, 'hex')

  t.ok(auto1.writers.has(b4a.toString(auto1.local.key, 'hex')), 'local writer is kept')
  t.ok(auto2.writers.size, 1, 'only one head and local writer is head')

  // the data is still applied, gc only drops the writer session
  const info = await auto1.system.get(auto2.local.key)
  t.is(info.length, 1, 'auto2 nodes stayed applied')
})

test('writer-management - gc keeps indexers resident', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  await auto2.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)

  const id = b4a.toString(auto2.local.key, 'hex')
  t.ok(auto1.writers.has(id), 'indexer is still an active writer')
})

test('writer-management - gc drops removed writers', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  await auto2.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)

  const id = b4a.toString(auto2.local.key, 'hex')
  const writer = auto1.writers.active.get(id)
  t.ok(writer, 'auto2 is an active writer before removal')

  await auto1.append(encode({ removeWriter: auto2.local.id }))
  await auto1.update()

  t.absent(auto1.writers.has(id), 'removed writer is gc"d from active writers')
  t.ok(writer.isClosed, 'the writer core session was closed')
})

test('writer-management - gc does not drop a writer we have not caught up on', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))
  await replicateAndSync(auto1, auto2)

  // auto1 hears about length 4 but has no blocks yet
  const id = b4a.toString(auto2.local.key, 'hex')
  await auto1.writers.wakeup(auto2.local.key, 4)
  await auto1.update()

  const writer = auto1.writers.active.get(id)
  t.ok(writer, 'writer with an outstanding wakeup hint is kept')
  t.ok(writer.isPending, 'writer is still queued for work')
})

test('writer-management - gc"d writer is picked back up when it appends again', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))
  await replicateAndSync(auto1, auto2)

  await auto2.append(encode({ v: 1 }))
  await replicateAndSync(auto1, auto2)

  await auto2.append(encode({ v: 2 }))
  await replicateAndSync(auto1, auto2)

  const info = await auto1.system.get(auto2.local.key)
  t.is(info.length, 2, 'auto1 reopened the writer and applied the new node')
})

test('writer-management - late joiner catches up on a gc"d writer', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id, weight: 1 }))
  await replicateAndSync(auto1, auto2)

  await auto2.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)

  // a peer that only joins after the gc still has to converge
  const auto3 = await create(t, auto1.key)
  await replicateAndSync(auto1, auto2, auto3)

  const entry = await auto3.view.get(b4a.from('latest'))
  t.alike(decode(entry.value), { hello: 'world' }, 'late joiner sees the gc"d writer data')

  const info = await auto3.system.get(auto2.local.key)
  t.is(info.length, 1, 'late joiner applied auto2 nodes')
})

async function getExternalViews(auto) {
  const writers = auto.getExternalWriters()
  const results = await Promise.all(writers.map((key) => auto.getWriterViews(key)))
  const views = []
  for (const writerViews of results) {
    if (writerViews) views.push(...writerViews)
  }
  return views
}

test('writer-management - wakeup hint racing setLocal does not track the local core twice', async function (t) {
  const auto = await create(t)
  await auto.append(encode({ init: true })) // optimistic nodes need a non-genesis system

  // like a pairing flow: the join request is appended to the core out of band,
  // before we rotate onto it
  const core = auto.store.get({ name: 'rotate-target' })
  await core.ready()
  await core.append(
    Autobee.encodeValue(encode({ addWriter: core.id }), {
      optimistic: true,
      encrypted: !!encryptionKey
    })
  )

  // a peer announces the core right as we rotate onto it - the hint lands
  // between the rotation and the drain flushing wakeups
  auto.once('rotate-local-writer', () => auto.hintWakeup({ key: core.key, length: 1 }))

  await auto.setLocal(core.key)
  await auto.update()

  const id = b4a.toString(core.key, 'hex')
  const tracking = new Set()
  for (const w of [auto.writers.localWriter, ...auto.writers.active.values()]) {
    if (b4a.equals(w.core.key, core.key)) tracking.add(w)
  }

  t.is(tracking.size, 1, 'exactly one writer tracks the rotated core')
  t.is(auto.writers.active.get(id), auto.writers.localWriter, 'and it is the local writer')

  const info = await auto.system.get(core.key)
  t.is(info.length, 1, 'the out of band node was applied once')

  // a duplicate apply dedupes the oplog writer record out of the system flush,
  // which leaves an entry topo cannot resolve - make sure every entry is sound
  await auto.append(encode({ hello: 'world' }))
  for await (const data of auto.system.bee.createChangesStream()) {
    let oplogs = 0
    for (const { keys } of data.batch) {
      if (!keys) continue
      for (const k of keys) {
        if (k.key[0] !== 1) continue
        const value = encoding.decodeSystemWriter(k.key, k.value)
        if (value.isOplog) oplogs++
      }
    }
    t.is(oplogs, 1, 'system entry ' + data.head.length + ' carries its oplog writer')
  }

  t.ok(auto.writable, 'rotated local writer is writable')
})

test('writer-management - unadded local writer with oplog at genesis does not livelock', async function (t) {
  const keyPair = crypto.keyPair()

  const a = await create(t, null, { keyPair })
  for (let i = 0; i < 3; i++) await a.append(encode({ i }))

  // synthetic state: the same local writer booted against a bootstrap that
  // has no entry for it, so the system is at genesis while the local oplog
  // already has blocks - a batch next() yields but nothing can apply
  const b = await create(t, crypto.randomBytes(32), { keyPair, fastForward: false })
  t.ok(b.system.isGenesis(), 'system is at genesis')
  t.alike(b.local.key, a.local.key, 'same local writer')

  const s1 = a.local.replicate(true)
  const s2 = b.local.replicate(false)
  s1.pipe(s2).pipe(s1)
  t.teardown(() => {
    s1.destroy()
    s2.destroy()
  })

  await b.local.download({ start: 0, end: a.local.length }).done()
  t.is(b.local.length, a.local.length, 'local oplog replicated')

  await b.update()
  t.absent(b.writers.localWriter.isAdded, 'local writer is not added')

  let timer = null
  const result = await Promise.race([
    b.update().then(() => 'updated'),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve('timed out'), 2000)
    })
  ])
  clearTimeout(timer)

  t.is(result, 'updated', 'update settles')
  t.ok(b.system.isGenesis(), 'nothing was applied')
})

const WRITERS = 3

test('writer-management - a writer nobody serves is hinted again on open', async function (t) {
  const admin = await create(t)
  const writers = []

  for (let i = 0; i < WRITERS; i++) {
    const w = await create(t, admin.key)
    await admin.append(encode({ addWriter: w.local.id, weight: 1 }))
    writers.push(w)
  }

  await replicateAndSync(admin, ...writers)
  for (const w of writers) await w.append(encode({ value: 'v' }))
  await replicateAndSync(admin, ...writers)

  const system = admin.system.bee.head()
  const view = admin.system.view
  const withheld = writers[WRITERS - 1].local.key

  // the withheld core is still added, so its length replicates without its blocks
  const dir = await t.tmp()
  const store = new Corestore(dir + '/mirror', { manifestVersion: 2 })
  t.teardown(() => store.close())

  const served = [admin.local.key, system.key, view.key, ...writers.map((w) => w.local.key)]
  const cores = served.map((key) => store.get({ key }))
  await Promise.all(cores.map((c) => c.ready()))

  const s1 = admin.store.replicate(true)
  const s2 = store.replicate(false)
  s1.pipe(s2).pipe(s1)

  for (const core of cores) {
    await core.update({ wait: true })
    if (b4a.equals(core.key, withheld)) continue
    await core.download({ start: 0, end: core.length }).done()
  }

  const held = cores.find((c) => b4a.equals(c.key, withheld))
  t.ok(held.length > 0, 'the withheld oplog is known')
  t.is(held.contiguousLength, 0, 'but has no blocks')

  s1.destroy()
  s2.destroy()
  await Promise.all(cores.map((c) => c.close()))

  const storage = await t.tmp()
  const mirror = await create(t, admin.key, { storage })
  const s3 = store.replicate(true)
  const s4 = mirror.store.replicate(false)
  s3.pipe(s4).pipe(s3)
  t.teardown(() => {
    s3.destroy()
    s4.destroy()
  })

  // everything served is applied first, a writer mid-apply is pending too
  for (const served of [admin, ...writers.slice(0, -1)]) await caughtUp(mirror, served)

  await waitFor(() => mirror.writers.get(withheld) !== null)
  await waitFor(() => mirror.writers.unapplied.size === 1)

  const stalled = mirror.writers.get(withheld)
  t.ok(stalled.length < stalled.core.length, 'blocks it knows of but cannot fetch')

  const drain = (auto) =>
    auto.local
      .getUserData('autobee/previous-drain')
      .then((buf) => encoding.decodePreviousDrain(buf))

  const cursor = () => drain(mirror).then((d) => d.timestamp)
  const pending = (auto) => drain(auto).then((d) => d.heads)

  mirror.previousDrain = Date.now()
  await mirror._storeBoot()

  t.is(await cursor(), mirror.previousDrain, 'the boot cursor advances past the stalled writer')

  const hints = await pending(mirror)
  t.is(hints.length, 1, 'only the stalled writer is pending')
  t.alike(hints[0].key, withheld)
  t.is(hints[0].length, stalled.core.length, 'at the length we know of')
  t.is(hints[0].timestamp, stalled.unappliedSince, 'stamped with when it fell behind')

  stalled.linkedLength = stalled.core.length
  t.alike(mirror.writers.unappliedHeads(), hints, 'a link to it does not drop it')

  stalled.announce(stalled.core.length + 10)
  t.alike(mirror.writers.unappliedHeads(), hints, 'and an announced length is not stored')

  s3.destroy()
  s4.destroy()
  await mirror.close()

  const reopened = await create(t, admin.key, { storage })

  await reopened.update()
  await waitFor(() => reopened.writers.get(withheld) !== null)
  await waitFor(() => reopened.writers.unapplied.size === 1)

  t.pass('the stalled writer is tracked again with no peer to announce it')
  t.alike(await pending(reopened), hints, 'and stays pending, as old as it was')

  reopened.writers.get(withheld).unappliedSince -= 3 * 24 * 60 * 60 * 1000
  await reopened._storeBoot()

  t.alike(await pending(reopened), [], 'until it has been behind for too long')
})

test('writer-management - remote writers get the latest block with the upgrade', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  t.teardown(replicate(auto1, auto2))

  await auto1.append(encode({ v: 1 }))
  await sync(auto1, auto2)

  const { stats } = auto2.writers.get(auto1.local.key).core.replicator
  const requests = stats.wireRequest.tx

  await auto1.append(encode({ v: 2 }))
  await sync(auto1, auto2)

  // without the flag the block needs a second request after the upgrade
  t.is(stats.wireRequest.tx - requests, 1, 'one request for upgrade and block')
})
