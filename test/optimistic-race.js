const test = require('brittle')
const b4a = require('b4a')
const encoding = require('../lib/encoding.js')
const { create, replicate, replicateAndSync, sync, encode, decode, waitFor } = require('./helpers')

test('optimistic - basic flow', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ hello: 'world' }))
  // the system must have a head before an unknown writer can emit optimistically
  await replicateAndSync(auto1, auto2)
  const batch = auto2.batch({ optimistic: true })
  await batch.append(encode({ test: 42, addWriter: auto2.local.id }))
  await batch.flush()

  const done = replicate(auto1, auto2)
  await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
  await sync(auto1, auto2)

  const writerInfo = await auto1.system.get(auto2.local.key)

  done()

  t.ok(writerInfo && writerInfo.length >= auto2.local.length, 'optimistic batch processed')
})

test('optimistic - unacked op from an unknown writer is consumed', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)
  await auto2.append(encode({ test: 42 }), { optimistic: true })

  const done = replicate(auto1, auto2)
  await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
  await sync(auto1, auto2)

  done()

  const info = await auto1.system.get(auto2.local.key)
  const latest = await auto1.bee.get(b4a.from('latest'))

  t.ok(info, 'writer has a system record')
  t.is(info.length, 1, 'record covers the op')
  t.ok(info.isRemoved, 'writer is recorded as removed')
  t.is(info.maxWeight, 0, 'writer was never granted')
  t.alike(decode(latest.value), { test: 42 }, 'apply ran and its effects were kept')
  t.absent(auto2.writable, 'writer is not writable')
})

test('optimistic - apply throwing on an optimistic op is fatal like any other node', async function (t) {
  async function apply(nodes, view, host) {
    for (const node of nodes) {
      const data = decode(node.value)
      if (data.boom) throw new Error('apply bug')
      const w = view.write()
      w.tryPut(b4a.from('latest'), node.value)
      await w.flush()
    }
  }

  // only the reader has the buggy apply, so the writer stays up to replicate
  const auto1 = await create(t, null, { apply })
  const auto2 = await create(t, auto1.key)

  const errors = []
  auto1.on('error', (err) => errors.push(err))

  await auto1.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)
  await auto2.append(encode({ boom: true }), { optimistic: true })

  const done = replicate(auto1, auto2)
  await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
  for (let i = 0; i < 50 && !auto1.closing; i++) {
    await auto1.update()
    await auto1.updated()
    await new Promise((resolve) => setTimeout(resolve, 20))
  }

  done()

  // apply is deterministic and total - a throw is a bug, not a decline, and
  // there is no rollback path for optimistic nodes
  t.ok(auto1.closing, 'a throwing apply closes the db')
  t.is(errors.length, 1, 'and surfaces the error')
  t.is(errors[0].message, 'apply bug')
})

test('optimistic - a plain follow-up from a consumed writer is refused and never applies', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)

  // the optimistic op never grants the writer, so the producer refuses a plain op
  await auto2.append(encode({ msg: 'optimistic' }), { optimistic: true })
  const length = auto2.local.length
  await t.exception(auto2.append(encode({ msg: 'plain' })), /Not writable/)
  t.is(auto2.local.length, length, 'the plain op was never written')

  // the optimistic op still applies and is recorded before any legacy block
  await replicateAndSync(auto1, auto2)
  const info = await auto1.system.get(auto2.local.key)
  t.alike(decode((await auto1.bee.get(b4a.from('latest'))).value), { msg: 'optimistic' })
  t.is(info.length, 1, 'only the optimistic op was recorded')
  t.ok(info.isRemoved, 'writer is recorded as removed')

  // a pre-scope-lock producer could still write it, so emulate that persisted follow-up
  const block = encoding.encodeValue(encode({ msg: 'plain' }))
  await auto2.local.append(block)
  t.is(auto2.local.length, length + 1, 'the legacy follow-up is on the writer core')

  const done = replicate(auto1, auto2)
  try {
    await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })

    // wait while connected until the peer actually has both blocks; sync()
    // cannot converge on a node that never applies
    await waitFor(() => {
      const w = auto1.writers.get(auto2.local.key)
      return !!w && w.core !== null && w.core.contiguousLength >= auto2.local.length
    })

    const writer = auto1.writers.get(auto2.local.key)
    const block = await writer.core.get(1, { wait: false })
    t.ok(block, 'the peer replicated both blocks')
    const plain = encoding.decodeOplog(block)

    // one drain may already have started before the block arrived: a second
    // update starts a fresh one with the block available, so the negative
    // assertion is made after the reader had a chance to refuse it
    await auto1.update()
    await auto1.update()
    await auto1.updated()

    const latest = decode((await auto1.bee.get(b4a.from('latest'))).value)
    t.is(writer.core.length, 2, 'the peer replicated both blocks')
    t.is(decode(plain.value).msg, 'plain', 'the persisted plain follow-up was seen')
    t.is(latest.msg, 'optimistic', 'but it was not applied')
    t.ok((await auto1.system.get(auto2.local.key)).isRemoved, 'the writer stays removed')
  } finally {
    await done()
  }
})

test('optimistic - replication does not resurrect a rejected optimistic value', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  // no system head yet: the unadded writer cannot emit an admissible node
  const batch = auto2.batch({ optimistic: true })
  await batch.append(encode({ msg: 'rejected' }))
  await t.exception(batch.flush(), /Batch flush failed/)
  t.is(auto2.local.length, 0, 'the failed flush persisted nothing')

  await auto1.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)
  t.is(auto2.local.length, 0, 'replication did not resurrect the rejected value')

  const retry = auto2.batch({ optimistic: true })
  const position = await retry.append(encode({ msg: 'retry' }))
  t.is(position, 1, 'the retry projects the next position')
  t.is(await retry.flush(), 1, 'the retry writes once')
  t.is(auto2.local.length, 1, 'only the retry persisted')

  const done = replicate(auto1, auto2)
  await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
  await sync(auto1, auto2)
  done()

  const info = await auto1.system.get(auto2.local.key)
  t.is(info.length, 1, 'the host recorded only the retry')
})

test('optimistic - a grant does not resurrect a rejected value when optimism is disabled', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key, { optimistic: false })

  await auto1.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)

  await t.exception(
    auto2.append(encode({ msg: 'rejected' }), { optimistic: true }),
    /Batch flush failed/
  )
  t.is(auto2.local.length, 0, 'the failed append persisted nothing')

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.ok(auto2.writable, 'the writer is granted')
  t.is(auto2.local.length, 0, 'the grant did not resurrect the rejected value')

  await auto2.append(encode({ msg: 'retry' }))
  t.is(auto2.local.length, 1, 'the retry persists exactly once')
})

test('optimistic - acked but never added writer is recorded as removed', async function (t) {
  async function apply(nodes, view, host) {
    for (const node of nodes) {
      const data = decode(node.value)
      if (data.ack) host.ackWriter(node.key)
      const w = view.write()
      w.tryPut(b4a.from('latest'), node.value)
      await w.flush()
    }
  }

  const auto1 = await create(t, null, { apply })
  const auto2 = await create(t, auto1.key, { apply })

  await auto1.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)
  await auto2.append(encode({ msg: 'acked', ack: true }), { optimistic: true })

  const done = replicate(auto1, auto2)
  await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
  await sync(auto1, auto2)

  const info = await auto1.system.get(auto2.local.key)
  t.ok(info, 'acked writer has a record')
  t.is(info.length, 1, 'record covers the acked op')
  t.ok(info.isRemoved, 'acked writer is recorded as removed')
  t.is(info.maxWeight, 0, 'acked writer was never granted')
  t.alike(decode((await auto1.bee.get(b4a.from('latest'))).value), { msg: 'acked', ack: true })
  t.absent(auto2.writable, 'acked writer is not writable')

  // a later op that is not acked is consumed all the same
  await auto2.append(encode({ msg: 'unacked' }), { optimistic: true })
  await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
  await sync(auto1, auto2)

  done()

  t.alike(decode((await auto1.bee.get(b4a.from('latest'))).value), { msg: 'unacked' })
  t.is((await auto1.system.get(auto2.local.key)).length, 2, 'unacked op recorded')
  t.absent(auto2.writable, 'still not writable')
})

test('optimistic - acked writer can keep sending acked ops', async function (t) {
  async function apply(nodes, view, host) {
    for (const node of nodes) {
      const data = decode(node.value)
      if (data.ack) host.ackWriter(node.key)
      const w = view.write()
      w.tryPut(b4a.from('latest'), node.value)
      await w.flush()
    }
  }

  const auto1 = await create(t, null, { apply })
  const auto2 = await create(t, auto1.key, { apply })

  await auto1.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)
  await auto2.append(encode({ msg: 'first', ack: true }), { optimistic: true })

  const done = replicate(auto1, auto2)
  await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
  await sync(auto1, auto2)

  t.ok((await auto1.system.get(auto2.local.key)).isRemoved, 'acked writer is recorded as removed')

  // same core, later on: another acked op is applied too
  await auto2.append(encode({ msg: 'second', ack: true }), { optimistic: true })
  await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
  await sync(auto1, auto2)

  const info = await auto1.system.get(auto2.local.key)
  t.is(info.length, 2, 'record covers the second op')
  t.ok(info.isRemoved, 'still not a writer')
  t.absent(auto2.writable, 'still not writable')
  t.alike(decode((await auto1.bee.get(b4a.from('latest'))).value), { msg: 'second', ack: true })

  // and an unacked one is consumed too, the ack makes no difference
  await auto2.append(encode({ msg: 'unacked' }), { optimistic: true })
  await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
  await sync(auto1, auto2)

  done()

  t.alike(decode((await auto1.bee.get(b4a.from('latest'))).value), { msg: 'unacked' })
  t.is((await auto1.system.get(auto2.local.key)).length, 3, 'unacked op recorded')
  t.absent(auto2.writable, 'still not writable')
})

test('optimistic - removed writer can re-add itself optimistically', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.ok(auto2.writable, 'auto2 is writable')

  await auto1.append(encode({ removeWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)
  t.absent(auto2.writable, 'auto2 was removed')

  // an optimistic op from the removed writer that re-adds it is accepted
  await auto2.append(encode({ msg: 'back', addWriter: auto2.local.id }), { optimistic: true })
  const done = replicate(auto1, auto2)
  await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
  await sync(auto1, auto2)

  done()

  const info = await auto1.system.get(auto2.local.key)
  t.absent(info.isRemoved, 'writer is added again')
  t.ok(auto2.writable, 'auto2 is writable again')
  t.alike(decode((await auto1.bee.get(b4a.from('latest'))).value), {
    msg: 'back',
    addWriter: auto2.local.id
  })
})

test('optimistic - stability test (multiple iterations)', async function (t) {
  t.timeout(60000)

  const iterations = 6

  for (let i = 0; i < iterations; i++) {
    const auto1 = await create(t)
    const auto2 = await create(t, auto1.key)

    await auto1.append(encode({ hello: 'world' }))
    await replicateAndSync(auto1, auto2)
    await auto2.append(encode({ test: i, addWriter: auto2.local.id }), { optimistic: true })

    const done = replicate(auto1, auto2)
    await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
    await sync(auto1, auto2)

    const writerInfo = await auto1.system.get(auto2.local.key)

    t.ok(writerInfo && writerInfo.length >= auto2.local.length, `iteration ${i}: batch processed`)

    done()
    await auto1.close()
    await auto2.close()
  }
})

test('optimistic - concurrent writers', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)
  const auto3 = await create(t, auto1.key)

  await auto1.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2, auto3)

  await Promise.all([
    auto2.append(encode({ test: 2, addWriter: auto2.local.id }), { optimistic: true }),
    auto3.append(encode({ test: 3, addWriter: auto3.local.id }), { optimistic: true })
  ])

  const done1 = replicate(auto1, auto2)
  const done2 = replicate(auto1, auto3)

  await Promise.all([
    auto1.wakeup({ key: auto2.local.key, length: auto2.local.length }),
    auto1.wakeup({ key: auto3.local.key, length: auto3.local.length })
  ])

  await sync(auto1, auto2)
  await sync(auto1, auto3)

  const writer2 = await auto1.system.get(auto2.local.key)
  const writer3 = await auto1.system.get(auto3.local.key)

  done1()
  done2()

  t.ok(writer2 && writer2.length >= auto2.local.length, 'writer2 processed')
  t.ok(writer3 && writer3.length >= auto3.local.length, 'writer3 processed')
})

test('optimistic - multiple batches from one writer', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key)

  await auto1.append(encode({ hello: 'world' }))
  await replicateAndSync(auto1, auto2)

  // Multiple optimistic appends
  for (let i = 0; i < 10; i++) {
    await auto2.append(encode({ batch: i, addWriter: auto2.local.id }), { optimistic: true })
  }

  const done = replicate(auto1, auto2)
  await auto1.wakeup({ key: auto2.local.key, length: auto2.local.length })
  await sync(auto1, auto2)

  const writerInfo = await auto1.system.get(auto2.local.key)

  done()

  t.is(writerInfo.length, 10, 'all 10 batches processed')
})

test('optimistic - a joiner announces its own claim, unaided', async function (t) {
  const host = await create(t)
  await host.append(encode({ hello: 'world' }))

  const joiner = await create(t, host.key)

  const done = replicate(host, joiner)

  await sync(host, joiner)

  await joiner.append(encode({ addWriter: joiner.local.id }), { optimistic: true })
  await sync(host, joiner)

  const info = await host.system.get(joiner.local.key)

  done()

  t.ok(
    info && info.length >= joiner.local.length,
    'the host admitted a joiner it was never told about'
  )
})

test('optimistic - join, then shutdown, then activity from idle', async function (t) {
  const a = await t.tmp()
  const b = await t.tmp()

  let host = await create(t, null, { storage: a })
  await host.append(encode({ hello: 'world' }))

  let joiner = await create(t, host.key, { storage: b })

  let done = replicate(host, joiner)

  await sync(host, joiner)

  await joiner.append(encode({ addWriter: joiner.local.id }), { optimistic: true })
  await sync(host, joiner)

  const info = await host.system.get(joiner.local.key)

  await done()

  await joiner.append(encode({ hello: 'world' }))
  await joiner.append(encode({ hello: 'world' }))
  await joiner.append(encode({ hello: 'world' }))

  await joiner.close()
  await host.close()

  host = await create(t, null, { storage: a })
  joiner = await create(t, host.key, { storage: b })

  done = replicate(host, joiner)

  await sync(host, joiner)

  for await (const info of host.system.list()) {
    const other = await joiner.system.get(info.key)
    t.alike(info, other)
  }

  for await (const info of joiner.system.list()) {
    const other = await host.system.get(info.key)
    t.alike(info, other)
  }
})
