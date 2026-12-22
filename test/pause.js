const test = require('brittle')
const {
  create,
  replicate,
  replicateAndSync,
  sync,
  encode,
  decode,
  apply,
  waitFor,
  within,
  moveTo
} = require('./helpers')

test('pause - holds replay after an interrupted undo until resume', async function (t) {
  const a = await create(t)
  const held = Promise.withResolvers()
  const gate = Promise.withResolvers()
  t.teardown(() => gate.resolve())
  const applied = []

  const b = await create(t, a.key, {
    async apply(nodes, view, host) {
      const data = nodes.map((node) => decode(node.value)).filter((v) => v.tip || v.remote)
      if (data.some((v) => v.remote)) {
        held.resolve()
        await gate.promise
      }
      await apply(nodes, view, host)
      applied.push(...data)
    }
  })

  await a.append(encode({ addWriter: b.local.id, weight: 1 }))
  await replicateAndSync(a, b)
  await b.append(encode({ tip: 1 }))
  await a.append(encode({ remote: 1 }))
  t.teardown(replicate(a, b))

  await within(held.promise)
  const paused = b.pause()
  t.is(b.pause(), paused, 'repeated pause shares the acknowledgement')
  const resumed = b.resume()
  const repaused = b.pause()
  await within(Promise.all([paused, resumed]))
  t.alike(applied, [{ tip: 1 }], 'the old pause settled without joining the blocked drain')

  repaused.then(() => applied.push('repaused'))
  gate.resolve()
  await within(repaused)
  t.alike(applied, [{ tip: 1 }, { remote: 1 }, 'repaused'], 'the new pause waited for the batch')

  b.resume()
  await within(b.pause())
  t.is(applied.length, 3, 'the local tip is still held after re-pause')

  b.resume()
  await within(sync(a, b))
  t.is(b.stats.undos, 1, 'the tip replayed without another undo')
  t.alike(applied, [{ tip: 1 }, { remote: 1 }, 'repaused', { tip: 1 }], 'the tip was replayed once')
})

test('pause - a resumed append is persisted', async function (t) {
  const opts = { storage: await t.tmp(), name: 'resumed' }
  const auto = await create(t, opts)

  await within(auto.pause())
  const pending = t.execution(auto.append(encode({ value: 'durable' })), 'the append fulfilled')
  await waitFor(() => auto.appending && auto.busy)
  t.is(auto.local.length, 0, 'the write stayed stalled while paused')

  const closed = new Promise((resolve) => auto.local.once('append', () => resolve(auto.close())))
  auto.resume()
  await within(pending)
  await within(closed)

  const reopened = await create(t, opts)
  t.is(reopened.local.length, 1, 'the resumed write was persisted')
})

test('pause - explicit move waits for resume and a pause during the landing waits', async function (t) {
  const a = await create(t)
  await a.append(encode({ value: 'a0' }))
  const older = { key: a.local.key, length: a.local.length }
  const olderHead = a.views()[2]
  await a.append(encode({ value: 'a1' }))

  let acknowledged = null
  const b = await create(t, a.key, {
    fastForward: false,
    update(view, changes) {
      const change = changes.get('view')
      if (change.incremental) return
      acknowledged = b.pause().then(() => b.stats.fastForwards)
    }
  })
  t.teardown(replicate(a, b))
  await within(sync(a, b))
  const latest = b.views()[2]

  await within(b.pause())
  const moved = moveTo(b, older)
  await waitFor(() => acknowledged !== null || b.writers.nextFastForward() !== null)

  await a.append(encode({ value: 'a2' }))
  const oplog = b.openCore(a.local.key)
  try {
    await within(oplog.ready())
    const block = await within(oplog.get(a.local.length - 1, { timeout: 4000 }))
    t.ok(block, 'replication continued while paused')
  } finally {
    await oplog.close()
  }
  t.is(acknowledged, null, 'replication did not land the move while paused')

  b.resume()
  await within(b.pause())
  t.alike(b.views()[2], latest, 'an immediate re-pause held the landing')

  b.resume()
  const { to } = await within(moved)
  t.alike(to, { key: olderHead.key, length: olderHead.length }, 'landed on the requested head')
  t.is(await within(acknowledged), 1, 'the pause acknowledged after the landing')
})

test('pause - close abandons a stalled append', async function (t) {
  const auto = await create(t)
  await within(auto.pause())
  const pending = t.exception(auto.append(encode('stalled')), /Autobee closed/, 'abandoned')
  await waitFor(() => auto.appending && auto._active)

  await within(auto.close())
  await within(pending)
})

test('pause - host.interrupt settles current and later pause calls', async function (t) {
  const held = Promise.withResolvers()
  const gate = Promise.withResolvers()
  t.teardown(() => gate.resolve())

  const auto = await create(t, {
    async apply(nodes, view, host) {
      held.resolve()
      await gate.promise
      host.interrupt()
    }
  })
  const interrupted = new Promise((resolve) => auto.once('interrupt', resolve))
  const pending = auto.append(encode({ value: 'held' }))
  await within(held.promise)
  const paused = auto.pause()
  gate.resolve()
  await t.execution(within(paused), 'current pause settles on interrupt')
  await within(interrupted)

  auto.resume()
  await t.execution(within(auto.pause()), 'later pause settles too')
  await within(pending)
})
