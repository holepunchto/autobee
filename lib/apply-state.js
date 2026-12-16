const ApplyView = require('./apply-view.js')
const ApplyCalls = require('./apply-calls.js')

module.exports = class ApplyState {
  constructor(auto, bee) {
    this.auto = auto
    this.bee = bee
    this.view = ApplyView.open(bee, auto)
    this.host = new ApplyCalls(auto)
  }

  async apply(batch, userBatch) {
    this.host.applying = batch
    try {
      await this.auto._handlers.apply(userBatch, this.view, this.host)
    } finally {
      this.host.applying = null
    }
  }

  async close() {
    await ApplyView.close(this.view, this.auto)
    await this.bee.close()
  }
}
