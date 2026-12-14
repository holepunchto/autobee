const safetyCatch = require('safety-catch')

module.exports = class ApplyView {
  constructor(bee, auto) {
    this.bee = bee
    this.auto = auto
    this.view = ApplyView.open(bee, auto)
    this.generation = 0
  }

  static open(bee, auto) {
    return auto._handlers.open ? auto._handlers.open(bee, auto) : bee
  }

  static close(view, auto) {
    if (!auto._handlers.close) return Promise.resolve()
    return auto._handlers.close(view)
  }

  apply(userBatch) {
    return this.auto._handlers.apply(userBatch, this.view, this.auto._host)
  }

  // a ready fast-forward is about to throw this view away: closing it fails the
  // reads a running apply is waiting on, and a fresh one takes over the same bee
  cancel() {
    const view = this.view

    this.generation++
    this.view = ApplyView.open(this.bee, this.auto)
    Promise.resolve(ApplyView.close(view, this.auto)).catch(safetyCatch)
  }

  async close() {
    await ApplyView.close(this.view, this.auto)
    await this.bee.close()
  }
}
