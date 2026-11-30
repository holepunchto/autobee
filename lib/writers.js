const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Signal = require('signal-promise')
const safetyCatch = require('safety-catch')
const encoding = require('./encoding.js')
const Triggers = require('./triggers.js')
const topo = require('./topo.js')
const WriterFastForward = require('./fast-forward.js')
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

class ActiveWriters {
  constructor(auto) {
    this.auto = auto
    this.active = new Map()
    this.triggers = new Triggers()
    this.pending = []
    this.writable = false
    this.trusted = false
    this.maxUntrustedWriters = MAX_UNTRUSTED_WRITERS
    this.localWriter = null

    this.backlog = 0

    this.fastForwards = new Map()
    this.fastForward = null

    // heads reclaimed from a blocked dependency: coordinates only, so a peer
    // can still be told about a branch no Writer session is holding
    this.reclaimed = new Map()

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

  // null when an untrusted peer tracks all it may
  track(key) {
    if (this.trusted || this.active.size < this.maxUntrustedWriters || this.has(key)) {
      return this.add(key)
    }

    return null
  }

  _canReclaim() {
    // a queued or running move is the only fast-forward that runs
    if (this.moving !== null || this.auto._moveTo !== null) return false
    // a ready fast-forward is the way past the cap
    if (this.auto._nextFastForward() !== null) return false

    // a run in flight is work worth waiting for. a head merely ahead is not: a
    // head inside the gap would never inflate, so it would hold the slot for good
    if (this.auto._ffEnabled) {
      for (const ff of this.fastForwards.values()) {
        if (ff.inflating !== null) return false
      }
    }

    return true
  }

  // a slot that costs no progress: a head we hold whole and nobody is using
  _isIdleVictim(w) {
    const local = this.auto.local.key
    const rotation = this.auto._updateLocalCore

    if (w === this.localWriter || b4a.equals(w.key, local)) return false
    // a local key waiting for its rotation becomes the local writer
    if (rotation !== null && b4a.equals(w.key, rotation.key)) return false
    // a head whose place in the current system we do not know yet
    if (!w.isHead || w.isFrozen || w.systemHead === null || w.discovery !== null) return false
    if (w.waiting !== null || w.opening > 0 || w.latestRequested > w.latestLength) return false
    // a latest read still deciding whether it vouches for a fast-forward
    if (w.evaluating > 0) return false
    if (w.core === null || !w.isIdle()) return false
    if (w.length < w.core.length || w.length < w.hintedLength || w.bufferedLength > w.length) {
      return false
    }
    // the hint is a head we have not taken yet, not one to drop
    if (this.auto._wakeup.hints.has(w.id)) return false

    return true
  }

  // closing this writer must not leave a candidate that still has work without
  // an owner. an extra owner can go, the last ref is the one to keep
  _canRelease(w) {
    if (!this.auto._ffEnabled) return true

    const ff = w.fastForward
    return ff === null || !ff.needsOwner() || ff.refs > 1
  }

  // the list was collected earlier: keep popping for the same refusal until a
  // victim still has an owner to spare, checked again right before its close
  _nextVictim(victims) {
    while (victims.length > 0) {
      const victim = victims.pop()
      if (this._canRelease(victim)) return victim
    }

    return null
  }

  // a head we hold whole, or whose exact tip block we still have, can be
  // dropped as a session but still has to be announceable. contiguousLength is
  // only the whole prefix: a sparse head may have a hole below its tip
  _retainHead(w, length) {
    if (length < 1 || w.core === null) return
    if ((w.core.contiguousLength || 0) < length && !hasBlock(w.core, length - 1)) return

    this.reclaimed.set(w.id, { key: b4a.from(w.key), length })
  }

  // the exact tip block, read straight from storage without opening a core
  // session. one block is small next to a Hypercore session, and only heads
  // without a whole contiguous prefix get here
  async _hasStoredBlock(discoveryKey, index) {
    const storage = await this.auto.store.storage.resumeCore(discoveryKey)

    if (storage === null) return false

    try {
      const rx = storage.read()
      const block = rx.getBlock(index)
      rx.tryFlush()
      return (await block) !== null
    } finally {
      await storage.close()
    }
  }

  _holdsHead(head, info, discoveryKey) {
    if (info === null) return false
    if (info.hints && info.hints.contiguousLength >= head.length) return true

    // a length is metadata until the exact tip block is in local storage
    if (!info.head || info.head.length < head.length) return false

    return this._hasStoredBlock(discoveryKey, head.length - 1)
  }

  // boot opens only until the cap: the current heads left without a session may
  // still be on disk. one batched storage read says which can be served, and
  // only the ones without a whole local prefix need an exact tip block read
  async restoreInactiveHeads() {
    const heads = []

    for (const head of this.auto.system.heads) {
      if (head.length < 1 || this.has(head.key)) continue
      heads.push(head)
    }

    if (heads.length === 0) return

    const discoveryKeys = heads.map((head) => crypto.discoveryKey(head.key))
    const infos = await this.auto.store.storage.getInfos(discoveryKeys, {
      auth: false,
      head: true,
      hints: true
    })

    for (let i = 0; i < heads.length; i++) {
      const { key, length } = heads[i]
      if (this.has(key)) continue
      if (!(await this._holdsHead(heads[i], infos[i] || null, discoveryKeys[i]))) continue

      this.reclaimed.set(b4a.toHex(key), { key: b4a.from(key), length })
    }
  }

  _systemHeadLengths() {
    const lengths = new Map()
    for (const head of this.auto.system.heads) lengths.set(b4a.toHex(head.key), head.length)
    return lengths
  }

  // only a settled system may drop coordinates: undo/replay takes a head out of
  // system.heads for a few turns and puts it back. a sparse retained length is
  // never clamped to a shorter coordinate its local storage may not serve
  _pruneReclaimed() {
    if (this.reclaimed.size === 0) return

    const heads = this._systemHeadLengths()

    for (const [id, rec] of this.reclaimed) {
      if (heads.get(id) !== rec.length) this.reclaimed.delete(id)
    }
  }

  // what a lookup may speak for now, without treating a transient absence as a
  // merge: the map itself is only pruned by the stable refresh above
  *reclaimedHeads() {
    if (this.reclaimed.size === 0) return

    const heads = this._systemHeadLengths()

    for (const [id, rec] of this.reclaimed) {
      if (heads.get(id) !== rec.length) continue
      yield { key: rec.key, length: rec.length }
    }
  }

  // a refused wait is retried on the next drain. protection that clears on its
  // own is one reason to ask for one, and whether the next drain can admit it
  // is the scheduler's call, not this hint's
  retryRefused() {
    for (const entries of this.triggers.waiting.values()) {
      for (const entry of entries) {
        if (!entry.refused || !this.triggers.active(entry)) continue
        this.auto.bumpSoon()
        return true
      }
    }

    return false
  }

  add(key) {
    const id = b4a.toHex(key)

    // a session takes over the advertisement from the retained coordinates
    this.reclaimed.delete(id)

    let w = this.active.get(id)
    if (w) return w

    w = new Writer(this, key, id)
    this.active.set(id, w)

    // a wait refused at the cap is handed its work as the writer is admitted,
    // whichever source admits it
    const refused = this.triggers.get(id)

    if (refused !== null) {
      for (const entry of refused) {
        if (!entry.refused) continue
        entry.refused = false
        // membership discovery announces once, an ordinary prerequisite links
        if (entry.announce) {
          entry.consumed = true
          w.announce(entry.length)
        } else {
          w.link(entry.length)
        }
      }
    }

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

    let best = null

    for (const ff of this.fastForwards.values()) {
      if (!WriterFastForward.isLandable(this.auto, ff.inflated)) continue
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

    // the candidates a move held back get their turn
    this.rankFastForwards()
  }

  wakeup(key, length) {
    const added = this.get(key) === null
    const w = this.track(key)

    if (w === null) return

    // peers do not get to drive our own writer, a head of it we did not write still counts
    if (w === this.localWriter) {
      w._updateLatest()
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

    // merged, moved or grown past: nothing stale survives the system heads
    this._pruneReclaimed()

    const closing = []

    for (const w of this.active.values()) {
      w.isHead = w._isSystemHead()

      // peers fetch heads from us, so a head always has its core loaded
      if (w.isHead && w.core === null) closing.push(w._openCore())
      else w._updateActivity()

      // reset by a move, not judged before it has seen the system we moved to
      if (w === this.localWriter || w.opening > 0 || w.systemHead === null) continue

      const evaluating = w.evaluating > 0
      if (w.isFrozen || (!w.isHead && w.isIdle() && !evaluating && this._canRelease(w))) {
        closing.push(w.close())
      }
    }

    await Promise.all(closing)
    closing.length = 0

    // cleanup may have made room for a wait an untrusted peer refused at the
    // cap. add hands the refusal to whatever it admits, so only what is still
    // refused needs another attempt. one pass, no awaits between a victim's
    // close (it deletes the slot synchronously) and the add
    const refused = []

    for (const entries of this.triggers.waiting.values()) {
      for (const entry of entries) {
        if (entry.refused) refused.push(entry)
      }
    }

    if (refused.length === 0) return

    if (this.trusted) {
      for (const entry of refused) {
        if (this.triggers.active(entry)) this.track(b4a.from(entry.id, 'hex'))
      }

      return
    }

    // the victims a handoff may take, gathered once: closing and admitting does
    // not add any of them back while the scan runs
    let victims = null
    let headLengths = null

    for (const entry of refused) {
      if (!entry.refused || !this.triggers.active(entry) || this.has(entry.id)) continue

      // a trusted candidate admitted by add() can leave an untrusted reader
      // above the cap, so room has to go back below it, not just up to it. at
      // the cap only real fast-forward work waits
      if (this.active.size >= this.maxUntrustedWriters) {
        if (!this._canReclaim()) break

        if (victims === null) {
          victims = []
          for (const w of this.active.values()) {
            if (this._isIdleVictim(w)) victims.push(w)
          }
        }

        // remove and reserve in one turn, without an await: each close deletes
        // its slot synchronously, so the add lands as soon as enough are gone
        while (this.active.size >= this.maxUntrustedWriters) {
          const victim = this._nextVictim(victims)
          if (victim === null) break

          // the coordinates outlive the session, so a peer can still find it.
          // one map for the whole scan keeps this out of O(writers * heads)
          if (headLengths === null) headLengths = this._systemHeadLengths()

          this._retainHead(victim, headLengths.get(victim.id) || 0)

          closing.push(victim.close())
        }

        if (this.active.size >= this.maxUntrustedWriters) break
      }

      this.track(b4a.from(entry.id, 'hex'))
    }

    await Promise.all(closing)
  }

  async moved() {
    this.reset()

    const flushes = this.auto.system.flushes

    for (const ff of this.fastForwards.values()) {
      if (ff.inflated !== null && ff.inflated.flushes <= flushes) ff.inflated = null
      if (ff.inflating !== null && ff.head.op.views.flushes <= flushes) ff.cancel()
    }

    await this.updateLocalState()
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
    this.prerequisites = null
    this.prerequisitesAt = -1
    this.backlog = 0

    this.bufferedLength = 0

    // told by a peer, making its tip a head, or by a link, making it a dependency
    this.announcedLength = 0
    this.linkedLength = 0

    this.queue = []
    this.flushedLength = 0

    this.discovery = null
    this.evaluating = 0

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
  }

  get appending() {
    return this.queue.length > 0
  }

  cursor() {
    return Math.max(this.length, this.bufferedLength)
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

  announce(length) {
    // by getting any length we usually get the best one
    if (length < 1) length = 1
    if (length <= this.announcedLength) return false

    this.announcedLength = length
    this.bump()

    return true
  }

  link(length) {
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

    this._clearPrerequisites()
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
    this._clearPrerequisites()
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
    const reference = auto._workingView.view
    const latest = this.latest
    const length = this.latestLength

    if (latest === null) return

    // acquired before the first await and held through discovery, the hook and
    // its reads: a reclaim here would unref the candidate this read is about to
    // vouch for. overlapping reads count, the last one releases
    this.evaluating++

    try {
      let head = firstStamp(latest) || { key: this.key, length }

      // a stamped head counts if its key is trusted, or its author is
      let trusted =
        (await auto.trusted.isTrusted(head.key, reference)) ||
        (await auto.trusted.isTrusted(this.key, reference))

      // a newer latest read may have replaced this one while the lookups ran.
      // it may neither open the old discovery nor vouch for its head
      if (!this._evaluates(latest)) return

      // the hook may still vouch for a head, its word is final
      if (!trusted && latest.views !== null) {
        head = await this._signalledHead(latest, reference)
        // the discovery settles asynchronously: a newer head may have been
        // accepted in the meantime, and ownership belongs to that one
        if (!this._evaluates(latest)) return
        trusted = head !== null
      }

      if (head === null || !trusted) return

      if (this.fastForward !== null && !b4a.equals(this.fastForward.key, head.key)) {
        this.writers.unrefFastForward(this.fastForward)
        this.fastForward = null
      }

      if (this.fastForward === null) this.fastForward = this.writers.refFastForward(head.key)

      this.fastForward.hint(head.length)
    } finally {
      this.evaluating--
      // the read may have been the only protection a refused dependency waited
      // on, and it is gone whether a candidate was found, none was, or it threw
      if (this.evaluating === 0) this.writers.retryRefused()
    }
  }

  // overlapping latest reads are allowed: only the newest, still-open one may
  // open a discovery or take a candidate over
  _evaluates(latest) {
    return !this.isClosed && this.latest === latest
  }

  async _signalledHead(oplog, reference) {
    const auto = this.writers.auto

    // a newer head takes over, the hook's reads through the old view fail
    this._closeDiscovery()

    const opened = auto.openViewAt({ op: oplog })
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
    this._clearPrerequisites()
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
      this._clearPrerequisites()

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
          // something we apply links this node, and what it links may be what
          // lets it in. loaded, not held for us: we cannot go with it
          if (node.length <= this.linkedLength) {
            this._updatePrerequisites(await this._missingLinks(node))
          } else {
            this._clearPrerequisites()
          }

          return
        }

        this._clearPrerequisites()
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
    for (const link of missing) {
      const w = this.writers.track(link.key)
      if (w !== null) w.link(link.length)
      // the wait remembers a refused first link, for refresh to retry later
      else if (link === missing[0]) this.waiting.refused = true
    }

    this.isLinked = missing.length === 0
  }

  // a not-yet-added node's links are discovery, not an ordered wait: every
  // one may carry the grant, so each is announced and remembered on its own
  _updatePrerequisites(missing) {
    const cursor = this.cursor()

    if (this.prerequisites === null || this.prerequisitesAt !== cursor) {
      this._clearPrerequisites()
      this.prerequisites = []
      this.prerequisitesAt = cursor
    }

    const links = new Map()
    for (const link of missing) {
      const id = b4a.toHex(link.key)
      if (!links.has(id)) links.set(id, link)
    }

    // one entry per missing link, keyed once: drop what applied or was
    // triggered since the last look
    const known = new Map()

    for (const entry of this.prerequisites) {
      if (links.has(entry.id) && this.writers.triggers.active(entry)) known.set(entry.id, entry)
      else this.writers.triggers.remove(entry)
    }

    const prerequisites = []

    for (const [id, link] of links) {
      let entry = known.get(id)

      if (entry === undefined) {
        entry = this.writers.triggers.add(id, link.length, this)
        entry.announce = true
      }

      prerequisites.push(entry)

      // refused waits are refresh's business, consumed ones must not reopen
      if (entry.refused || entry.consumed) continue

      const w = this.writers.track(link.key)

      if (w === null) entry.refused = true
      else {
        entry.consumed = true
        w.announce(link.length)
      }
    }

    this.prerequisites = prerequisites
  }

  _clearPrerequisites() {
    if (this.prerequisites === null) return

    for (const entry of this.prerequisites) this.writers.triggers.remove(entry)

    this.prerequisites = null
    this.prerequisitesAt = -1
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

    // nodes being flushed left the queue, the core counts them once they land
    const length = Math.max(this.core.length, this.flushedLength) + this.queue.length + 1
    const node = new Node(this.core, length, oplog, 0)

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
  }

  removeWaiting() {
    if (this.waiting === null) return
    this.writers.triggers.remove(this.waiting)
    this.waiting = null
  }
}

// the live local bitfield, not a length the core merely knows about
function hasBlock(core, index) {
  const bitfield = (core.core && core.core.bitfield) || core.bitfield
  if (bitfield === null || bitfield === undefined) return false
  return bitfield.get(index)
}

function firstStamp(oplog) {
  const stamps = oplog.trusted
  return stamps && stamps.length > 0 ? stamps[0] : null
}

function sameHead(a, b) {
  return a && b && a.length === b.length && b4a.equals(a.key, b.key)
}

function linksOf(node) {
  return node.witness ? node.links.concat(node.witness.link) : node.links
}

function tailOf(entry) {
  return entry.tail
}

exports.ActiveWriters = ActiveWriters
exports.Writer = Writer
