const test = require('brittle')
const b4a = require('b4a')
const encoding = require('../lib/encoding.js')
const {
  create,
  replicate,
  replicateAndSync,
  encode,
  decode,
  apply,
  same,
  waitFor,
  within
} = require('./helpers')

test('pause - replay stops before the next batch and keeps the undone suffix', async function (t) {
  const admin = await create(t)
  const a = await create(t, admin.key)
  const b = await create(t, admin.key)
  const c = await create(t, admin.key)

  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let armed = false
  let held = false
  const replayed = []

  const bee = await create(t, admin.key, {
    apply: async function (nodes, view, host) {
      if (armed) {
        const msg = decode(nodes[0].value).msg
        replayed.push(msg)
        if (!held) {
          held = true
          entered.resolve()
          await release.promise
        }
      }
      return apply(nodes, view, host)
    }
  })

  try {
    await admin.append(encode({ msg: 'initial' }))
    await admin.append(encode({ addWriter: a.local.id, weight: 2 }))
    await admin.append(encode({ addWriter: b.local.id, weight: 1 }))
    await admin.append(encode({ addWriter: c.local.id, weight: 3 }))
    await admin.append(encode({ addWriter: bee.local.id, weight: 1 }))
    await replicateAndSync(admin, a, b, c, bee)

    t.ok(bee.writable, 'bee is writable')

    await a.append(encode({ msg: 'A' }))
    await b.append(encode({ msg: 'B' }))

    // c sees B but not A, so its higher-weight C links B only
    await replicateAndSync(b, c)
    await c.append(encode({ msg: 'C' }))

    // bee applies A then B before C arrives, so C rewinds the tip to B, C, A
    await replicateAndSync(a, bee)
    await replicateAndSync(b, bee)

    armed = true
    const done = replicate(c, bee)
    t.teardown(done)
    await within(entered.promise)

    let pauseSettled = false
    const paused = bee.pause().then(function () {
      pauseSettled = true
    })
    await new Promise(setImmediate)
    t.absent(pauseSettled, 'pause waits for the held batch')

    release.resolve()
    await within(paused)

    t.alike(replayed, ['B'], 'pause stopped before the next replayed batch')
    t.is(bee.stats.undos, 1, 'the fixture rewound the applied tip')

    const applies = bee.stats.applies
    await bee.update()
    t.alike(replayed, ['B'], 'update does not admit replay while paused')
    t.is(bee.stats.applies, applies, 'no apply ran while paused')
    t.is(bee.stats.undos, 1, 'no undo ran while paused')

    await within(bee.resume())
    t.alike(replayed, ['B', 'C', 'A'], 'the undone suffix replays after resume')

    await replicateAndSync(bee, c)
    t.ok(await same(bee, c), 'the replayed state converges')
  } finally {
    release.resolve()
  }
})

test('pause - a queued append waits for resume and settles', async function (t) {
  const { bee, firstAppend, secondValue, secondAppend, isSecondSettled, release } =
    await heldAppendQueue(t)

  try {
    t.ok(queued(bee, secondValue), 'second append was actually enqueued')
    await pauseHeld(bee, release)

    t.is(bee.local.length, 1, 'the applied prefix was flushed')
    t.absent(isSecondSettled(), 'the unapplied append is still pending')

    await bee.update()
    t.is(bee.local.length, 1, 'update does not apply while paused')
    t.absent(isSecondSettled(), 'the queued append stays pending')

    await within(bee.resume())
    await within(firstAppend)
    await within(secondAppend)
    t.is(bee.local.length, 2, 'both appends settle after resume')
  } finally {
    release.resolve()
  }
})

test('pause - close rejects a queued append without resume', async function (t) {
  const { bee, firstAppend, secondAppend, release } = await heldAppendQueue(t)

  try {
    await pauseHeld(bee, release)
    await within(firstAppend)

    t.is(bee.local.length, 1, 'the applied prefix was flushed')

    const closed = bee.close()
    await t.exception(within(secondAppend), /closed/i)
    await within(closed)
  } finally {
    release.resolve()
  }
})

test('pause - a due ack waits for resume', async function (t) {
  const auto1 = await create(t)
  const auto2 = await create(t, auto1.key, {
    ackThreshold: 1,
    isTrusted: (key) => !b4a.equals(key, auto1.local.key)
  })

  await auto1.append(encode({ addWriter: auto2.local.id }))
  await replicateAndSync(auto1, auto2)

  await auto2.append(encode({ msg: 'hello' }))
  await replicateAndSync(auto1, auto2)

  await auto2.holdAcks()
  const length = auto2.local.length

  await auto1.append(encode({ msg: 'behind' }))
  await replicateAndSync(auto1, auto2)

  await auto2.pause()
  auto2.releaseAcks()
  await auto2.update()
  t.is(auto2.local.length, length, 'no ack while paused')

  await auto2.resume()
  await auto2.update()
  t.is(auto2.local.length, length + 1, 'the due ack lands after resume')
})

test('pause - trusted head fast-forwards while paused', async function (t) {
  const admin = await create(t)
  const source = await create(t, admin.key)
  const bee = await create(t, admin.key, { isTrusted: () => true })

  await admin.append(encode({ msg: 'initial', from: 'admin' }))
  await admin.append(encode({ addWriter: source.local.id }))
  await admin.append(encode({ addWriter: bee.local.id }))
  await replicateAndSync(admin, source, bee)

  t.ok(bee.writable, 'bee is writable')

  const FAR = 40
  for (let i = 0; i < FAR; i++) await source.append(encode({ msg: 'far', i }))

  t.is(bee.writers.get(source.local.key), null, 'the source writer is not open yet')

  await within(bee.pause())

  const before = bee.stats.fastForwards
  const applies = bee.stats.applies

  const done = replicate(source, bee)
  t.teardown(done)

  const moved = new Promise((resolve) => bee.once('move-to', resolve))
  await bee.wakeup({ key: source.local.key, length: source.local.length })
  await within(moved, 15000)

  t.ok(bee.stats.fastForwards > before, 'the hinted head landed while paused')
  t.is(bee.stats.applies, applies, 'no batch was applied while paused')
  await t.exception(
    bee.append(encode({ msg: 'rejected-early' })),
    /paused/i,
    'append rejects after landing while still paused'
  )

  await source.append(encode({ msg: 'tail', i: 0 }))
  await source.append(encode({ msg: 'tail', i: 1 }))
  await bee.wakeup({ key: source.local.key, length: source.local.length })
  await bee.update()
  t.is(bee.stats.applies, applies, 'a short tail does not apply while paused')

  const resumed = bee.resume()
  const repaused = bee.pause()
  await within(resumed)
  await within(repaused)

  await t.exception(
    bee.append(encode({ msg: 'rejected' })),
    /paused/i,
    'append rejects after re-pause wins'
  )

  await within(bee.resume())
  await t.execution(within(bee.append(encode({ msg: 'accepted' }))))
})

test('pause - racing append rejects without consuming an approval', async function (t) {
  const g = await create(t)
  const m = await create(t, g.key)
  const b = await create(t, g.key)

  await g.append(encode({ addWriter: m.local.id, weight: 2 }))
  await replicateAndSync(g, m, b)

  await m.append(encode({ addWriter: b.local.id, weight: 3 }))
  await replicateAndSync(g, m, b)

  const before = g.local.length
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let armed = true

  const listPending = g.system.listPendingPromotions.bind(g.system)
  g.system.listPendingPromotions = async function* (...args) {
    if (armed) {
      armed = false
      entered.resolve()
      await release.promise
    }
    yield* listPending(...args)
  }

  const write = g.append(encode({ msg: 'racing' })).then(
    () => null,
    (err) => err
  )

  try {
    await within(entered.promise)
    await within(g.pause())
    release.resolve()

    const err = await within(write)
    t.ok(err, 'the racing append was rejected')
    t.ok(/paused/i.test(err.message), 'rejected because paused')
    t.is(g.appending, false, 'the local writer is not appending after rejection')
  } finally {
    release.resolve()
    g.system.listPendingPromotions = listPending
  }

  t.is(g.local.length, before, 'the rejected append did not write')

  await within(g.resume())
  await g.update()
  t.is(g.local.length, before, 'resume did not write the rejected append')

  await t.execution(within(g.append(encode({ msg: 'valid' }))))
  t.is(g.local.length, before + 1, 'the next valid append lands')

  const node = encoding.decodeOplog(await g.local.get(before))
  const approval = node.approvals && node.approvals.find((a) => b4a.equals(a.key, b.local.key))
  t.ok(approval, 'the pending approval is still carried by the next append')
  t.is(approval && approval.weight, 3, 'at the requested weight')
})

test('pause - racing append keeps the pending mailbox publication', async function (t) {
  const mailbox = {
    algorithm: encoding.MailboxAlgorithm.SealedBox,
    publicKey: b4a.alloc(32, 1)
  }
  const a = await create(t, { apply, mailbox })

  const sent = []
  a.on('appending', (nodes) => sent.push(...nodes.map((n) => n.mailbox)))

  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const getMailbox = a.system.getMailbox.bind(a.system)
  let armed = true

  a.system.getMailbox = async function (...args) {
    if (armed) {
      armed = false
      entered.resolve()
      await release.promise
    }
    return getMailbox(...args)
  }

  const write = a.append(encode({ msg: 'racing' })).then(
    () => null,
    (err) => err
  )

  try {
    await within(entered.promise)
    await within(a.pause())
    release.resolve()

    const err = await within(write)
    t.ok(err && /paused/i.test(err.message), 'the racing append was rejected on pause')
    t.is(a.appending, false, 'the local writer is not appending after rejection')
  } finally {
    release.resolve()
    a.system.getMailbox = getMailbox
  }

  t.is(await a.system.getMailbox(a.local.key), null, 'no mailbox published yet')

  await within(a.resume())
  await t.execution(within(a.append(encode({ msg: 'accepted' }))))
  t.alike(sent, [mailbox], 'the next append carries the pending mailbox')
  t.alike(await a.system.getMailbox(a.local.key), mailbox, 'the mailbox lands after resume')
})

async function heldAppendQueue(t) {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let first = true

  const bee = await create(t, {
    apply: async function (nodes, view, host) {
      if (first) {
        first = false
        entered.resolve()
        await release.promise
      }
      return apply(nodes, view, host)
    }
  })

  const secondValue = encode({ msg: 'second' })
  let secondSettled = false

  try {
    const firstAppend = bee.append(encode({ msg: 'first' }))
    firstAppend.catch(() => {})
    await within(entered.promise)

    const secondAppend = bee.append(secondValue)
    secondAppend.catch(() => {})
    secondAppend.then(
      () => {
        secondSettled = true
      },
      () => {
        secondSettled = true
      }
    )

    await waitFor(() => queued(bee, secondValue))

    return {
      bee,
      firstAppend,
      secondValue,
      secondAppend,
      isSecondSettled: () => secondSettled,
      release
    }
  } catch (err) {
    release.resolve()
    throw err
  }
}

async function pauseHeld(bee, release) {
  const paused = bee.pause()
  await new Promise(setImmediate)
  release.resolve()
  await within(paused)
}

function queued(bee, value) {
  return bee.writers.localWriter.queue.some((node) => b4a.equals(node.value, value))
}
