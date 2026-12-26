const ID = require('hypercore-id-encoding')

class ApplyCalls {
  constructor(auto) {
    this.auto = auto
    this.applying = null
  }

  get id() {
    return this.auto.id
  }

  get key() {
    return this.auto.key
  }

  get discoveryKey() {
    return this.auto.discoveryKey
  }

  get name() {
    return this.auto.name
  }

  get clock() {
    return this.auto.system.flushes
  }

  get genesis() {
    return this.auto.system.isGenesis()
  }

  // indexer is the legacy autobase name for isIndexer
  addWriter(
    key,
    { indexer = true, isIndexer = indexer, weight = isIndexer ? 2 : 1, mailbox = null } = {}
  ) {
    if (typeof key === 'string') key = ID.decode(key)
    // no witness needed for genesis
    const isGenesis = !this.applying
    const coord = this.applying
      ? { key: this.applying[0].key, length: this.applying[0].length }
      : null
    const carrier = this.applying ? this.applying[0].weight : -1
    return this.auto.system.addWriter(key, { weight, isGenesis, coord, carrier, mailbox })
  }

  // deprecated: every optimistic node is recorded once applied, whether or not
  // apply acks its writer, so this has nothing left to do. kept so contracts
  // written against older versions keep applying
  ackWriter() {}

  removeWriter(key) {
    if (typeof key === 'string') key = ID.decode(key)
    return this.auto.system.removeWriter(key)
  }

  preferFastForward() {
    // this.auto._preferFastForward()
  }

  interrupt(reason) {
    this.auto.interrupt(reason)
  }

  removeable(key) {
    return true
  }

  createAnchor(key, length) {
    return this.auto.createAnchor(key, length)
  }
}

module.exports = ApplyCalls
