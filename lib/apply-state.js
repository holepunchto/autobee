const ApplyView = require('./apply-view.js')
const ApplyCalls = require('./apply-calls.js')
const safetyCatch = require('safety-catch')

module.exports = class ApplyState {
  constructor(auto, bee) {
    this.auto = auto
    this.bee = bee
    this.view = ApplyView.open(bee, auto)
    this.host = new ApplyCalls(auto)
    this.closing = null
  }

  async apply(batch, userBatch) {
    this.host.applying = batch
    try {
      await this.auto._handlers.apply(userBatch, this.view, this.host)
    } finally {
      this.host.applying = null
    }
  }

  close() {
    if (this.closing !== null) return this.closing
    if (this.auto.closing === null && !this.auto.trusted.paused) {
      this.auto.trusted.pause({ keepCached: true })
    }

    const view = this.view
    const bee = this.bee

    // trust lookups must not use the closing view
    this.view = this.auto.view

    return (this.closing = Promise.resolve()
      .then(() => {
        let hooked
        try {
          hooked = ApplyView.close(view, this.auto)
        } catch (err) {
          hooked = Promise.reject(err)
        }
        // the raw working view is non-owning: clean it even if the hook wraps it
        return Promise.all([hooked, bee.close()])
      })
      .catch(safetyCatch))
  }
}
