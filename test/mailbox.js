const test = require('brittle')
const b4a = require('b4a')
const Autobee = require('../index.js')
const { create, replicateAndSync, encode, decode } = require('./helpers')

const { SealedBox } = Autobee.MailboxAlgorithm

function mailbox(n) {
  return { algorithm: SealedBox, publicKey: b4a.alloc(32, n) }
}

function toJSON(m) {
  return { algorithm: m.algorithm, publicKey: b4a.toString(m.publicKey, 'hex') }
}

async function apply(nodes, view, host) {
  for (const node of nodes) {
    const data = decode(node.value)

    if (data.addWriter) {
      const m = data.mailbox
      await host.addWriter(data.addWriter, {
        mailbox: m ? { algorithm: m.algorithm, publicKey: b4a.from(m.publicKey, 'hex') } : null
      })
    }

    if (data.removeWriter) await host.removeWriter(data.removeWriter)
  }
}

test('mailbox - addWriter with mailbox', async function (t) {
  const a = await create(t, { apply })
  const b = await create(t, a.key, { apply })

  await a.append(encode({ addWriter: b.local.id, mailbox: toJSON(mailbox(1)) }))
  await replicateAndSync(a, b)

  t.alike(await a.system.getMailbox(b.local.key), mailbox(1))
  t.alike(await b.system.getMailbox(b.local.key), mailbox(1))
  t.is(await a.system.getMailbox(a.local.key), null)

  const all = []
  for await (const m of a.system.listMailboxes()) all.push(m)
  t.alike(all, [{ key: b.local.key, ...mailbox(1) }])
})

test('mailbox - addWriter without mailbox keeps the existing one', async function (t) {
  const a = await create(t, { apply })
  const b = await create(t, a.key, { apply })

  await a.append(encode({ addWriter: b.local.id, mailbox: toJSON(mailbox(1)) }))
  await a.append(encode({ addWriter: b.local.id }))

  t.alike(await a.system.getMailbox(b.local.key), mailbox(1))
})

test('mailbox - re-adding the bootstrap writer sets its mailbox', async function (t) {
  const a = await create(t, { apply })

  await a.append(encode({ hello: true }))
  t.is(await a.system.getMailbox(a.local.key), null)

  await a.append(encode({ addWriter: a.local.id, mailbox: toJSON(mailbox(2)) }))
  t.alike(await a.system.getMailbox(a.local.key), mailbox(2))
})

test('mailbox - writer upserts its own', async function (t) {
  const a = await create(t, { apply })
  const b = await create(t, a.key, { apply })

  await a.append(encode({ addWriter: b.local.id, mailbox: toJSON(mailbox(1)) }))
  await replicateAndSync(a, b)

  await b.append(encode({ hello: true }), { mailbox: mailbox(2) })
  await replicateAndSync(a, b)

  t.alike(await a.system.getMailbox(b.local.key), mailbox(2))
  t.alike(await b.system.getMailbox(b.local.key), mailbox(2))

  await b.append(null, { mailbox: mailbox(3) })
  await replicateAndSync(a, b)

  t.alike(await a.system.getMailbox(b.local.key), mailbox(3))

  await a.append(encode({ addWriter: b.local.id, mailbox: toJSON(mailbox(4)) }))
  await replicateAndSync(a, b)

  t.alike(await b.system.getMailbox(b.local.key), mailbox(4), 'last one wins')
})

test('mailbox - same mailbox does not rewrite the entry', async function (t) {
  const a = await create(t, { apply })

  await a.append(null, { mailbox: mailbox(1) })
  const k = b4a.concat([b4a.from([6]), a.local.key])
  const before = await a.system.bee.get(k)

  await a.append(null, { mailbox: mailbox(1) })
  const after = await a.system.bee.get(k)

  t.is(after.seq, before.seq)
  t.alike(await a.system.getMailbox(a.local.key), mailbox(1))
})

test('mailbox - removeWriter deletes it', async function (t) {
  const a = await create(t, { apply })
  const b = await create(t, a.key, { apply })

  await a.append(encode({ addWriter: b.local.id, mailbox: toJSON(mailbox(1)) }))
  await a.append(encode({ removeWriter: b.local.id }))
  t.is(await a.system.getMailbox(b.local.key), null)

  await a.append(encode({ addWriter: b.local.id }))
  t.is(await a.system.getMailbox(b.local.key), null, 're-added without one')
})

test('mailbox - optimistic joiner', async function (t) {
  const a = await create(t, { apply })
  const b = await create(t, a.key, { apply })
  const c = await create(t, a.key, { apply })

  await a.append(encode({ hello: true }))
  await replicateAndSync(a, b, c)

  await b.append(encode({ addWriter: b.local.id }), { optimistic: true, mailbox: mailbox(1) })
  await c.append(encode({ hello: true }), { optimistic: true, mailbox: mailbox(2) })
  await replicateAndSync(a, b, c)

  t.alike(await a.system.getMailbox(b.local.key), mailbox(1), 'added by apply')
  t.is(await a.system.getMailbox(c.local.key), null, 'not added by apply')
})

test('mailbox - invalid', async function (t) {
  const a = await create(t, { apply })

  await t.exception(a.append(null, { mailbox: { algorithm: 0, publicKey: b4a.alloc(32) } }))
  await t.exception(a.append(null, { mailbox: { algorithm: SealedBox, publicKey: b4a.alloc(31) } }))

  t.absent(a.system.setMailbox(a.local.key, { algorithm: 2, publicKey: b4a.alloc(32) }))
  t.is(a.system.mailboxes.size, 0)
})
