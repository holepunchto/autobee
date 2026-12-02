const b4a = require('b4a')

class TrustedPeers {
  constructor(auto, hooks) {
    this.trusted = new Map()
    this.pinned = new Set()
    this.pending = new Map()
    this.auto = auto
    this.hooks = hooks
    // every clear invalidates answers that were computed against the old view
    this.epoch = 0
    this.paused = false
  }

  async isTrusted(key, reference) {
    const hex = b4a.toString(key, 'hex')

    // pinned trust is not a view decision: an undo keeps it
    if (this.pinned.has(hex)) return true

    // while an undo restores the view, only pins are safe: genesis and indexer
    // trust may still name the old view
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

    // an answer from the cleared view is not trusted and never cached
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

  // invalidate everything computed against the current view; direct seats
  // admitted from that view are released with it
  clear() {
    this.epoch++
    this.pending.clear()
    this.trusted.clear()

    if (this.auto && this.auto.writers) this.auto.writers.invalidateDirect()
  }

  // the view is being restored: drop old answers without accepting new ones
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
