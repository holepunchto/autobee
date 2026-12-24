const b4a = require('b4a')
const Signal = require('signal-promise')
const safetyCatch = require('safety-catch')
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

// batches one round collects before it applies them
const MAX_ROUND_BATCHES = 10_000

// writers an untrusted peer tracks at once, a fast-forward is its way past
const MAX_UNTRUSTED_WRITERS = 128

const MAX_UNAPPLIED_HEADS = 64
const UNAPPLIED_HEAD_TTL = 2 * 24 * 60 * 60 * 1000

class ActiveWriters {
  constructor(auto) {
    this.auto = auto
    this.active = new Map()
    this.triggers = new Triggers()
    this.pending = []
    this.writable = false
    this.trusted = false
    this.maxUntrustedWriters = MAX_UNTRUSTED_WRITERS
    this.fastForwardOnlyWriters = 0
    this.localWriter = null

    this.backlog = 0

    this.unapplied = new Set()

    this.fastForwards = new Map()
    this.fastForward = null
    this.removalHeads = null

    this.moving = null

    this.discovered = []
    this.discovering = false
    this.hasDiscovered = false
    this.moves = 0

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

      // our own next node is judged against whether we are writable, which
      // the one before it may change once applied: one batch a round
      const updates = new Array(n)
      for (let i = 0; i < n; i++) {
        updates[i] = localDone && writers[i] === this.localWriter ? null : writers[i].update()
      }
      await Promise.all(updates)

      const idle = []
      let progress = false

      for (let i = 0; i < n; i++) {
        const w = writers[i]
        if (updates[i] === null) continue

        if (w.tail === null) {
          if (w.isIdle()) idle.push(w)
          continue
        }

        if (!w.isLinked) continue

        round.push({ tail: w.shift(), writer: w })
        this.triggers.trigger(w.id, w.bufferedLength)
        progress = true

        if (w === this.localWriter) localDone = true
      }

      for (const w of idle) w.removePending()

      if (!progress || this.isFastForwarding()) break
    }

    return topo.linearize(round).map(tailOf)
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

  unappliedHeads() {
    const expired = Date.now() - UNAPPLIED_HEAD_TTL
    const heads = []

    if (this.unapplied.size <= MAX_UNAPPLIED_HEADS) {
      for (const w of this.unapplied) {
        const length = w.getUnappliedLength(expired)
        if (length > 0) heads.push({ key: w.key, length, timestamp: w.unappliedSince })
      }

      return heads
    }

    for (const w of this.unapplied) {
      if (heads.length === MAX_UNAPPLIED_HEADS) return heads

      const length = w.getUnappliedLength(expired)
      if (w.linkedLength < length) heads.push({ key: w.key, length, timestamp: w.unappliedSince })
    }

    // the heads lead to the rest, so the linked only fill what is left
    for (const w of this.unapplied) {
      if (heads.length === MAX_UNAPPLIED_HEADS) return heads

      const length = w.getUnappliedLength(expired)
      if (length > 0 && w.linkedLength >= length) {
        heads.push({ key: w.key, length, timestamp: w.unappliedSince })
      }
    }

    return heads
  }

  restoreUnapplied(heads) {
    const expired = Date.now() - UNAPPLIED_HEAD_TTL

    for (const { key, length, timestamp } of heads) {
      if (timestamp < expired) continue

      this.wakeup(key, length)

      const w = this.get(key)
      if (w === this.localWriter) continue

      if (w.core === null) {
        w.unappliedLength = length
        this.unapplied.add(w)
      } else if (w.unappliedSince === 0) {
        continue
      }

      w.unappliedSince = timestamp
    }
  }

  // null when an untrusted peer tracks all it may
  track(key) {
    const ordinary = this.active.size - this.fastForwardOnlyWriters

    if (this.trusted || ordinary < this.maxUntrustedWriters) {
      const w = this.add(key)

      if (w.fastForwardOnly) this.fastForwardOnlyWriters--
      w.fastForwardOnly = false

      return w
    }

    return this.get(key)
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
    const closing = []

    for (const w of this.active.values()) closing.push(w.close())
    for (const ff of this.fastForwards.values()) closing.push(ff.close())
    if (this.moving !== null) closing.push(this.moving.close())

    await Promise.allSettled(closing)
  }

  needsFastForward() {
    if (this.trusted || !this.auto._ffEnabled) return false
    return this.active.size - this.fastForwardOnlyWriters >= this.maxUntrustedWriters / 2
  }

  async discoverFastForwards() {
    const auto = this.auto

    if (!auto.trusted.hooks.trustedPeers) return
    if (this.discovering || this.hasDiscovered || !this.needsFastForward()) return

    this.discovering = true

    const moves = this.moves
    let keys = null

    try {
      keys = await auto.trusted.list(auto._workingView.view)
    } catch (err) {
      safetyCatch(err)
    } finally {
      this.discovering = false
    }

    if (keys === null || auto.closing || !this.needsFastForward()) return

    const prev = this.discovered

    this.discovered = []
    // a listing from before a move is used, and asked for again
    this.hasDiscovered = moves === this.moves

    for (const key of keys) {
      if (b4a.equals(key, auto.local.key)) continue

      const w = this.get(key) || this._addFastForwardOnly(key)
      const ff = this.refFastForward(key)

      this.discovered.push(ff)

      w.retain()
      ff.hint(0)
    }

    this._unretain(prev)

    if (!this.hasDiscovered) this.discoverFastForwards()
  }

  _releaseDiscovered() {
    this.hasDiscovered = false
    if (this.discovered.length === 0) return

    const prev = this.discovered
    this.discovered = []

    this._unretain(prev)
  }

  _unretain(candidates) {
    const listed = new Set(this.discovered)

    for (const ff of candidates) {
      const w = listed.has(ff) ? null : this.get(ff.key)
      if (w !== null) w.isRetained = false

      this.unrefFastForward(ff)
    }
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

    await this.moved()

    // a landing that restored the writer's removal keeps its heads as the
    // removal evidence; any other landing clears it
    this.removalHeads = this.localWriter.isRemoved ? this.auto.system.heads.slice() : null

    // the candidates a move held back get their turn
    this.rankFastForwards()
  }

  wakeup(key, length) {
    const added = this.get(key) === null

    // TODO: wakeups need a general backoff. Nothing bounds this per peer, so a
    // flood of unknown keys is a writer and a trust hook call each
    const w = this.track(key) || this._addFastForwardOnly(key)

    this._announce(w, added, length)

    if (!this.hasDiscovered && !this.discovering) this.discoverFastForwards()
  }

  // past the cap a writer applies nothing, a trusted one may still trigger a fast-forward
  _addFastForwardOnly(key) {
    const w = this.add(key)

    w.fastForwardOnly = true
    this.fastForwardOnlyWriters++

    return w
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

  // likelyTrusted: worth a trust check past the cap, its head may be one to land on
  changed(key, likelyTrusted) {
    let w = this.track(key)
    if (w === null && likelyTrusted) {
      w = this._addFastForwardOnly(key)
      // nothing told us its length, any hint keeps it until its head arrives
      w.announce(1)
    }

    if (w === null) return

    if (likelyTrusted) {
      this.auto.trusted.forget(key)
      if (w.fastForwardOnly && w.core === null) w._openTrustedBackground()
    }

    w.bump()

    // a head we refused before the view knew its writer gets another look
    if (likelyTrusted) w._updateFastForwardBackground()
  }

  remove(key) {
    this.changed(key, false)
  }

  async refresh() {
    await this.updateLocalState()

    if (!this.needsFastForward()) this._releaseDiscovered()

    const closing = []

    for (const w of this.active.values()) {
      w.isHead = w._isSystemHead()

      // peers fetch heads from us, so a head always has its core loaded
      if (w.isHead && w.core === null) closing.push(w._openCore())
      else w._updateActivity()

      // reset by a move, not judged before it has seen the system we moved to
      if (w === this.localWriter || w.busy > 0 || w.systemHead === null) continue

      if (w.isFrozen || (!w.isHead && !w.isRetained && w.isIdle())) closing.push(w.close())
    }

    await Promise.all(closing)
  }

  async moved() {
    this.reset()

    this.moves++
    this.hasDiscovered = false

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
    if (!this.localWriter.isRemoved) this.removalHeads = null

    this.discoverFastForwards()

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

    if (w.fastForwardOnly) this.fastForwardOnlyWriters--
    w.fastForwardOnly = false

    this.localWriter = w
    this.auto.emit('writer', w)
  }

  getLatestLocalOplog() {
    return this.localWriter.getLatest()
  }

  appendLocal(
    value,
    timestamp,
    batch,
    links,
    optimistic,
    witness,
    approvals,
    hash,
    drift,
    mailbox
  ) {
    return this.localWriter.append(
      value,
      timestamp,
      batch,
      links,
      optimistic,
      witness,
      approvals,
      hash,
      drift,
      mailbox
    )
  }

  async flushLocal(views) {
    const w = this.localWriter

    if (w.applied() === 0) return false

    const trusted = await this.auto.trusted.mostRecentTrusted(this.auto._workingView.view, null)

    if (this.auto.closing || this.auto._interrupting) return false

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
    this.unappliedSince = 0
    this.unappliedLength = 0

    this.bufferedLength = 0

    // told by a peer, making its tip a head, or by a link, making it a dependency
    this.announcedLength = 0
    this.linkedLength = 0
    this.trustedLinkedLength = 0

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
    this.isRetained = false
    this.fastForwardOnly = false
    this.busy = 0

    this.fastForward = null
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
    // the trust check is done and opened nothing: its hint was not trusted
    if (this.fastForwardOnly && this.busy === 0 && this.core === null) return true

    return this.tail === null && this.queue.length === 0 && this.backlog === 0
  }

  _updateBacklog() {
    const coreLength = this.core === null ? 0 : this.core.length
    const known = Math.max(coreLength, this.hintedLength)
    const backlog = this.isClosed ? 0 : Math.max(known - this.length, 0)

    this.writers.backlog += backlog - this.backlog
    this.backlog = backlog

    // a restored writer keeps its place until its core tells
    if (this.core === null && !this.isClosed) return

    const behind = !this.isClosed && coreLength > this.length
    if (behind === this.unappliedSince > 0) return

    if (behind) this.writers.unapplied.add(this)
    else this.writers.unapplied.delete(this)

    this.unappliedSince = behind ? Date.now() : 0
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

  getUnappliedLength(expired) {
    if (this === this.writers.localWriter || this.isFrozen) return 0
    if (this.unappliedSince < expired) return 0
    return this.core === null ? this.unappliedLength : this.core.length
  }

  get hintedLength() {
    return Math.max(this.announcedLength, this.linkedLength)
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
    if (this.fastForwardOnly) {
      // the system length lets the gc see when we caught up
      await this._updateSystem()
      return false
    }

    await this._updateSystem()
    if (this.tail === null) await this._updateTail()
    if (!this.isLinked && this.tail !== null) await this._updateLinked()
    if (this.length < this.hintedLength) await this._updateHint()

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
    if (this.fastForwardOnly) this.writers.fastForwardOnlyWriters--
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

  // kept open past idle, so the core keeps telling us its head
  retain() {
    this.isRetained = true
    this._openCore().catch(safetyCatch)
  }

  // the gc leaves us be until the session is handed out
  async session(opts) {
    this.busy++

    try {
      if (this.core === null) await this._openCore()
      return this.isClosed || this.core === null ? null : this.core.session(opts)
    } finally {
      this.busy--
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
    if (this.core === null) {
      // past the cap the latest block is all we are for, once we are trusted
      if (this.fastForwardOnly && this.busy === 0) this._openTrustedBackground()
      return
    }

    const target = this._latestTarget()
    if (target <= this.latestRequested) return

    this.latestRequested = target
    this._fetchLatestBackground(target)
  }

  // left without a core we are idle, and the gc closes us. Never throws
  async _openTrustedBackground() {
    const auto = this.writers.auto

    this.busy++

    try {
      const trusted = await auto.trusted.isTrusted(this.key, auto._workingView.view)
      if (trusted && !this.isClosed) await this._openCore()
    } catch (err) {
      safetyCatch(err)
    } finally {
      this.busy--
    }

    if (!this.isClosed) auto.bumpSoon()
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

  _updateFastForwardBackground() {
    if (this.latest === null || this.isFrozen || this.isClosed) return
    this._updateFastForward().catch(safetyCatch)
  }

  async _updateFastForward() {
    const auto = this.writers.auto
    const reference = auto._workingView.view

    let head = firstStamp(this.latest) || { key: this.key, length: this.latestLength }

    // a stamped head counts if its key is trusted, or its author is
    let trusted =
      (await auto.trusted.isTrusted(head.key, reference)) ||
      (await auto.trusted.isTrusted(this.key, reference))

    // the hook may still vouch for a head, its word is final
    if (!trusted && !this.isClosed && this.latest.views !== null) {
      head = await this._signalledHead(reference)
      trusted = head !== null
    }

    if (head === null || !trusted || this.isClosed) return

    if (this.fastForward !== null && !b4a.equals(this.fastForward.key, head.key)) {
      this.writers.unrefFastForward(this.fastForward)
      this.fastForward = null
    }

    if (this.fastForward === null) this.fastForward = this.writers.refFastForward(head.key)

    this.fastForward.hint(head.length)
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

      if (queued && !(optimistic || node.optimistic) && !this.writers.writable) {
        // a rewind may have undone the writer's grant
        const missing = await this._missingLinks(node, false)
        if (missing.length > 0) {
          this._linkMissing(missing, false)
          return
        }
        this.queue.splice(this.applied())
        throw new Error('Not writable')
      }

      if (batch.length === 0) {
        if (!this.isAdded && node.optimistic && !this.writers.auto.optimistic) return

        if ((!this.isAdded && !node.optimistic) || (node.optimistic && genesis)) {
          // something we apply links this node, and what it links may be what
          // lets it in. loaded, not held for us: we cannot go with it
          if (node.length <= this.linkedLength) {
            for (const link of await this._missingLinks(node, true)) {
              const w = this.writers.track(link.key)
              if (w !== null) w.announce(link.length)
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

    const missing = await this._missingLinks(this.tail[0], true)

    if (missing.length > 0) {
      const link = missing[0]
      this.waiting = this.writers.triggers.add(b4a.toHex(link.key), link.length, this)
    }

    this._linkMissing(missing, this.isAdded)

    this.isLinked = missing.length === 0
  }

  _linkMissing(missing, trusted) {
    // we go once they have, so they are our dependencies
    for (const link of missing) {
      const w = this.writers.track(link.key)
      if (w !== null) w.link(link.length, trusted)
    }
  }

  async _missingLinks(node, buffered) {
    const sys = this.writers.auto.system
    const links = linksOf(node)
    const promises = new Array(links.length)

    for (let i = 0; i < links.length; i++) {
      const link = links[i]
      const self = link.length < node.length && b4a.equals(link.key, this.key)
      promises[i] = self || (buffered && this.writers._isBuffered(link)) ? true : sys.has(link)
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

  append(value, timestamp, batch, links, optimistic, witness, approvals, hash, drift, mailbox) {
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
      drift,
      mailbox: mailbox || null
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

  isReplayStalled(last, crossed) {
    if (this.queue.length === 0 || this.queue[0].optimistic) return false
    const replay = crossed && (this.isRemoved || this.writers.auto._interrupting)
    if (this.isAdded && (this.tail === null || this.isLinked) && !replay) return false

    for (const node of this.queue) {
      if (node.batch.end >= BATCH_WRITER_SANITY) return false
      if (node === last) return true
    }

    return false
  }

  // a rewind can restore a removal while the re-grant is still missing.
  async needsReplayLinks(last, admissionHead) {
    const auto = this.writers.auto
    const stopped = () => auto.closing || auto._interrupting || this.isClosed
    const stale = (queued, head, heads) =>
      queued !== this.queue[0] ||
      !sameHead(head, auto.system.bee.head()) ||
      this.writers.removalHeads !== heads

    try {
      while (this.queue.length > 0 && !stopped()) {
        const queued = this.queue[0]
        if (queued.length > last.length) return true
        const head = auto.system.bee.head()
        const heads = this.writers.removalHeads
        if (heads === null) return false

        const covered = await admissionCovers(auto.system, admissionHead, heads)
        if (stopped() || !this.isRemoved) return true
        if (stale(queued, head, heads)) continue
        if (!covered) return false

        let pending = await this._missingLinks(queued, false)
        const cursor = this.cursor()
        if (cursor < this.core.length) {
          const previous = await this._readNode(cursor)
          if (previous !== null) {
            pending = pending.concat(await this._missingLinks(previous, false))
          }
        }

        if (stopped() || !this.isRemoved) return true
        if (stale(queued, head, heads)) continue
        if (pending.length === 0) return !sameHead(this.systemHead, head)

        this._linkMissing(pending, false)
        return true
      }
    } catch (err) {
      if (stopped()) return true
      throw err
    }

    return true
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
    try {
      const { length } = await this.core.append(buffers)
      this.latest = head
      this.latestLength = length
      this.latestRequested = Math.max(this.latestRequested, length)
    } finally {
      this.flushedLength = this.latestLength
      this.latestSignal.notify()
    }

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

// only heads the admission already applied can be an old removal
async function admissionCovers(system, admissionHead, heads) {
  if (!admissionHead || heads.length === 0) return false

  const admission = system.snapshot(admissionHead)

  try {
    for (const head of heads) {
      if (!(await admission.has(head))) return false
    }

    return true
  } finally {
    await admission.close()
  }
}

function linksOf(node) {
  return node.witness ? node.links.concat(node.witness.link) : node.links
}

function tailOf(entry) {
  return entry.tail
}

exports.ActiveWriters = ActiveWriters
exports.Writer = Writer
