const b4a = require('b4a')
const Signal = require('signal-promise')
const safetyCatch = require('safety-catch')
const asserts = require('./asserts.js')
const encoding = require('./encoding.js')
const Triggers = require('./triggers.js')
const topo = require('./topo.js')
const WriterFastForward = require('./fast-forward.js')
const { MAPPED_AUTOBEE_VERSION, LEGACY_OPLOG_VERSION } = require('./constants.js')
const { Node, finalizeNodeBatch } = require('./node.js')
const { WriterEncryption } = require('./encryption.js')

const BATCH_WRITER_SANITY = 1024

const BATCH_OPTIMISTIC_SANITY = 32

const MAX_FORWARD_TIME_DRIFT = 2 * 3600 * 1000

const WRITER_PREFETCH = 10

// the drain needs to land a fast-forward, run a move or close before this batch
const ABANDONED = Symbol('abandoned')

// batches one round collects before it applies them
const MAX_ROUND_BATCHES = 10_000

// writers an untrusted peer tracks at once, a fast-forward is its way past
const MAX_UNTRUSTED_WRITERS = 128

// cap-refused hints waiting on a trust answer, one slot each
const MAX_EXEMPTIONS = 32

class ActiveWriters {
  constructor(auto) {
    this.auto = auto
    this.active = new Map()
    this.triggers = new Triggers()
    this.pending = []
    // resolves the one admission wait in the drain when it has to be abandoned
    this._admissionAbandon = null
    // the writer whose offer an in-flight move already preempted
    this._admissionHeld = null
    this.writable = false
    this.trusted = false
    this.maxUntrustedWriters = MAX_UNTRUSTED_WRITERS
    this.maxExemptions = MAX_EXEMPTIONS
    this.exemptions = new Map()
    // hook calls still running, a destroyed record's call included
    this._lookups = 0
    this.localWriter = null

    this.backlog = 0

    this.fastForwards = new Map()
    this.fastForward = null

    this.moving = null

    this._setLocal(auto.local)
  }

  get size() {
    return this.active.size
  }

  [Symbol.iterator]() {
    return this.active.values()
  }

  // one round: everything that is ready, in the order it should apply. a
  // writer whose batch was taken loads its next one, and a link into a batch
  // taken this round counts as there, so we keep going until nothing more is
  // ready. while a fast-forward inflates a round is one pass: what we apply
  // is thrown away when it lands, so the fast-forward gets the bandwidth
  async drain({ local = false } = {}) {
    const round = []
    let localDone = false

    while (round.length <= MAX_ROUND_BATCHES) {
      // taking only appends to pending, removing swaps, so that goes last
      const writers = local ? [this.localWriter] : this.pending
      const n = writers.length

      const parked = !local && this.auto._deferred

      // our own next node is judged against whether we are writable, which
      // the one before it may change once applied: one batch a round
      const updates = new Array(n)
      for (let i = 0; i < n; i++) {
        const w = writers[i]
        if (localDone && w === this.localWriter) updates[i] = null
        else if (parked && w !== this.localWriter) updates[i] = w._park()
        else updates[i] = w.update()
      }
      await Promise.all(updates)

      const idle = []
      let progress = false
      let preempted = false

      for (let i = 0; i < n; i++) {
        const w = writers[i]
        if (updates[i] === null) continue

        if (w.tail === null) {
          if (w.isIdle()) idle.push(w)
          continue
        }

        if (!w.isLinked) continue

        // only new remote work is offered: a replay is a range this room had
        // applied, restored rather than offered again
        if (!local && w !== this.localWriter && !w.isReplay && this.auto._onblock !== null) {
          if (this.auto._deferred) continue

          // a landing or an explicit move has to run before this batch is
          // offered again, so let it have the drain
          if (this._admissionHardPreempted()) {
            preempted = true
            break
          }

          // an in-flight move holds only the offer it already preempted; let
          // the other writers through
          if (this._admissionHeldForMove(w)) continue

          let admitted = this.auto._onblock(
            this.auto.key,
            w.key,
            w.tail[0].length - 1,
            w.tail.length
          )

          // the hook itself may have queued a move or a landing may have
          // become ready: that needs the drain before this batch is taken
          if (this._admissionPreempted(w)) {
            if (admitted && typeof admitted.then === 'function') {
              Promise.resolve(admitted).catch(noop)
            }
            this._admissionHeld = w
            preempted = true
            break
          }

          if (admitted && typeof admitted.then === 'function') {
            admitted = await this._awaitAdmission(w, admitted)
            if (admitted === ABANDONED) {
              this._admissionHeld = w
              preempted = true
              break
            }
          }

          if (typeof admitted !== 'boolean') {
            asserts.bail('onblock must return a boolean')
          }

          if (!admitted) {
            this.auto._deferred = true
            continue
          }
        }

        round.push({ tail: w.shift(), writer: w })
        this.triggers.trigger(w.id, w.bufferedLength)
        progress = true

        if (w === this.localWriter) localDone = true
      }

      for (const w of idle) w.removePending()

      if (preempted) break
      if (!progress || this.isFastForwarding()) break
    }

    return topo.linearize(round).map(tailOf)
  }

  // a ready fast-forward, an explicit move or a close has to run before this
  // room takes another remote batch
  _admissionHardPreempted() {
    const auto = this.auto
    return auto._interrupting || auto._moveTo !== null || auto._nextFastForward() !== null
  }

  // a move in flight holds only the offer it already preempted, so an
  // unreadable move does not suppress grants for other writers
  _admissionHeldForMove(w) {
    return this.moving !== null && this._admissionHeld === w
  }

  _admissionPreempted(w) {
    return this._admissionHardPreempted() || this._admissionHeldForMove(w)
  }

  // one cancellation per offer. a plain bump leaves it untouched; only a
  // landing, a move or a close resolves it
  async _awaitAdmission(w, pending) {
    const result = Promise.resolve(pending)

    let abandon = null
    const cancelled = new Promise((resolve) => {
      abandon = resolve
      this._admissionAbandon = resolve
    })

    try {
      const admitted = await Promise.race([result, cancelled])

      if (admitted === ABANDONED) {
        // the offer is gone: observe a late rejection, never act on it
        result.catch(noop)
        return ABANDONED
      }

      // the hook may have settled while a landing became ready
      return this._admissionPreempted(w) ? ABANDONED : admitted
    } finally {
      if (this._admissionAbandon === abandon) this._admissionAbandon = null
    }
  }

  // a landing, a move or a close needs the drain now
  _wakeAdmission() {
    if (this._admissionAbandon === null) return

    const resolve = this._admissionAbandon
    this._admissionAbandon = null
    resolve(ABANDONED)
  }

  isFastForwarding() {
    // a move counts whether or not it ranks best
    if (this.moving !== null && this.moving.inflating !== null) return true
    return this.fastForward !== null && this.fastForward.inflating !== null
  }

  _isBuffered(link) {
    const w = this.active.get(b4a.toHex(link.key))
    return w !== undefined && w.bufferedLength >= link.length
  }

  reset() {
    for (const w of this.active.values()) w.reset()
  }

  resolved(key, length) {
    this.triggers.trigger(b4a.toHex(key), length)

    const w = this.get(key)
    if (w === null) return

    if (length > w.length) w.length = length
    w.bump()
  }

  // a node this room had applied proves what it links was applied too: restore
  // it without the hook, and bump, as link() only wakes on a new demand
  prove(w, length) {
    if (this.auto._onblock === null || w === this.localWriter) return
    if (length <= w.replayLength) return

    w.replayLength = length
    w.removeWaiting()
    w.bump()
  }

  // null when an untrusted peer tracks all it may
  track(key) {
    // a dynamic bound: exemptions take space here, they outrank an unvetted writer
    if (this.trusted || this.active.size < this.maxUntrustedWriters || this.has(key)) {
      return this.add(key)
    }

    return null
  }

  add(key) {
    const id = b4a.toHex(key)
    let w = this.active.get(id)
    if (w) return w

    w = new Writer(this, key, id)
    this.active.set(id, w)

    w.addPending()

    return w
  }

  async close() {
    // a late answer owns nothing, and no user hook is waited on
    for (const exemption of [...this.exemptions.values()]) exemption.destroy()

    const closing = []

    for (const w of this.active.values()) closing.push(w.close())
    for (const ff of this.fastForwards.values()) closing.push(ff.close())
    if (this.moving !== null) closing.push(this.moving.close())

    await Promise.allSettled(closing)
  }

  refFastForward(key) {
    const id = b4a.toHex(key)
    let ff = this.fastForwards.get(id)

    if (!ff) {
      ff = new WriterFastForward(this, key, id, 0)
      this.fastForwards.set(id, ff)
    }

    ff.refs++
    return ff
  }

  unrefFastForward(ff) {
    if (--ff.refs > 0) return

    this.fastForwards.delete(ff.id)
    ff.close()

    if (this.fastForward === ff) this.rankFastForwards()
  }

  // every candidate runs, so one that hangs holds nobody up. the best one that
  // is ready is landed on, and the landing cancels what it left behind
  rankFastForwards() {
    let best = null

    for (const ff of this.fastForwards.values()) {
      if (ff.head === null) continue
      if (best === null || ff.head.op.views.flushes > best.head.op.views.flushes) best = ff
    }

    this.fastForward = best

    const moving = this.moving

    // a queued move is the only fast-forward that runs
    if (moving !== null) {
      for (const ff of this.fastForwards.values()) ff.cancel()
      if (moving.head !== null) moving.inflateBackground({ force: true, rewind: true })
      return
    }

    if (!this.auto._ffEnabled) return

    for (const ff of this.fastForwards.values()) ff.inflateBackground()
  }

  // its own candidate: the head we are pointed at, not the newest of that writer
  moveTo(head) {
    const prev = this.moving
    const length = head.length > 0 ? head.length : 1

    this.moving = new WriterFastForward(this, head.key, b4a.toHex(head.key), length)
    if (prev !== null) prev.close()

    this.moving.hint(length)
    this.rankFastForwards()
  }

  nextFastForward() {
    const moving = this.moving

    if (moving !== null) return moving.inflated !== null ? moving : null

    const sys = this.auto.system
    let best = null

    for (const ff of this.fastForwards.values()) {
      if (ff.inflated === null) continue

      // landing on a remapped system may be a little behind us
      const landing =
        sys.version < MAPPED_AUTOBEE_VERSION && ff.inflated.version >= MAPPED_AUTOBEE_VERSION

      if (landing) {
        if (ff.inflated.flushes < sys.flushes - WriterFastForward.MIN_GAP) continue
      } else if (ff.inflated.flushes <= sys.flushes) {
        // apply ran meanwhile, it no longer moves us forward enough
        continue
      }

      // an old head is never landed on from the new generation or while the remap commits
      const old = ff.inflated.version < MAPPED_AUTOBEE_VERSION
      if (old && !sys.isGenesis() && (this.auto.remapped || this.auto.committing)) continue

      if (best === null || ff.inflated.flushes > best.inflated.flushes) best = ff
    }

    return best
  }

  async fastForwarded(ff) {
    if (ff === this.moving) {
      this.moving = null
      ff.close()
    }

    this._admissionHeld = null

    await this.moved()

    // the candidates a move held back get their turn
    this.rankFastForwards()
  }

  wakeup(key, length) {
    const added = this.get(key) === null
    const w = this.track(key)

    if (w === null) {
      // the cap refused it, a trusted author still gets an ordinary writer
      this._refuse(key, length)
      return
    }

    this._announce(w, added, length)
  }

  // one record per key: a peer cannot make us start more lookups than the budget
  _refuse(key, length) {
    if (this.auto.closing !== null) return

    const hex = b4a.toHex(key)
    const exemption = this.exemptions.get(hex)
    const pinned = this.auto.trusted.isPinned(key)

    if (exemption !== undefined) {
      if (length > exemption.length) exemption.length = length

      // a pin decides now: the writer it had before may have been gc'd since
      if (pinned) {
        this._admitNow(exemption)

        // the record is done: its call, if any, is still counted by the budget
        exemption.destroy()
        return
      }

      // the same hint again, even at the same length, is the newest one now
      this.exemptions.delete(hex)
      this.exemptions.set(hex, exemption)
      return
    }

    // a pin needs no lookup, so stalled ones cannot strand a boot key
    if (pinned) {
      this._admitNow({ key, length })
      return
    }

    // two bounds: records held, and hook calls running - destroy frees only the first
    if (this._lookups >= this.maxExemptions) return
    if (this.exemptions.size >= this.maxExemptions && !this._evictIdleExemption()) return

    const record = new Exemption(this, key, length)
    this.exemptions.set(hex, record)
    this._runExemption(record).catch(safetyCatch)
  }

  // Map order is insertion order: the least recently hinted idle record goes first
  _evictIdleExemption() {
    for (const [hex, record] of this.exemptions) {
      if (record.inflight) continue
      this.exemptions.delete(hex)
      return true
    }

    return false
  }

  _runExemption(record) {
    return record.run()
  }

  _admitNow(record) {
    // ours before the handoff adopts it: no replacement Writer while we rotate
    if (b4a.equals(record.key, this.auto.local.key)) {
      if (this.localWriter !== null && b4a.equals(this.localWriter.key, record.key)) {
        this.localWriter._updateLatest()
      }
      this.auto.bumpSoon()
      return
    }

    const added = this.get(record.key) === null
    this._announce(this.add(record.key), added, record.length)
  }

  // both wait on the pause and nothing else clears it: a tip whose lookup could
  // not decide is asked again from what is already decoded, no refetch
  onTrustResumed() {
    this._retryExemptions()
    for (const w of [...this.active.values()]) w._retryDeferred()
  }

  // a paused view cannot spin: the resume that ends it asks again
  _retryExemptions() {
    if (this.auto.closing !== null || this.auto.trusted.paused) return

    for (const record of [...this.exemptions.values()]) {
      if (record.inflight) continue
      this._runExemption(record).catch(safetyCatch)
    }
  }

  // a destroyed record is gone from the map, so anything left is still undecided
  hasPendingExemptions() {
    return this.exemptions.size > 0
  }

  _announce(w, added, length) {
    // peers do not get to drive our own writer, a head of it we did not write still counts
    if (b4a.equals(w.key, this.auto.local.key)) {
      if (w === this.localWriter) w._updateLatest()
      return
    }

    if (!w.announce(length) && added) w.bump()
  }

  get(key) {
    return this.active.get(b4a.toHex(key)) || null
  }

  has(key) {
    return this.active.has(typeof key === 'string' ? key : b4a.toHex(key))
  }

  // what we announce, a peer takes an announce as a head
  *heads() {
    for (const w of this.active.values()) {
      if (w.core === null || w.systemHead === null) continue

      if (w.isHead) {
        yield w.core
        continue
      }

      if (w.core.length <= w.length) continue

      if (w.linkedLength < w.core.length || w === this.localWriter) yield w.core
    }
  }

  changed(key) {
    const w = this.track(key)
    if (w !== null) w.bump()
  }

  remove(key) {
    this.changed(key)
  }

  async refresh() {
    await this.updateLocalState()

    const closing = []

    for (const w of this.active.values()) {
      w.isHead = w._isSystemHead()

      // peers fetch heads from us, so a head always has its core loaded
      if (w.isHead && w.core === null) closing.push(w._openCore())
      else w._updateActivity()

      // reset by a move, not judged before it has seen the system we moved to
      if (w === this.localWriter || w.opening > 0 || w.systemHead === null) continue

      if (w.isFrozen || (!w.isHead && w.isIdle())) closing.push(w.close())
    }

    await Promise.all(closing)
  }

  async moved() {
    this.reset()

    const flushes = this.auto.system.flushes
    const caughtUp = []

    for (const ff of this.fastForwards.values()) {
      if (ff.inflated !== null && ff.inflated.flushes <= flushes) ff.inflated = null

      const run = ff.inflating
      if (run !== null && run.flushes <= flushes) {
        // a run already cancelled was not held back by this move, it is not retried
        const live = !run.cancelled
        ff.cancel()
        if (live) caughtUp.push({ ff, run })
      }
    }

    await this.updateLocalState()

    // a newer head joins the run in flight instead of starting its own, so a
    // head advertised past the one the move caught up gets a new attempt; the
    // unchanged one, or any while a move is queued, does not
    if (this.moving === null && this.auto._moveTo === null && this.auto._ffEnabled) {
      for (const { ff, run } of caughtUp) {
        if (ff.head === null || ff.head.op.views.flushes <= run.head.op.views.flushes) continue
        ff.inflateBackground()
      }
    }
  }

  async updateLocalState() {
    this.trusted = !!(await this.auto.isLocalTrusted())
    await this.localWriter._updateSystem()
  }

  // the caller has already swapped auto.local and waited for appends to settle
  async rotateLocalWriter(core) {
    await this.localWriter.close()

    // a remote writer may already track the new key, only one may own it
    const existing = this.get(core.key)
    if (existing !== null) await existing.close()

    this._setLocal(core)

    const ff = this.fastForwards.get(b4a.toHex(core.key))
    if (ff !== undefined && ff.core === null) ff.refresh()

    await this.updateLocalState()
  }

  _setLocal(core) {
    const w = this.add(core.key)
    w.core = core
    this.localWriter = w
    this.auto.emit('writer', w)
  }

  getLatestLocalOplog() {
    return this.localWriter.getLatest()
  }

  appendLocal(value, timestamp, batch, links, optimistic, witness, approvals, hash, drift) {
    return this.localWriter.append(
      value,
      timestamp,
      batch,
      links,
      optimistic,
      witness,
      approvals,
      hash,
      drift
    )
  }

  async flushLocal(views) {
    const w = this.localWriter

    if (w.applied() === 0) return false

    const trusted = await this.auto.trusted.mostRecentTrusted(this.auto._workingView.view, null)

    await w.flush(views, trusted)
    return true
  }

  _updateWritable() {
    const w = this.localWriter
    const writable = w.isAdded && !w.isRemoved

    if (writable === this.writable) return

    this.writable = writable
    this.auto.emit(writable ? 'writable' : 'unwritable')
    this.auto.emit('update')
  }
}

// one cap-refused hint and its own lookup: a shared answer may predate the view
// that trusts this key. Nothing here outlives its answer - no deadline, no retry
class Exemption {
  constructor(writers, key, length) {
    this.writers = writers
    this.key = key
    this.hex = b4a.toHex(key)
    this.length = length
    this.view = null
    this.lookup = null
    this.destroyed = false
  }

  get inflight() {
    return this.lookup !== null
  }

  // closing the view destroys the reads its lookup started, so an answer that
  // can no longer land does not go on holding a slot in the hook
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this._closeView()

    const exemptions = this.writers.exemptions
    if (exemptions.get(this.hex) === this) exemptions.delete(this.hex)
  }

  async run() {
    const writers = this.writers
    const trusted = writers.auto.trusted

    if (this.destroyed) return

    // a lookup now would answer false with no view change to retry on
    if (trusted.paused && !trusted.isPinned(this.key)) return

    const settled = trusted.known(this.key)
    if (settled !== null) return this._settle(settled)

    const epoch = trusted.epoch

    let answer
    try {
      this.view = writers.auto.openWorkingView()
      this.lookup = trusted.ask(this.key, this.view.view)
      writers._lookups++

      answer = await this.lookup
    } catch (err) {
      this._release()
      this._settle(false)
      throw err
    }

    this._release()

    if (this.destroyed || writers.auto.closing !== null) return

    const pinned = trusted.isPinned(this.key)
    const stale = epoch !== trusted.epoch

    // never a positive from a view we have left, a pin is not a view decision
    if (answer && (pinned || (!stale && !trusted.paused))) {
      trusted.cache(this.key, true)
      return this._settle(true)
    }

    // a stable negative is final, one from a replaced or restored view is not
    if (!answer && !stale && !trusted.paused) return this._settle(false)

    // the view was replaced: ask again, or let the move after the resume do it
    if (!trusted.paused) this.run().catch(safetyCatch)
  }

  _release() {
    this._closeView()
    if (this.lookup === null) return
    this.lookup = null
    this.writers._lookups--
  }

  _closeView() {
    const view = this.view
    if (view === null) return
    this.view = null
    view.close().catch(safetyCatch)
  }

  _settle(admitted) {
    const writers = this.writers

    this.destroy()
    if (writers.auto.closing !== null) return

    if (admitted) writers._admitNow(this)

    // the announce may be a no-op, but the drain still has a checkpoint to persist
    writers.auto.bumpSoon()
  }
}

class Writer {
  constructor(writers, key, id) {
    this.writers = writers
    this.pending = 0
    this.core = null
    this.key = key
    this.id = id
    this.length = 0
    this.systemHead = null
    this.preloadLength = 0
    this.preload = null
    this.tail = null
    this.waiting = null
    this.backlog = 0

    this.bufferedLength = 0

    // told by a peer, making its tip a head, or by a link, making it a dependency
    this.announcedLength = 0
    this.linkedLength = 0
    this.trustedLinkedLength = 0
    // a length this room had applied and a landing dropped: replay proof
    this.replayLength = 0

    this.queue = []
    this.flushedLength = 0

    this.discovery = null

    this.latest = null
    this.latestLength = 0
    this.latestRequested = 0
    this.latestSignal = new Signal()

    this.isAdded = false
    this.isRemoved = false
    this.isPending = false
    this.isLinked = false
    this.isFrozen = false
    this.isClosed = false
    this.isHead = false
    this.isCoupled = false
    this.opening = 0

    this.fastForward = null

    // a head lookup that trust could not decide while the view was restored
    this.deferred = false
  }

  get appending() {
    return this.queue.length > 0
  }

  cursor() {
    return Math.max(this.length, this.bufferedLength)
  }

  // the length the next appended node will get: nodes being flushed left the
  // queue, and the core only counts them once they land
  get appendLength() {
    return Math.max(this.core.length, this.flushedLength) + this.queue.length + 1
  }

  isIdle() {
    return this.tail === null && this.queue.length === 0 && this.backlog === 0
  }

  _updateBacklog() {
    const coreLength = this.core === null ? 0 : this.core.length
    const known = Math.max(coreLength, this.hintedLength)
    const backlog = this.isClosed ? 0 : Math.max(known - this.length, 0)

    this.writers.backlog += backlog - this.backlog
    this.backlog = backlog
  }

  addPending() {
    if (this.isPending) return
    this.isPending = true
    this.writers.pending.push(this)
    this.pending = this.writers.pending.length - 1
  }

  removePending() {
    if (!this.isPending) return
    this.isPending = false
    const head = this.writers.pending.pop()
    if (head === this) return
    this.writers.pending[this.pending] = head
    head.pending = this.pending
  }

  get hintedLength() {
    return Math.max(this.announcedLength, this.linkedLength)
  }

  // uncollected history this room had applied: collect it without a grant
  get replayPending() {
    return this.replayBound > this.cursor()
  }

  // wholly history this room had applied, its end included: an interior link
  // names a position, not a batch, so the proof must reach the batch end
  get isReplay() {
    return this.tail !== null && this.tail[this.tail.length - 1].length <= this.replayBound
  }

  // proof names positions, so it only holds while the core is on its first fork
  get replayBound() {
    if (this.replayLength === 0 || this.core === null || this.core.fork !== 0) return 0
    return this.replayLength
  }

  announce(length) {
    // by getting any length we usually get the best one
    if (length < 1) length = 1
    if (length <= this.announcedLength) return false

    this.announcedLength = length
    this.bump()

    return true
  }

  // trusted: the linking writer is itself added, so its link may admit legacy
  // history. An unknown (optimistic) writer can link any key, and applying a
  // node creates a system record that _updateSystem/canApply read as
  // exemption - so an untrusted link must raise the fetch demand only
  link(length, trusted = false) {
    if (trusted && length > this.trustedLinkedLength) this.trustedLinkedLength = length

    if (length <= this.linkedLength) return

    this.linkedLength = length
    this.bump()
  }

  bump() {
    // keep tracking the head even while parked on a missing link
    this._updateLatest()
    this._updateActivity()

    if (this.waiting && this.writers.triggers.active(this.waiting)) return
    if (this.isFrozen) return

    this.addPending()
    this.writers.auto.bumpSoon()
  }

  async update() {
    await this._updateSystem()
    if (this.tail === null) await this._updateTail()
    if (!this.isLinked && this.tail !== null) await this._updateLinked()
    if (this.length < this.hintedLength) await this._updateHint()

    this._updateActivity()

    return this.tail !== null && this.isLinked
  }

  // reconcile and track heads for a fast-forward, without collecting a new batch
  async _park() {
    // a landing reset this writer: reconcile its length now, not on retry
    await this._updateSystem()

    if (this.core === null) await this._openCore()
    this._updateLatest()

    if (this.replayPending) {
      if (this.tail === null) await this._updateTail()
      if (!this.isLinked && this.tail !== null) await this._updateLinked()
    }

    this._updateActivity()

    return this.tail !== null && this.isLinked
  }

  _updateActivity() {
    this._updateBacklog()

    if (this.core === null) return

    const wakeup = this.writers.auto._wakeup

    if (this.isHead && !this.isCoupled) {
      this.isCoupled = wakeup.addCore(this.core)
    } else if (!this.isHead && this.isCoupled) {
      this.isCoupled = !wakeup.removeCore(this.core)
    }

    const behind = this.length < this.core.length || this.length < this.hintedLength

    this.core.setActive(this.isHead || behind)
  }

  _isSystemHead() {
    const auto = this.writers.auto

    // at genesis the bootstrap writer is the head, once it has something
    if (auto.system.heads.length === 0) {
      return b4a.equals(this.key, auto.key) && this.core !== null && this.core.length > 0
    }

    return auto.system.isHead(this.key)
  }

  shift() {
    const batch = this.tail

    this.tail = null
    this.isLinked = false
    this.bufferedLength = batch[batch.length - 1].length

    return batch
  }

  async close() {
    if (this.writers.active.get(this.id) !== this) return
    this.writers.active.delete(this.id)
    this.isClosed = true
    this.removePending()
    this.removeWaiting()
    this._updateBacklog()
    this.latestSignal.notify()

    if (this.core !== null && this !== this.writers.localWriter) {
      this.writers.auto.stats.writersClosed++
    }

    if (this.fastForward !== null) {
      this.writers.unrefFastForward(this.fastForward)
      this.fastForward = null
    }

    this._closeDiscovery()

    if (this.isCoupled) {
      this.writers.auto._wakeup.removeCore(this.core)
      this.isCoupled = false
    }

    if (this.core) await this.core.close()
  }

  // the gc leaves us be until the session is handed out
  async session(opts) {
    this.opening++

    try {
      if (this.core === null) await this._openCore()
      return this.isClosed || this.core === null ? null : this.core.session(opts)
    } finally {
      this.opening--
    }
  }

  async _openCore() {
    if (this.core !== null) return

    const auto = this.writers.auto
    const local = b4a.equals(this.key, auto.local.key)
    const encryption = auto.encryptionKey ? new WriterEncryption(auto) : null
    const group = local || !auto.wakeupCapability ? null : auto.wakeupCapability.discoveryKey

    const core = auto.store.get({
      active: false,
      key: this.key,
      encryption,
      group,
      userData: { referrer: auto.key }
    })

    await core.ready()

    // another open, or a close, may have raced us
    if (this.core !== null || this.isClosed) {
      await core.close()
      return
    }

    this.core = core

    const bump = this.bump.bind(this)

    core.on('download', bump)
    core.on('append', bump)

    auto.stats.writersOpened++
    auto.emit('writer', this)

    this._updateLatest()
    this._updateActivity()
  }

  // only what the core holds: a hinted length is not verified and may never come
  _latestTarget() {
    return this.core.length
  }

  _updateLatest() {
    if (this.core === null) return

    const target = this._latestTarget()
    if (target <= this.latestRequested) return

    this.latestRequested = target
    this._fetchLatestBackground(target)
  }

  async _fetchLatestBackground(target) {
    let block = null

    try {
      block = await this.core.get(target - 1)
    } catch {}

    // fetches can land out of order, never go backwards
    if (block !== null && !this.isClosed && target > this.latestLength) {
      try {
        this.latest = encoding.decodeOplog(block)
        this.latestLength = target
      } catch {
        this.isFrozen = true
      }
    }

    this.latestSignal.notify()

    if (this.latest === null || this.isFrozen) return

    try {
      await this._updateFastForward()
    } catch (err) {
      safetyCatch(err)
    }
  }

  async _updateFastForward() {
    const auto = this.writers.auto
    const latest = this.latest
    const wasPaused = auto.trusted.paused
    const startEpoch = auto.trusted.epoch
    let reference = auto._workingView.view
    let epoch = startEpoch

    let head = firstStamp(latest) || { key: this.key, length: this.latestLength }

    // a stamped head counts if its key is trusted, or its author is
    let trusted = await auto.trusted.isTrusted(head.key, reference)

    if (!trusted) {
      // the author lookup starts now: a stamped lookup may have spanned an undo
      if (epoch !== auto.trusted.epoch) {
        reference = auto._workingView.view
        epoch = auto.trusted.epoch
      }

      trusted = await auto.trusted.isTrusted(this.key, reference)
    }

    // the hook may still vouch for a head, its word is final
    if (!trusted && !this.isClosed && latest.views !== null) {
      // trust answers may span an undo: retry against the restored view
      if (epoch !== auto.trusted.epoch) {
        reference = auto._workingView.view
        epoch = auto.trusted.epoch
      }

      head = await this._signalledHead(reference)
      trusted = head !== null
    }

    if (head === null || !trusted || this.isClosed) {
      if (!this.isClosed) this._deferUpdate(wasPaused, startEpoch)
      return
    }

    // an answer that started before an undo may not create ordinary ownership
    if (epoch !== auto.trusted.epoch) {
      if (!auto.trusted.isPinned(head.key) && !auto.trusted.isPinned(this.key)) {
        this._deferUpdate(wasPaused, startEpoch)
        return
      }
    }

    if (this.fastForward !== null && !b4a.equals(this.fastForward.key, head.key)) {
      this.writers.unrefFastForward(this.fastForward)
      this.fastForward = null
    }

    if (this.fastForward === null) this.fastForward = this.writers.refFastForward(head.key)

    // a newer tip that failed meanwhile keeps its own retry
    if (this.latest === latest) this.deferred = false

    this.fastForward.hint(head.length)
  }

  // a denial on the restored view is final, one made while the view was being
  // restored (or spanning it) is asked again
  _deferUpdate(wasPaused, startEpoch) {
    const trusted = this.writers.auto.trusted
    if (!wasPaused && !trusted.paused && startEpoch === trusted.epoch) return
    if (this.isClosed || this.isFrozen) return

    this.deferred = true

    // still paused: the move that resumes trust retries every marked writer
    if (trusted.paused) return

    // the restore ended while this answer was out and its move has already
    // walked the writers: decide again from the tip that is already decoded
    this._retryDeferred()
  }

  _retryDeferred() {
    if (!this.deferred) return

    this.deferred = false

    if (this.isClosed || this.isFrozen || this.latest === null) return

    const trusted = this.writers.auto.trusted
    if (trusted.paused) {
      this.deferred = true
      return
    }

    this._updateFastForward().catch(safetyCatch)
  }

  async _signalledHead(reference) {
    const auto = this.writers.auto

    // a newer head takes over, the hook's reads through the old view fail
    this._closeDiscovery()

    const opened = auto.openViewAt({ op: this.latest })
    if (opened === null) return null

    this.discovery = opened

    try {
      return (await auto.trusted.mostRecentTrusted(opened.view, reference)) || null
    } finally {
      if (this.discovery === opened) this._closeDiscovery()
    }
  }

  _closeDiscovery() {
    if (this.discovery === null) return

    const opened = this.discovery
    this.discovery = null
    opened.close().catch(safetyCatch)
  }

  // a fast-forward gets the bandwidth while it inflates, we still move
  _prefetch() {
    return this.writers.isFastForwarding() ? 1 : WRITER_PREFETCH
  }

  _updatePreload(length) {
    if (this.core === null || length <= this.preloadLength || length <= this.length) return

    const preload = this.core.download({ start: this.length, end: length })
    const prev = this.preload

    this.preloadLength = length
    this.preload = preload

    if (prev) prev.destroy()
  }

  async _updateHint() {
    if (this.core === null) await this._openCore()
    this._updatePreload(this.length + this._prefetch())
  }

  reset() {
    this.systemHead = null
    this.bufferedLength = 0
    this.tail = null
    this.isLinked = false
    this.removeWaiting()
    this.addPending()
  }

  async _updateSystem() {
    const sys = this.writers.auto.system
    const head = sys.bee.head()

    if (sameHead(head, this.systemHead)) return

    const info = await sys.get(this.key)

    // the bootstrap writer is added implicitly until the system records it
    this.isAdded = info ? true : b4a.equals(this.key, this.writers.auto.key)
    this.isRemoved = info ? info.isRemoved : false
    this.isHead = this._isSystemHead()

    // peers fetch heads from us, so a head always has its core loaded
    if (this.isHead && this.core === null) await this._openCore()

    this.systemHead = head

    if (this === this.writers.localWriter) this.writers._updateWritable()

    const length = info ? info.length : 0

    if (length !== this.length) {
      this.tail = null
      this.bufferedLength = 0
      this.isLinked = false
      this.removeWaiting()

      if (length < this.length && this.preload !== null) {
        this.preload.destroy()
        this.preload = null
        this.preloadLength = 0
      }

      this.length = length
    }

    // activity depends on the length, so settle it last
    this._updateActivity()
  }

  async _updateTail() {
    // a removed writer only loads what a link asked for, or its own optimistic node
    const cursor = this.cursor()

    if (this.isRemoved && cursor >= this.hintedLength) {
      const next = this._nextQueuedNode()
      if (next === null || !next.optimistic) return
    }

    if (this.core === null) await this._openCore()

    const prefetchLength = cursor + this._prefetch()
    const maxLength = cursor + BATCH_WRITER_SANITY

    this._updatePreload(prefetchLength)

    const genesis = this.writers.auto.system.isGenesis()

    const batch = []

    let optimistic = false
    let timestamp = 0

    while (true) {
      const seq = cursor + batch.length
      const queued = seq >= this.core.length
      const node = queued ? this._getQueuedNode(seq) : await this._readNode(seq)
      if (node === null) return

      // a caller error, not a wait
      if (queued && !(optimistic || node.optimistic) && !this.writers.writable) {
        this.queue.splice(this.applied())
        throw new Error('Not writable')
      }

      if (batch.length === 0) {
        if (!this.isAdded && node.optimistic && !this.writers.auto.optimistic) return

        if ((!this.isAdded && !node.optimistic) || (node.optimistic && genesis)) {
          // an applied node proves what it links was applied too: restore that
          // chain while blocked, but admission still comes through the system
          const proven = node.length <= this.replayBound

          // something we apply links this node, and what it links may be what
          // lets it in. loaded, not held for us: we cannot go with it. a proven
          // node asks for its links even when nothing has demanded us yet
          if (proven || node.length <= this.linkedLength) {
            for (const link of await this._missingLinks(node)) {
              const w = this.writers.track(link.key)
              if (w === null) continue

              w.announce(link.length)
              if (proven) this.writers.prove(w, link.length)
            }
          }

          // legacy oplogs predate the optimistic flag, the link
          // from the node that admits it was the authorisation.
          //
          // Security model: only an ADDED writer's link admits (trustedLinkedLength),
          // and honest writers only ever link applied heads - an unapplied
          // crafted v2 node cannot appear in an honest member's links. So abusing
          // this path takes an added member running modified software, which can
          // then admit writers past the application's own rules. Accepted: that
          // insider can disrupt the room in easier ways. Gating on system.version
          // does not work - a fresh joiner remaps to the current version before
          // it replays any legacy history
          const legacyLinked =
            !this.isAdded &&
            !node.optimistic &&
            node.version <= LEGACY_OPLOG_VERSION &&
            node.length <= this.trustedLinkedLength

          if (!legacyLinked) return
        }
      }

      // auto correct the batch invariants
      node.timestamp = timestamp = Math.max(node.timestamp, timestamp)
      node.optimistic = optimistic = optimistic || node.optimistic

      if (node.optimistic && !this.isAdded && node.batch.end >= BATCH_OPTIMISTIC_SANITY) return
      if (node.timestamp - Date.now() > MAX_FORWARD_TIME_DRIFT) return

      batch.push(node)

      const batchEnd = Math.min(seq + 1 + node.batch.end, maxLength)
      this._updatePreload(Math.max(batchEnd, prefetchLength))

      if (node.batch.end === 0) break
      if (batch.length >= BATCH_WRITER_SANITY) return
    }

    this.tail = finalizeNodeBatch(batch)
  }

  async _readNode(seq) {
    let block = null

    try {
      block = await this.core.get(seq, { wait: false })
    } catch {
      // a block that does not decrypt is as bad as one that does not decode
      if (!this.isClosed) this.isFrozen = true
      return null
    }

    return block === null ? null : this._createNode(block, seq)
  }

  _nextQueuedNode() {
    if (this.queue.length === 0) return null
    const i = this.cursor() - this.core.length
    return i >= 0 && i < this.queue.length ? this.queue[i] : null
  }

  _getQueuedNode(seq) {
    const i = seq - this.core.length
    return i < this.queue.length ? this.queue[i] : null
  }

  _createNode(block, seq) {
    try {
      const oplog = encoding.decodeOplog(block)
      return new Node(this.core, seq + 1, oplog, oplog.weightHint)
    } catch {
      this.isFrozen = true
      return null
    }
  }

  async _updateLinked() {
    if (this.isLinked) return
    if (this.tail === null || this.tail.length === 0) return
    if (this.waiting && this.writers.triggers.active(this.waiting)) return

    this.removeWaiting()

    const missing = await this._missingLinks(this.tail[0])

    if (missing.length > 0) {
      const link = missing[0]
      this.waiting = this.writers.triggers.add(b4a.toHex(link.key), link.length, this)
    }

    // we go once they have, so they are our dependencies
    const proven = this === this.writers.localWriter || this.isReplay

    for (const link of missing) {
      const w = this.writers.track(link.key)
      if (w === null) continue

      w.link(link.length, this.isAdded)
      if (proven) this.writers.prove(w, link.length)
    }

    this.isLinked = missing.length === 0
  }

  // the links of a node that are neither applied nor about to be
  async _missingLinks(node) {
    const sys = this.writers.auto.system
    const links = linksOf(node)
    const promises = new Array(links.length)

    for (let i = 0; i < links.length; i++) {
      const link = links[i]
      const self = link.length < node.length && b4a.equals(link.key, this.key)
      promises[i] = self || this.writers._isBuffered(link) ? true : sys.has(link)
    }

    const has = await Promise.all(promises)
    const missing = []

    for (let i = 0; i < links.length; i++) {
      if (!has[i]) missing.push(links[i])
    }

    return missing
  }

  async getLatest() {
    if (this.core === null) await this._openCore()

    this._updateLatest()

    while (!this.isClosed && !this.isFrozen && this.latestLength < this._latestTarget()) {
      await this.latestSignal.wait()
    }

    return this.latest
  }

  views() {
    const latest = this.latest
    if (latest === null || latest.views === null) return []

    // signedLength for autobase compat
    const system = latest.views.system.start + latest.views.system.length
    const view = latest.views.view.start + latest.views.view.length

    return [
      { key: latest.views.system.key, length: system, signedLength: system },
      { key: latest.views.view.key, length: view, signedLength: view }
    ]
  }

  append(value, timestamp, batch, links, optimistic, witness, approvals, hash, drift) {
    const oplog = {
      version: encoding.OPLOG_VERSION,
      timestamp,
      links,
      batch,
      views: null,
      trusted: null,
      witness: witness || null,
      approvals,
      optimistic: optimistic && !this.writers.writable,
      value,
      hash,
      weightHint: 0,
      drift
    }

    const node = new Node(this.core, this.appendLength, oplog, 0)

    this.queue.push(node)
    this.bump()

    return node
  }

  applied() {
    const n = this.length - this.core.length
    return n <= 0 ? 0 : Math.min(n, this.queue.length)
  }

  async flush(views, trusted) {
    const count = this.applied()
    if (count === 0) return

    const nodes = this.queue.splice(0, count)
    const head = nodes[count - 1]

    head.views = views
    head.trusted = trusted ? [{ key: trusted.key, length: trusted.length }] : null

    this.writers.auto.emit('appending', nodes)

    const buffers = new Array(count)
    for (let i = 0; i < count; i++) {
      const node = nodes[i]
      node.weightHint = node.weight > 0 ? node.weight : 0
      buffers[i] = encoding.encodeOplog(node)
    }

    this.flushedLength = this.core.length + count
    await this.core.append(buffers)

    this.latest = head
    this.latestLength = this.core.length
    this.latestRequested = Math.max(this.latestRequested, this.core.length)
    this.latestSignal.notify()

    this.writers.auto.emit('appended', nodes)
  }

  removeWaiting() {
    if (this.waiting === null) return
    this.writers.triggers.remove(this.waiting)
    this.waiting = null
  }
}

function firstStamp(oplog) {
  const stamps = oplog.trusted
  return stamps && stamps.length > 0 ? stamps[0] : null
}

function sameHead(a, b) {
  return a && b && a.length === b.length && b4a.equals(a.key, b.key)
}

function noop() {}

function linksOf(node) {
  return node.witness ? node.links.concat(node.witness.link) : node.links
}

function tailOf(entry) {
  return entry.tail
}

exports.ActiveWriters = ActiveWriters
exports.Writer = Writer
