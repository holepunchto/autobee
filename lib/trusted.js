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

  // what is settled without asking the hook: true, false, or null when it decides
  known(key) {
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

    return this.trusted.get(hex) ? true : null
  }

  // a lookup nothing else joins: a shared one may predate the view that trusts key
  ask(key, reference) {
    if (!this.hooks.isTrusted) return Promise.resolve(!this.hooks.mostRecentTrusted)
    return Promise.resolve(this.hooks.isTrusted(key, reference))
  }

  // only a positive is kept, a negative is asked again as the view moves on
  cache(key, trusted) {
    if (trusted) this.trusted.set(b4a.toString(key, 'hex'), trusted)
  }

  async isTrusted(key, reference) {
    const settled = this.known(key)
    if (settled !== null) return settled

    const hex = b4a.toString(key, 'hex')
    const epoch = this.epoch
    const pending = this.pending
    const promise = pending.get(hex)

    // not truthiness: a hook that answers false synchronously is still an answer
    if (promise !== undefined) {
      const trusted = await promise
      return epoch === this.epoch ? trusted : false
    }

    const lookup = this.ask(key, reference)

    // a hook may clear synchronously: keep the lookup in the map it started in
    pending.set(hex, lookup)

    let trusted
    try {
      trusted = await lookup
    } finally {
      if (pending.get(hex) === lookup) pending.delete(hex)
    }

    // an answer from the cleared view is not trusted and never cached
    if (epoch !== this.epoch) return false
    this.cache(key, trusted)

    return trusted
  }

  // trusted for good, an undo does not clear it
  pin(key) {
    this.pinned.add(b4a.toString(key, 'hex'))
  }

  isPinned(key) {
    return this.pinned.has(b4a.toString(key, 'hex'))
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

  clear() {
    this._invalidate()
    this.trusted.clear()
  }

  // the view is being swapped: pending answers belong to the old one
  _invalidate() {
    this.epoch++
    this.pending = new Map()
  }

  // the view is being restored: pending answers are dropped, and while paused
  // only pins grant trust. keepCached keeps settled positives for after resume
  pause({ keepCached = false } = {}) {
    this.paused = true
    this._invalidate()
    if (!keepCached) this.trusted.clear()
  }

  resume() {
    this.paused = false

    // the only exit from paused, and paused is the only reason an answer idles
    if (this.auto.writers) this.auto.writers.onTrustResumed()
  }
}

module.exports = TrustedPeers
