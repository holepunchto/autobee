const b4a = require('b4a')

class TrustedPeers {
  constructor(auto, hooks) {
    this.trusted = new Map()
    this.pinned = new Set()
    this.auto = auto
    this.hooks = hooks
    // bumped by every clear, an answer from before it is not cached
    this.epoch = 0
  }

  // what is settled without asking the hook: true, or null when it decides
  known(key) {
    const hex = b4a.toString(key, 'hex')

    if (this.pinned.has(hex)) return true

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

  // a lookup nothing else joins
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

    const epoch = this.epoch
    const trusted = await this.ask(key, reference)

    if (epoch === this.epoch) this.cache(key, trusted)

    return trusted
  }

  // trusted for good, a clear keeps it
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
    if (!this.hooks.mostRecentTrusted) return Promise.resolve(null)
    return this.hooks.mostRecentTrusted(target, reference)
  }

  async list(reference) {
    if (!this.hooks.trustedPeers) return []

    const epoch = this.epoch
    const keys = (await this.hooks.trustedPeers(reference)) || []
    const result = []

    for (const key of keys) {
      if (epoch === this.epoch) this.cache(key, true)
      result.push(key)
    }

    return result
  }

  clear() {
    this.epoch++
    this.trusted.clear()
  }
}

module.exports = TrustedPeers
