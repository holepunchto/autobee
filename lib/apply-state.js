const ApplyView = require('./apply-view.js')
const ApplyCalls = require('./apply-calls.js')
const safetyCatch = require('safety-catch')

// one working view and host; retiring closes only the view, not the working bee
module.exports = class ApplyState {
  constructor(auto, bee) {
    this.auto = auto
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

  // idempotent; pauses trust while retiring, shutdown is detected from auto.closing
  close() {
    if (this.closing !== null) return this.closing
    if (this.auto.closing === null && !this.auto.trusted.paused) {
      this.auto.trusted.pause({ keepCached: true })
    }

    // signal retirement before the handler can run, and never await it in the drain
    return (this.closing = Promise.resolve()
      .then(() => ApplyView.close(this.view, this.auto))
      .catch(safetyCatch))
  }
}
