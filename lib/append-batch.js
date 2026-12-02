const b4a = require('b4a')
const { currentWeight } = require('./witness.js')
const { BATCH_WRITER_SANITY, BATCH_OPTIMISTIC_SANITY } = require('./writers.js')

const CLOSED = 'Batch closed'
const CLOSED_DB = 'Autobee closed'
const NOT_WRITABLE = 'Not writable'

class AppendBatch {
  constructor(auto, { optimistic = false } = {}) {
    this.auto = auto
    this._optimistic = !!optimistic
    this._values = []
    this._opened = null
    this._flushing = null
    this._closed = false
    this._cancelled = false
    this._lease = false
    this._writer = null
    this._core = null
    this._next = 0
    // the projected last length while this batch is flushing, and the length
    // the drain confirmed on disk before it released the writer
    this._target = 0
    this._committed = 0
    // the approvals the first node carries, marked sent only once persisted,
    // and the scan hints to give back if those blocks never land
    this._approvals = null
    this._approvalHints = null
  }

  get closed() {
    return this._closed
  }

  ready() {
    if (this._closed) return Promise.reject(new Error(CLOSED))

    try {
      this._checkLifetime()
    } catch (err) {
      return Promise.reject(err)
    }

    // claim before the first await so same-turn appends queue behind us
    if (this._opened === null) this._opened = this._wait(this._open())

    return this._opened
  }

  async append(value) {
    if (this._closed || this._flushing !== null) throw new Error(CLOSED)

    if (typeof value !== 'string' && !b4a.isBuffer(value)) {
      throw new TypeError('Batch values must be strings or Buffers')
    }

    const limit = this._writer === null ? BATCH_WRITER_SANITY : this._limit()

    if (this._values.length >= limit) {
      throw new Error('Batch cannot hold more than ' + limit + ' values')
    }

    // reserve the value synchronously, in call order
    this._values.push(value)
    const index = this._values.length

    await this.ready()
    this._checkCancelled()

    return this._next + index - 1
  }

  flush() {
    // the first flush owns the batch: later callers share its settlement,
    // including a rejection raised before any work could start
    if (this._flushing !== null) return this._flushing

    if (this._closed) return this._cacheRejection(new Error(CLOSED))

    try {
      this._checkLifetime()
    } catch (err) {
      return this._cacheRejection(err)
    }

    this._flushing = this._flush()
    this._flushing.catch(noop)
    return this._flushing
  }

  _cacheRejection(err) {
    this._flushing = Promise.reject(err)
    this._flushing.catch(noop)
    return this._flushing
  }

  async close() {
    this._closed = true

    let flushing = null

    // once a flush has a ready, pinned writer it wins the close race: close only
    // waits for its settlement. Before that, close cancels and releases promptly.
    if (this._writer !== null && this._flushing !== null) {
      flushing = this._flushing
    } else {
      this._cancelled = true
      cancelWaits(this.auto, this, new Error(CLOSED))
      if (this._flushing !== null) flushing = this._flushing
      this._values = []
      this._release()
    }

    if (flushing === null) return

    try {
      await flushing
    } catch {}
  }

  // called by the drain after the pinned core physically persisted the target
  _persisted() {
    if (this._target === 0) return false
    if (this._core === null || this._core.length < this._target) return false

    this._committed = this._target
    this._target = 0

    // the approval is a wire fact only once its carrier is on disk, and it is
    // recorded before the lease handoff lets a successor prepare
    this.auto._approvalsPersisted(this._approvals)
    this._approvals = null
    this._approvalHints = null

    return true
  }

  // the reader may drop a refused run only while this batch still owns its
  // flush at that position: flush markers are in-memory only, so queued
  // positions alone cannot tell owned work from a settled run
  ownsFlush(writer, target) {
    return this._lease && this._writer === writer && this._target === target
  }

  _release() {
    if (!this._lease) {
      if (this.auto._appendBatch === this) this.auto._appendBatch = null
      return
    }

    this._lease = false
    if (this.auto._appendBatch === this) this.auto._appendBatch = null

    // a successor may only be unlocked through the lease we actually own
    this.auto._appendLock.unlock()
    this.auto._appendChanged.notify()

    if (!this.auto._appendAborted) this.auto.bumpSoon()
  }

  async _open() {
    try {
      if (!(await this.auto._appendLock.lock())) {
        throw this.auto._appendError || new Error(CLOSED_DB)
      }
      this._lease = true

      this._checkLifetime()
      await this._wait(this.auto._bootGuard.ready())
      this._checkLifetime()

      let core = null

      while (true) {
        await this._waitRotation()
        this._checkLifetime()

        core = this.auto.local
        await this._wait(core.ready())
        this._checkLifetime()

        // a rotation that started while the core was opening must finish first
        if (this.auto._updateLocalCore === null && this.auto.local === core) break
      }

      if (!this._optimistic && !this.auto.writers.writable) throw new Error(NOT_WRITABLE)

      this._writer = this.auto.writers.localWriter
      this._core = core
      this._next = this._writer.appendLength
      this._checkLimit(this._values.length)

      // no await between the lifetime check and publishing the pin
      this._checkLifetime()
      this.auto._appendBatch = this

      return this
    } catch (err) {
      this._values = []
      this._writer = null
      this._core = null
      this._release()
      throw err
    }
  }

  async _flush() {
    try {
      if (this._opened === null) {
        // an untouched empty flush is a no-op: do not acquire for it
        if (this._values.length === 0) {
          this._checkLifetime()
          return null
        }

        this.ready()
      }

      await this._opened
      this._checkLifetime()

      if (this._values.length === 0) {
        this._release()
        return null
      }

      const writer = this._writer

      // prepare once, in the same order as the old enqueue path
      const links = this.auto.system.getLinks(writer.key)
      const hash = this.auto.system.hash

      // never stamp before anything we link, but record how far our clock lagged
      const now = this.auto._now()
      const timestamp = Math.max(now, this.auto.system.timestamp)
      const drift = timestamp - now

      const rec = await this._wait(this.auto.system.get(writer.key))
      this._checkLifetime()
      let witness = null
      if (rec) {
        const hint = await this._wait(this.auto.system.grantHint(writer.key))
        this._checkLifetime()
        if (hint && hint.weight > currentWeight(rec)) {
          witness = { weight: hint.weight, link: { key: hint.key, length: hint.length } }
        }
      }

      let approvals = null
      if (!this._optimistic) {
        // the scan hands over its hints as it consumes them, so a preparation
        // cancelled before it returns still gives them back on shutdown
        const collected = await this._wait(
          this.auto._collectApprovals((hints) => {
            this._approvalHints = hints
          })
        )
        this._checkLifetime()
        if (collected !== null) approvals = collected.approvals
      }

      // everything may have changed while we prepared: check synchronously,
      // then enqueue the whole sequence without yielding
      this._checkLifetime()
      this._checkPinned(writer)
      if (!this._optimistic && !this.auto.writers.writable) throw new Error(NOT_WRITABLE)

      const optimistic = this._optimistic && !this.auto.writers.writable
      if (
        optimistic &&
        (this.auto.system.isGenesis() || (!writer.isAdded && !this.auto.optimistic))
      ) {
        throw new Error('Batch flush failed')
      }

      const values = this._values
      this._checkLimit(values.length)

      const predicted = this._next + values.length - 1
      let last = null

      for (let i = 0; i < values.length; i++) {
        const value = typeof values[i] === 'string' ? b4a.from(values[i]) : values[i]
        last = writer.append(
          value,
          timestamp,
          // a flush marker lets the writer drop this run if the reader refuses
          // it; a maintenance ack carries none and is never dropped
          { start: i, end: values.length - 1 - i, flush: true },
          i === 0 ? links : [],
          this._optimistic,
          i === 0 ? witness : null,
          i === 0 ? approvals : null,
          i === 0 ? hash : null,
          drift
        )
      }

      if (last.length !== predicted) throw new Error('Batch flush failed')

      this._values = []
      this._target = predicted
      this._approvals = approvals

      let fastForwards = this.auto.stats.fastForwards

      while (true) {
        // taken before the drain, so progress it makes or schedules cannot be
        // lost between the settlement and the wait below
        const progress = this.auto._bumpSignal.wait()

        await this._wait(this.auto._bump(false))

        // a close, an interrupt or an automatic close after a hook/storage
        // failure settles a pending flush as that error, even when our blocks
        // were physically persisted: a commit is not a success shortcut
        this._checkLifetime()

        if (this._committed === last.length) return predicted

        // no longer queued or held by a tail: the reader refused it and it
        // cannot land anymore
        const fastForwarded = this.auto.stats.fastForwards !== fastForwards
        if (fastForwarded) fastForwards = this.auto.stats.fastForwards
        if (!writer.isLive(last)) throw new Error('Batch flush failed')

        // a fast-forward can take a drain over before our nodes went in
        if (fastForwarded) continue

        // still live after a settled round: the reader is waiting on a link or
        // a later round, so wake on the next progress instead of rejecting
        // work that could still land
        await this._wait(progress)
      }
    } finally {
      this._shutdown()
    }
  }

  // the writer owns its queue: only the reader drops a batch it refuses, at
  // admission, so nothing here rolls back nodes another drain may be holding
  _shutdown() {
    this._closed = true
    this._cancelled = true
    this._values = []
    cancelWaits(this.auto, this, new Error(CLOSED))

    // a preparation that never persisted is collectable again: a send is only
    // recorded at persistence, so give back the scan hints it took
    this.auto._rearmApprovalHints(this._approvalHints)
    this._approvals = null
    this._approvalHints = null
    this._release()
  }

  _checkCancelled() {
    if (this._cancelled) throw new Error(CLOSED)
  }

  _checkLifetime() {
    this._checkCancelled()

    const auto = this.auto
    if (auto._appendAborted || auto._interrupting || auto.closing !== null || auto.closed) {
      throw auto._appendError || new Error(CLOSED_DB)
    }
  }

  _checkPinned(writer) {
    if (writer !== this.auto.writers.localWriter || this._core !== this.auto.local) {
      throw new Error('Batch flush failed')
    }
  }

  _limit() {
    const optimistic = this._optimistic && !this.auto.writers.writable
    return optimistic && !this._writer.isAdded ? BATCH_OPTIMISTIC_SANITY : BATCH_WRITER_SANITY
  }

  _checkLimit(count) {
    const limit = this._limit()
    if (count > limit) throw new Error('Batch cannot hold more than ' + limit + ' values')
  }

  async _waitRotation() {
    while (this.auto._updateLocalCore !== null) {
      const changed = this.auto._appendChanged.wait()

      // registered before the check, so a completion cannot slip between them
      if (this.auto._updateLocalCore === null) return

      this.auto.bumpSoon()
      await this._wait(changed)
    }
  }

  _wait(promise) {
    const wait = Promise.withResolvers()
    const waiter = { batch: this, reject: wait.reject }

    this.auto._appendWaits.add(waiter)
    promise.catch(noop)

    return Promise.race([promise, wait.promise]).finally(() => {
      this.auto._appendWaits.delete(waiter)
    })
  }
}

// Close and interrupt reject only waits that are currently registered, so a
// completed batch cannot be retained by an unresolved bee-lifetime promise.
function cancelWaits(auto, batch, error) {
  for (const waiter of auto._appendWaits) {
    if (batch !== null && waiter.batch !== batch) continue
    auto._appendWaits.delete(waiter)
    waiter.reject(error)
  }
}

// Private maintenance ack: runs synchronously after the caller's eligibility
// checks, so nothing can acquire the lock or start an append in between.
function appendAck(auto, { links, timestamp, drift }) {
  if (auto._appendAborted) return false
  if (auto._interrupting || auto.closing !== null || auto.closed) return false
  if (!auto.writers.writable) return false
  if (auto.writers.localWriter.appending) return false
  if (auto._appendLock.locked || auto._appendBatch !== null) return false

  auto.writers.appendLocal(
    null,
    timestamp,
    { start: 0, end: 0 },
    links,
    false,
    null,
    null,
    null,
    drift
  )

  auto._forceAck = false
  return true
}

// Bee close/interrupt: abort every live wait, then destroy the mutex before
// releasing an owned lease so a queued raw grant can never become a successor.
function abortAppends(auto) {
  auto._appendAborted = true
  // latch the first abort reason: a later automatic close must not replace the
  // cause pending operations already failed with
  if (auto._appendError === null) auto._appendError = auto._fatalError || new Error(CLOSED_DB)
  auto._appendLock.destroy()
  cancelWaits(auto, null, auto._appendError)
  auto._appendChanged.notify()

  // an opening batch owns its lease before it pins, observes the abort at its
  // next check and releases the lease itself
  if (auto._appendBatch !== null) auto._appendBatch._release()
}

function noop() {}

exports.AppendBatch = AppendBatch
exports.appendAck = appendAck
exports.abortAppends = abortAppends
