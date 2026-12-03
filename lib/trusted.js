const b4a = require('b4a')

class TrustedPeers {
  constructor(auto, hooks) {
    this.trusted = new Map()
    this.pinned = new Set()
    this.pending = new Map()
    this.auto = auto
    this.hooks = hooks
    // answers computed before a clear are not trusted or cached
    this.epoch = 0
    this.paused = false
  }

  async isTrusted(key, reference) {
    const hex = b4a.toString(key, 'hex')

    // pinned trust is not a view decision: an undo keeps it
    if (this.pinned.has(hex)) return true

    // while the view is restored, genesis and indexer trust still name the old view
    if (this.paused) return false

    // bootstrap
    if (this.auto.system.isGenesis() && b4a.equals(key, this.auto.key)) {
      return true
    }

    // legacy handling
    if (this.auto.system.indexers) {
      for (const idx of this.auto.system.indexers) {
        if (b4a.equals(key, idx.key)) return true
      }
    }

    if (this.trusted.get(hex)) return true

    const epoch = this.epoch
    const promise = this.pending.get(hex)

    if (promise) {
      const trusted = await promise
      return epoch === this.epoch ? trusted : false
    }

    const lookup = this.hooks.isTrusted
      ? this.hooks.isTrusted(key, reference)
      : Promise.resolve(!this.hooks.mostRecentTrusted)

    this.pending.set(hex, lookup)

    let trusted
    try {
      trusted = await lookup
    } finally {
      if (this.pending.get(hex) === lookup) this.pending.delete(hex)
    }

    if (epoch !== this.epoch) return false
    if (trusted) this.trusted.set(hex, trusted)

    return trusted
  }

  // trusted for good, an undo does not clear it
  pin(key) {
    this.pinned.add(b4a.toString(key, 'hex'))
  }

  isPinned(key) {
    return this.pinned.has(b4a.toString(key, 'hex'))
  }

  clear() {
    this.epoch++
    this.pending.clear()
    this.trusted.clear()

    if (this.auto && this.auto.writers) this.auto.writers.invalidateDirect()
  }

  // drop old answers without accepting new ones while the view is restored
  pause() {
    this.paused = true
    this.clear()
  }

  resume() {
    this.paused = false
  }

  read(trusted) {
    return trusted || null
  }

  mostRecentTrusted(target, reference) {
    if (!this.hooks.mostRecentTrusted || this.paused) return Promise.resolve(null)

    const epoch = this.epoch
    const promise = Promise.resolve(this.hooks.mostRecentTrusted(target, reference))

    return promise.then((trusted) => (epoch === this.epoch ? trusted : null))
  }
}

module.exports = TrustedPeers
