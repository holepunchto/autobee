const { MAPPED_AUTOBEE_VERSION } = require('../../lib/constants.js')
const Hypercore = require('hypercore')
const Autobee = require('../../index.js')
const Corestore = require('corestore')
const b4a = require('b4a')

const argv = typeof global.Bare !== 'undefined' ? global.Bare.argv : process.argv
const encryptionKey = argv.includes('--encrypt-all')
  ? b4a.alloc(32).fill('autobase-encryption-test')
  : undefined

exports.create = create
exports.sync = sync
exports.caughtUp = caughtUp
exports.same = same
exports.replicate = replicate
exports.replicateAsRecovery = replicateAsRecovery
exports.recoveryPeers = recoveryPeers
exports.remapped = remapped
exports.replicateAndSync = replicateAndSync
exports.moveTo = moveTo
exports.apply = apply
exports.encode = encode
exports.decode = decode
exports.dump = dump
exports.encryptionKey = encryptionKey
exports.waitFor = waitFor
exports.within = within

function encode(val) {
  return b4a.from(JSON.stringify(val))
}

function decode(val) {
  return JSON.parse(b4a.toString(val))
}

async function same(...autos) {
  for (const a of autos) await a.updated()

  for (let i = 0; i < autos.length - 1; i++) {
    const a = autos[i]
    const b = autos[i + 1]

    if ((await dump(a)) !== (await dump(b))) {
      return false
    }
  }

  return true
}

async function dump(auto, enc = 'hex') {
  let all = ''
  for await (const data of auto.bee.createReadStream()) {
    all += 'key: ' + b4a.toString(data.key, enc) + '\n'
    all += 'value: ' + b4a.toString(data.value, enc) + '\n'
  }
  return all
}

async function apply(nodes, view, host) {
  for (const node of nodes) {
    const data = decode(node.value)

    if (data.addWriter) {
      host.addWriter(data.addWriter, { weight: data.weight })
    }

    if (data.promoteAdmin) {
      const granter = await host.auto.system.get(node.key, { unflushed: true })
      if (granter && granter.maxWeight >= 3) {
        host.addWriter(data.promoteAdmin, { weight: 5 })
      }
    }

    if (data.appBootstrapAdmin) {
      const rec = await host.auto.system.get(node.key, { unflushed: true })
      if (rec && rec.isGenesis) {
        const hex = b4a.toString(node.key, 'hex')
        const w = view.write()
        w.tryPut(b4a.from(`kconf/${hex}:${node.length}`), b4a.from(hex))
        await w.flush()
      }
    }

    if (data.appPromote) {
      const entry = await view.get(b4a.from(`kconf/${data.cite.key}:${data.cite.length}`))
      if (entry && b4a.toString(entry.value) === b4a.toString(node.key, 'hex')) {
        host.addWriter(b4a.from(data.appPromote, 'hex'), { weight: 5 })
        const w = view.write()
        w.tryPut(
          b4a.from(`kconf/${b4a.toString(node.key, 'hex')}:${node.length}`),
          b4a.from(data.appPromote)
        )
        await w.flush()
      }
    }

    if (data.promoteAdminCarrier) {
      if (node.weight >= 3) {
        host.addWriter(data.promoteAdminCarrier, { weight: 5 })
      }
    }

    if (data.removeWriter) {
      host.removeWriter(data.removeWriter)
    }

    const clock = await view.get(b4a.from('clock'))
    const c = clock ? Number(b4a.toString(clock.value)) + 1 : 0
    const oplog = b4a.toString(node.key, 'hex') + '.' + node.length

    const w = view.write()

    w.tryPut(b4a.from('clock'), b4a.from('' + c))
    w.tryPut(b4a.from('latest'), node.value)
    w.tryPut(b4a.from('#' + c.toString().padStart(6, '0')), b4a.from(oplog))

    await w.flush()
  }
}

async function create(t, key, opts) {
  if (key && !b4a.isBuffer(key) && typeof key !== 'string') return create(t, null, key)

  // hack, should land in brittle
  if (!t.tick) t.tick = 0

  const storage = (opts && opts.storage) || (await t.tmp())
  const store = new Corestore(storage, { manifestVersion: 2 })
  const auto = new Autobee(store, key, {
    encryptionKey,
    encrypted: !!encryptionKey,
    name: '#' + t.tick++,
    bootstrapWeight: 3,
    // acks are extra timing-dependent blocks, tests opt in explicitly
    ackThreshold: Infinity,
    apply,
    ...opts
  })

  t.teardown(() => auto.close())
  await auto.ready()

  if (!opts || !opts.name) {
    auto.name += '-' + auto.local.id
    auto.system.name = auto.name
  }

  return auto
}

// moveTo only schedules, the landing is the event
function moveTo(auto, head) {
  return new Promise((resolve) => {
    auto.once('move-to', (to, from) => resolve({ to, from }))
    auto.moveTo(head)
  })
}

function replicate(...autos) {
  const teardowns = []

  while (autos.length > 1) {
    const a = autos.pop()
    for (let i = 0; i < autos.length; i++) {
      const b = autos[i]

      const s1 = a.replicate(true)
      const s2 = b.replicate(false)

      s1.pipe(s2).pipe(s1)

      s1.on('error', console.error)
      s2.on('error', console.error)

      teardowns.push(async () => {
        s1.destroy()
        s2.destroy()
        await Promise.all([
          new Promise((resolve) => s1.once('close', resolve)),
          new Promise((resolve) => s2.once('close', resolve))
        ])
      })
    }
  }

  return async () => {
    for (const teardown of teardowns) await teardown()
  }
}

// the peers also count as recovery peers for each other, as blind peers would
function replicateAsRecovery(...autos) {
  const teardowns = []

  while (autos.length > 1) {
    const a = autos.pop()
    for (let i = 0; i < autos.length; i++) {
      const b = autos[i]

      const s1 = a.replicate(true)
      const s2 = b.replicate(false)

      s1.pipe(s2).pipe(s1)
      recoveryPeers(s1, s2)

      s1.on('error', console.error)
      s2.on('error', console.error)

      teardowns.push(async () => {
        s1.destroy()
        s2.destroy()
        await Promise.all([
          new Promise((resolve) => s1.once('close', resolve)),
          new Promise((resolve) => s2.once('close', resolve))
        ])
      })
    }
  }

  return async () => {
    for (const teardown of teardowns) await teardown()
  }
}

async function sync(...autos) {
  const scale = [10, 10, 20, 30, 40, 50]

  while (true) {
    if (await check()) {
      for (const a of autos) await a.flush()
      if (await check()) {
        return
      }
    }
    await new Promise((resolve) => setTimeout(resolve, scale.shift() || 100))
  }

  async function check() {
    for (const a of autos) {
      await a.updated()

      for (const b of autos) {
        if (a === b) continue

        await b.updated()

        const info = await b.system.get(a.local.key)
        const length = info ? info.length : 0

        if (length !== a.local.length) {
          return false
        }
      }
    }

    return true
  }
}

async function replicateAndSync(...autos) {
  const done = replicate(...autos)
  await sync(...autos)
  await done()
}

// every peer the tests connect counts as a recovery peer, which a remap waits on
const recovery = []
Hypercore.setRecoveryPeers(recovery)

function recoveryPeers(...streams) {
  for (const s of streams) recovery.push(s.noiseStream.publicKey)
  Hypercore.setRecoveryPeers(recovery)
}

// the remap runs in the background: wait for the store to be on the remapped
// generation and, for a writer, for the ack that claims it to be applied
async function remapped(auto) {
  while (auto.remapping) {
    await auto.update()
    if (auto.remapping) await new Promise((resolve) => setTimeout(resolve, 100))
  }
  while (auto.writable && auto.system.version < MAPPED_AUTOBEE_VERSION) await auto.update()
  await auto.updated()
}

// a has applied everything b wrote, whether or not b tracks a
async function caughtUp(a, b) {
  while (true) {
    await a.update()
    const info = await a.system.get(b.local.key)
    if (info && info.length === b.local.length) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

// Bound a wait on a test gate or on a settlement: a missing entry or result
// fails the assertion instead of hanging the suite, and the timer never
// outlives the wait
async function within(promise, ms = 5000) {
  let timer = null

  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('within: timed out after ' + ms + 'ms')), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

// Like sync(), but for scenarios sync() can't express - e.g. waiting on a
// removed writer's oplog, which never reaches full convergence. Polls a
// caller-supplied condition instead of checking every peer agrees.
async function waitFor(check, { timeout = 5000, interval = 10 } = {}) {
  const start = Date.now()
  while (true) {
    if (await check()) return
    if (Date.now() - start > timeout) throw new Error('waitFor: condition never became true')
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}
