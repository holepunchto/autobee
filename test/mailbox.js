const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const Autobee = require('../index.js')
const encoding = require('../lib/encoding.js')
const { create: createAuto, replicateAndSync, encode, decode } = require('./helpers')

const { SealedBox } = Autobee.MailboxAlgorithm

function create(t, key, opts) {
  if (key && !b4a.isBuffer(key) && typeof key !== 'string') return create(t, null, key)
  return createAuto(t, key, { mailbox: false, ...opts })
}

function mailbox(n) {
  return { algorithm: SealedBox, publicKey: b4a.alloc(32, n) }
}

function toJSON(m) {
  return { algorithm: m.algorithm, publicKey: b4a.toString(m.publicKey, 'hex') }
}

function toMailbox(m) {
  return m ? { algorithm: m.algorithm, publicKey: b4a.from(m.publicKey, 'hex') } : null
}

async function apply(nodes, view, host) {
  for (const node of nodes) {
    const data = decode(node.value)

    if (data.addWriter) {
      await host.addWriter(data.addWriter, { mailbox: toMailbox(data.mailbox) })
    }

    if (data.removeWriter) await host.removeWriter(data.removeWriter)

    if (data.readd) {
      await host.removeWriter(data.readd)
      await host.addWriter(data.readd, { mailbox: toMailbox(data.mailbox) })
    }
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

  t.absent(a.system.putMailbox(a.local.key, { algorithm: 2, publicKey: b4a.alloc(32) }))
  t.is(a.system.mailboxes.updates.size, 0)
})

test('mailbox - buffer is a sealed box public key', async function (t) {
  const a = await create(t, { apply })

  await a.append(null, { mailbox: b4a.alloc(32, 5) })
  t.alike(await a.system.getMailbox(a.local.key), mailbox(5))
})

test('mailbox - constructor mailbox is sent once', async function (t) {
  const storage = await t.tmp()
  const a = await create(t, { apply, storage, mailbox: Promise.resolve(b4a.alloc(32, 1)) })

  const sent = []
  a.on('appending', (nodes) => sent.push(...nodes.map((n) => n.mailbox)))

  t.is(await a.system.getMailbox(a.local.key), null)

  await a.append(encode({ hello: true }))
  await a.append(encode({ hello: true }))

  t.alike(sent, [mailbox(1), null])
  t.alike(await a.system.getMailbox(a.local.key), mailbox(1))

  await a.close()

  const b = await create(t, { apply, storage, mailbox: mailbox(1) })
  b.on('appending', (nodes) => sent.push(...nodes.map((n) => n.mailbox)))

  await b.append(encode({ hello: true }))
  t.alike(sent, [mailbox(1), null, null], 'unchanged after reopen')

  await b.close()

  const c = await create(t, { apply, storage, mailbox: mailbox(2) })
  c.on('appending', (nodes) => sent.push(...nodes.map((n) => n.mailbox)))

  await c.append(encode({ hello: true }))
  await c.append(encode({ hello: true }))

  t.alike(sent, [mailbox(1), null, null, mailbox(2), null], 'changed after reopen')
  t.alike(await c.system.getMailbox(c.local.key), mailbox(2))
})

test('mailbox - constructor mailbox retries until the writer is added', async function (t) {
  const a = await create(t, { apply })
  const b = await create(t, a.key, { apply, mailbox: mailbox(1) })

  const sent = []
  b.on('appending', (nodes) => sent.push(...nodes.map((n) => n.mailbox)))

  await a.append(encode({ hello: true }))
  await replicateAndSync(a, b)

  await b.append(encode({ hello: true }), { optimistic: true })
  await replicateAndSync(a, b)
  t.is(await a.system.getMailbox(b.local.key), null)

  await b.append(encode({ addWriter: b.local.id }), { optimistic: true })
  await replicateAndSync(a, b)
  t.alike(await a.system.getMailbox(b.local.key), mailbox(1))

  await b.append(encode({ hello: true }))
  t.alike(sent, [mailbox(1), mailbox(1), null])
})

test('mailbox - invalid constructor mailbox', async function (t) {
  const store = new Corestore(await t.tmp())
  const a = new Autobee(store, { apply, mailbox: b4a.alloc(31) })

  await t.exception(a.ready())
  await a.close()
  await store.close()
})

test('mailbox - defaults to a stored keypair', async function (t) {
  const storage = await t.tmp()
  const a = await createAuto(t, { apply, storage })

  const { publicKey, secretKey } = a.mailboxKeyPair
  t.is(publicKey.byteLength, 32)
  t.is(secretKey.byteLength, 32)
  t.alike(a.mailbox, { algorithm: SealedBox, publicKey })

  await a.append(encode({ hello: true }))
  t.alike(await a.system.getMailbox(a.local.key), { algorithm: SealedBox, publicKey })

  await a.close()

  const b = await createAuto(t, { apply, storage })
  t.alike(b.mailboxKeyPair, { publicKey, secretKey }, 'same after reopen')

  const sent = []
  b.on('appending', (nodes) => sent.push(...nodes.map((n) => n.mailbox)))
  await b.append(encode({ hello: true }))
  t.alike(sent, [null])
})

test('mailbox - mailbox false publishes nothing', async function (t) {
  const a = await create(t, { apply })

  await a.append(encode({ hello: true }))

  t.is(a.mailbox, null)
  t.is(a.mailboxKeyPair, null)
  t.is(await a.system.getMailbox(a.local.key), null)
})

test('mailbox - local rotation sets a new keypair', async function (t) {
  const a = await createAuto(t, { apply })
  const prev = a.mailboxKeyPair

  await a.append(encode({ hello: true }))

  const local = a.store.get({ name: 'rotate-target' })
  await local.ready()

  const rotated = new Promise((resolve) => a.once('rotate-local-writer', resolve))
  await a.setLocal(local.key)
  await rotated

  t.unlike(a.mailboxKeyPair.publicKey, prev.publicKey)
  t.alike(a.mailbox.publicKey, a.mailboxKeyPair.publicKey)
})

test('mailbox - local rotation keeps a constructor mailbox', async function (t) {
  const a = await create(t, { apply, mailbox: mailbox(1) })

  const local = a.store.get({ name: 'rotate-target' })
  await local.ready()

  const rotated = new Promise((resolve) => a.once('rotate-local-writer', resolve))
  await a.setLocal(local.key)
  await rotated

  t.alike(a.mailbox, mailbox(1))
  t.is(a.mailboxKeyPair, null)
})

test('mailbox - empty append does not consume the publication', async function (t) {
  const a = await create(t, { apply, mailbox: mailbox(1) })

  await a.append([])
  t.is(await a.system.getMailbox(a.local.key), null)

  await a.append(encode({ hello: true }))
  t.alike(await a.system.getMailbox(a.local.key), mailbox(1))
})

test('mailbox - remove and re-add in one apply drops the old one', async function (t) {
  const a = await create(t, { apply })
  const b = await create(t, a.key, { apply })

  await a.append(encode({ addWriter: b.local.id, mailbox: toJSON(mailbox(1)) }))
  await a.append(encode({ readd: b.local.id }))

  t.ok((await a.system.get(b.local.key)).isRemoved === false)
  t.is(await a.system.getMailbox(b.local.key), null)

  await a.append(encode({ addWriter: b.local.id, mailbox: toJSON(mailbox(2)) }))
  await a.append(encode({ readd: b.local.id, mailbox: toJSON(mailbox(3)) }))

  t.alike(await a.system.getMailbox(b.local.key), mailbox(3), 'a later one replaces it')
})

test('mailbox - a mailbox sent before removal in the same batch is dropped', async function (t) {
  const a = await create(t, { apply })

  await a.append(encode({ readd: a.local.id }), { mailbox: mailbox(1) })

  t.ok((await a.system.get(a.local.key)).isRemoved === false)
  t.is(await a.system.getMailbox(a.local.key), null)
})

test('mailbox - oplog version gates older decoders', async function (t) {
  const a = await create(t, { apply })

  const sent = []
  a.on('appending', (nodes) => sent.push(...nodes))
  await a.append(encode({ hello: true }), { mailbox: mailbox(1) })

  t.is(sent[0].version, 5)

  const block = encoding.encodeOplog(sent[0])
  t.alike(encoding.decodeOplog(block).mailbox, mailbox(1))

  const v4 = encoding.decodeOplog(encoding.encodeOplog({ ...sent[0], version: 4 }))
  t.is(v4.version, 4)
  t.is(v4.mailbox, null, 'older versions decode to the same shape')

  block[0] = 6
  t.exception(() => encoding.decodeOplog(block), 'an unknown version does not decode')
})
