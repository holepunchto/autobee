const sodium = require('sodium-native')
const b4a = require('b4a')
const encoding = require('./encoding.js')

class Mailboxes {
  constructor(system) {
    this.system = system
    this.updates = new Map()
  }

  reset() {
    this.updates.clear()
  }

  put(key, mailbox) {
    mailbox = encoding.toMailbox(mailbox)
    if (mailbox === null) return false
    this.updates.set(b4a.toString(key, 'hex'), { key, mailbox })
    return true
  }

  delete(key) {
    this.updates.set(b4a.toString(key, 'hex'), { key, mailbox: null })
  }

  async get(key, { unflushed = false, timeout, activeRequests } = {}) {
    const upd = unflushed ? this.updates.get(b4a.toString(key, 'hex')) : null
    if (upd) return upd.mailbox

    return await getMailbox(this.system.bee, key, { timeout, activeRequests })
  }

  async *list() {
    const range = encoding.encodeSystemMailboxRange()

    for await (const data of this.system.bee.createReadStream(range)) {
      const { algorithm, publicKey } = encoding.decodeSystemMailbox(data.value)
      yield { key: encoding.decodeSystemMailboxKey(data.key), algorithm, publicKey }
    }
  }

  async flush() {
    const ops = []

    for (const change of this.system.writers.values()) {
      if (!change.added) this.delete(change.key)
    }

    const promises = new Array(this.updates.size)
    let i = 0

    for (const upd of this.updates.values()) {
      promises[i++] = this._flushUpdate(upd)
    }

    for (const put of await Promise.all(promises)) {
      if (put) ops.push(put)
    }

    return ops
  }

  async _flushUpdate({ key, mailbox }) {
    const w = this.system.writers.get(b4a.toString(key, 'hex'))
    const k = encoding.encodeSystemMailboxKey(key)

    if (mailbox === null) return { key: k, value: null }

    const [info, node] = await Promise.all([
      w ? null : this.system.get(key),
      this.system.bee.get(k)
    ])
    const added = w ? w.added : info !== null && !info.isRemoved
    if (!added) return null

    const value = encoding.encodeSystemMailbox(mailbox)
    return node !== null && b4a.equals(node.value, value) ? null : { key: k, value }
  }
}

class LocalMailbox {
  constructor(auto) {
    this.auto = auto
    this.value = null
    this.keyPair = null
    this.checked = false
    this.explicit = false
  }

  set(mailbox) {
    this.explicit = true
    if (mailbox === false) return
    this.value = encoding.toMailbox(mailbox)
    if (this.value === null) throw new Error('Invalid mailbox')
  }

  async refresh() {
    this.checked = false
    if (this.explicit) return

    this.value = null
    this.keyPair = null

    const local = this.auto.local
    let seed = await local.getUserData('autobee/mailbox')

    if (!seed) {
      if (this.auto.store.storage.readOnly) return
      seed = b4a.allocUnsafe(sodium.crypto_box_SEEDBYTES)
      sodium.randombytes_buf(seed)
      await local.setUserData('autobee/mailbox', seed)
    }

    const publicKey = b4a.allocUnsafe(sodium.crypto_box_PUBLICKEYBYTES)
    const secretKey = b4a.allocUnsafe(sodium.crypto_box_SECRETKEYBYTES)
    sodium.crypto_box_seed_keypair(publicKey, secretKey, seed)

    this.keyPair = { publicKey, secretKey }
    this.value = encoding.toMailbox(publicKey)
  }

  async next(mailbox) {
    if (mailbox) return mailbox

    const value = this.value
    const key = this.auto.local.key

    if (value === null || this.checked) return null

    const m = await this.auto.system.getMailbox(key)

    if (m && m.algorithm === value.algorithm && b4a.equals(m.publicKey, value.publicKey)) {
      // nothing to publish if the lookup still describes the current writer
      if (this.value === value && b4a.equals(this.auto.local.key, key)) {
        this.checked = true
      }
      return null
    }

    return value
  }

  // a candidate selected before a publication or local rotation is stale
  isStale(mailbox, key) {
    return this.checked || this.value !== mailbox || !b4a.equals(this.auto.local.key, key)
  }

  // the append that carries a candidate records it once enqueued; an unadded
  // writer keeps sending its mailbox until it lands
  markChecked(explicit) {
    if (!explicit && !this.auto.writers.writable) return
    this.checked = true
  }
}

async function getMailbox(bee, key, opts) {
  const node = await bee.get(encoding.encodeSystemMailboxKey(key), opts)
  return node !== null ? encoding.decodeSystemMailbox(node.value) : null
}

exports.Mailboxes = Mailboxes
exports.LocalMailbox = LocalMailbox
exports.getMailbox = getMailbox
