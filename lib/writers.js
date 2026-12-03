const b4a = require('b4a')
const Signal = require('signal-promise')
const safetyCatch = require('safety-catch')
const encoding = require('./encoding.js')
const Triggers = require('./triggers.js')
const topo = require('./topo.js')
const WriterFastForward = require('./fast-forward.js')
const { MAPPED_AUTOBEE_VERSION } = require('./constants.js')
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

// a trusted wakeup owns at most two direct candidates: the first admitted keeps
// its seat while the second rotates under pressure
const MAX_DIRECT_FAST_FORWARDS = 2

// one bounded retry for a coordinate that pressure displaced, or a landing
// follow-up that missed its reselection
const DIRECT_RETRY_DELAY = 1000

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
    this.hintedFastForwards = new Set()
    // one displaced coordinate may be retried once, never queued
    this.directRetryTimeout = DIRECT_RETRY_DELAY
    this._directRetry = null
    // the bounded nominations an undo carries across the view it invalidated
    this._undoNominations = null
    // the candidate the drain is landing, protected until its cleanup
    this.landing = null

    this.moving = null
    this.isClosed = false

    this._setLocal(auto.local)
  }

  get size() {
    return this.active.size
  }

  // the first admitted direct candidate, kept while it competes
  get hintedFastForward() {
    for (const ff of this.hintedFastForwards) return ff
    return null
  }

  _isPinned(key) {
    const trusted = this.auto.trusted
    return !!(trusted && trusted.isPinned && trusted.isPinned(key))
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
    this.isClosed = true
    this.hintedFastForwards.clear()
    this._cancelDirectRetry()
    this._undoNominations = null
    this.landing = null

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

  // an inflated head can move us: it is ahead of the system we applied, or a
  // landing from the new generation with enough flushes behind it
  _isLandable(inflated) {
    const sys = this.auto.system
    // an apply round that undid work is still ranked against the flush count
    // the system had before the undo: only a head ahead of that moves us on
    const flushes = Math.max(sys.flushes, this.auto._undoFloor ?? 0)

    const landing =
      sys.version < MAPPED_AUTOBEE_VERSION && inflated.version >= MAPPED_AUTOBEE_VERSION

    if (landing) {
      if (inflated.flushes < flushes - WriterFastForward.MIN_GAP) return false
    } else if (inflated.flushes <= flushes) {
      // apply ran meanwhile, it no longer moves us forward enough
      return false
    }

    // an old head is never landed on from the new generation or while the remap commits
    const old = inflated.version < MAPPED_AUTOBEE_VERSION
    if (old && !sys.isGenesis() && (this.auto.remapped || this.auto.committing)) return false

    return true
  }

  nextFastForward() {
    const moving = this.moving

    if (moving !== null) return moving.inflated !== null ? moving : null

    let best = null

    for (const ff of this.fastForwards.values()) {
      if (ff.inflated === null || !this._isLandable(ff.inflated)) continue

      if (best === null || ff.inflated.flushes > best.inflated.flushes) best = ff
    }

    return best
  }

  async fastForwarded(ff, reached = null) {
    if (ff === this.moving) {
      this.moving = null
      ff.close()
    }

    this._pruneDirect()

    // a landing consumes the direct ref for the coordinate it reached: newer
    // requested, fetched or decoded work keeps it
    if (
      reached !== null &&
      this.hintedFastForwards.has(ff) &&
      this._directConsumed(ff, reached.length)
    ) {
      this._releaseDirect(ff)
    }

    // a landing at or past a deferred coordinate spends its retry
    if (reached !== null) this._settleDirectRetry(ff.key, reached.length)

    await this.moved()

    // the candidates a move held back get their turn
    this.rankFastForwards()

    // a landing may have cancelled the only run a deadline was waiting for, or
    // taken away ready work: settle every expired seat now that cleanup is done
    for (const candidate of [...this.hintedFastForwards]) {
      const watcher = candidate.directWatcher
      if (watcher !== null && watcher.expired) this._expireDirect(watcher, true)
    }
  }

  _directFastForward(key) {
    const id = b4a.toHex(key)

    for (const ff of this.hintedFastForwards) {
      if (ff.id === id) return ff
    }

    return null
  }

  _directConsumed(ff, length) {
    const watcher = ff.directWatcher
    if (watcher === null) return true

    // expiry compares the signed tip with the latest landing, not the one that
    // started the grace
    if (length > watcher.landed) watcher.landed = length

    // the signed goal was reached: the seat is spent and its grace is moot
    if (watcher.openingHint !== 0 && watcher.openingHint <= watcher.landed) {
      watcher._fulfilHint()
    }

    // one fixed grace runs from the first landing an outstanding hint outlives,
    // even when signed work beyond that landing was already read
    if (watcher.openingHint > watcher.landed) watcher.graceFor()

    // after the deadline, only work that can actually land keeps the seat
    if (watcher.expired) return !this._directPending(ff, watcher)

    // a newer signed tip keeps the seat: its landing is still due
    if (ff.head !== null && ff.head.length > watcher.landed) return false
    if (watcher.core !== null && watcher.core.length > watcher.landed) return false

    // no outstanding hint: the reached signed tip spends the seat
    if (watcher.openingHint === 0) return true

    // an outstanding hint keeps the one deadline already running
    return watcher.grace === null
  }

  // the grace expired: a signed length alone says nothing about whether a
  // landing remains possible, so only real pending or ready work keeps the seat
  _expireDirect(watcher, settled = false) {
    const ff = watcher.ff
    if (ff.directWatcher !== watcher || !this.hintedFastForwards.has(ff)) return

    // the landing that is cleaning up decides with its final coordinate
    if (!settled && this.landing === ff) return

    if (this._directPending(ff, watcher)) return

    this._releaseDirect(ff)
  }

  _directPending(ff, watcher) {
    // a legitimate newer signed tip is still being read
    if (watcher.reading && watcher.core !== null && watcher.core.length > watcher.landed) {
      return true
    }

    // an inflation for a newer head in flight re-checks itself when it settles
    if (
      ff.inflating !== null &&
      !ff.inflating.cancelled &&
      ff.inflating.head.length > watcher.landed
    ) {
      return true
    }

    // a ready head beyond the latest landing is usable even when another
    // candidate ranks above it
    return this._directReady(ff, watcher)
  }

  _directReady(ff, watcher) {
    const inflated = ff.inflated
    if (inflated === null || inflated.length <= watcher.landed) return false

    return this._isLandable(inflated)
  }

  _pruneDirect() {
    for (const ff of this.hintedFastForwards) {
      if (ff.isClosed) this._releaseDirect(ff)
    }
  }

  _releaseDirect(ff, invalidate = false) {
    if (!this.hintedFastForwards.delete(ff)) return false
    // the candidate may still be owned by an ordinary stamp or writer
    ff.detachDirect(invalidate)
    this.unrefFastForward(ff)
    return true
  }

  // at the bound the challenger makes way for a fresh key, unless the drain
  // would land it as it is: a real candidate is never displaced for an
  // unvalidated one, and the first admitted one keeps discovery from stalling
  _overflowDirect() {
    let first = true
    let challenger = null

    for (const ff of this.hintedFastForwards) {
      if (first) {
        first = false
        continue
      }

      // a candidate the drain is landing (or its reselection) may still have
      // a follow-up in flight
      if (this.landing !== null && b4a.equals(ff.key, this.landing.key)) return null

      challenger = ff
      break
    }

    if (challenger === null) return null

    const ready = this.nextFastForward()
    if (ready === challenger || ready === this.hintedFastForward) return null

    return challenger
  }

  wakeup(key, length) {
    const added = this.get(key) === null
    const w = this.track(key)

    if (w === null) {
      // a trusted key may still carry us past the cap without becoming a Writer
      if (length > 0) this._hintFastForward(key, length).catch(safetyCatch)
      return
    }

    // peers do not get to drive our own writer, a head of it we did not write still counts
    if (w === this.localWriter) {
      w._updateLatest()
      return
    }

    if (!w.announce(length) && added) w.bump()
  }

  // a hint the system has already seen may still name a trusted author whose
  // signed head moved on: at the cap that nominates the key, never a Writer
  nominate(key, length) {
    if (this.trusted || this.has(key) || this.active.size < this.maxUntrustedWriters) return
    this._hintFastForward(key, length).catch(safetyCatch)
  }

  async _hintFastForward(key, length, token = null) {
    if (this.isClosed || !this.auto._ffEnabled) return
    if (!Number.isSafeInteger(length) || length < 1) return

    // a nomination carried across an undo is not the one retry token: it is
    // never cancelled by the slot and carries its own hint and budget
    const retry = token !== null && token.seat !== true

    // a hint received during a landing still names that landing when its trust
    // check outlives the cleanup: the coordinate is deferred, never dropped
    const landing = this.landing
    const landingKey = landing !== null && b4a.equals(landing.key, key)

    this._pruneDirect()

    let ff = this._directFastForward(key)

    if (ff === null) {
      let trusted = false
      const epoch = this.auto.trusted.epoch

      try {
        trusted = !!(await this.auto.trusted.isTrusted(key, this.auto._workingView.view))
      } catch (err) {
        safetyCatch(err)
        return
      }

      // a cached or in-flight answer from before a clear is not admitted
      if (epoch !== undefined && epoch !== this.auto.trusted.epoch && !this._isPinned(key)) return
      if (!trusted || this.isClosed) return
      // cancelled while the trust check waited: no seat and no candidate
      if (retry && this._directRetry !== token) return

      // the lookup may have been overtaken while it waited, own the key once
      this._pruneDirect()
      ff = this._directFastForward(key)
    }

    if (ff !== null) {
      const carried = this._mergeDirectCarry(token, this._takeDirectRetry(key))
      if (carried !== null && carried.length > length) length = carried.length
      if (!ff.isClosed) ff.announceDirect(length)
      this._carryNomination(ff, carried)
      this.rankFastForwards()
      return
    }

    if (this.hintedFastForwards.size >= MAX_DIRECT_FAST_FORWARDS) {
      const displaced = this._overflowDirect()
      if (displaced !== null) {
        // a retry that displaces never schedules another retry: one bounded
        // attempt is all a displaced candidate gets, no ping-pong
        if (token === null) this._deferDirect(displaced)
        this._releaseDirect(displaced)
      }
    }

    if (this.hintedFastForwards.size >= MAX_DIRECT_FAST_FORWARDS) {
      const pending = this._directRetry
      const sameKey = pending !== null && b4a.equals(pending.key, key)

      // a pending coordinate coalesces its newer length; a landing follow-up
      // may take the one slot from an unrelated retry that would lose it
      if (landingKey || sameKey) {
        this._deferDirectAt(key, length, { landing: landingKey })
      }
      return
    }

    const carried = this._mergeDirectCarry(token, this._takeDirectRetry(key))
    if (carried !== null && carried.length > length) length = carried.length

    ff = this.refFastForward(key)
    this.hintedFastForwards.add(ff)
    ff.announceDirect(length)
    this._carryNomination(ff, carried)
    this.rankFastForwards()
  }

  // a restored seat and a coalescing retry combine their hint, deadline and
  // budget instead of one replacing the other: only a retry token that drove
  // this admission, or a restored seat already spent, consumes the budget
  _mergeDirectCarry(token, pending) {
    const retried = token !== null && (token.seat !== true || token.retried === true)

    if (pending === null) return token === null ? null : { ...token, retried }
    if (token === null) return pending

    return {
      key: token.key,
      length: Math.max(token.length, pending.length),
      deadline:
        token.deadline > 0 && (pending.deadline === 0 || token.deadline < pending.deadline)
          ? token.deadline
          : pending.deadline,
      landed: Math.max(token.landed || 0, pending.landed || 0),
      retried
    }
  }

  _carryNomination(ff, carried) {
    const watcher = ff.directWatcher
    if (carried === null || watcher === null) return

    if (carried.retried === true) watcher.retried = true
    this._restoreDirectGrace(ff, carried)
  }

  // a pressure-displaced seat gets one retry, whoever else owns its candidate:
  // another ref is not necessarily a moving signed-tip watcher. The retry keeps
  // that seat's own budget and the deadline it had left.
  _deferDirect(ff) {
    if (this.isClosed || !this.auto._ffEnabled) return

    const watcher = ff.directWatcher

    // this seat already spent the one retry, or it has a head that will land
    if (watcher !== null && watcher.retried) return
    if (ff.inflated !== null && this._isLandable(ff.inflated)) return

    this._deferDirectAt(ff.key, this._directRetryLength(ff), {
      deadline: watcher !== null ? watcher.deadline : 0,
      landed: watcher !== null ? watcher.landed : 0
    })
  }

  _deferDirectAt(
    key,
    length,
    { landing = false, deadline = 0, landed = 0, timeout = this.directRetryTimeout, due = 0 } = {}
  ) {
    if (this.isClosed || !this.auto._ffEnabled) return
    if (!Number.isSafeInteger(length) || length < 1) return

    const pending = this._directRetry

    if (pending !== null) {
      // the same coordinate coalesces without losing its higher length, the
      // earliest deadline or the furthest signed length reached
      if (b4a.equals(pending.key, key)) {
        if (length > pending.length) pending.length = length
        if (deadline > 0 && (pending.deadline === 0 || deadline < pending.deadline)) {
          pending.deadline = deadline
        }
        if (landed > pending.landed) pending.landed = landed
        // a restored coordinate hands over its original absolute due: the
        // earlier one wins and re-arms only a timer that is still scheduled
        if (due > 0 && due < pending.due) {
          pending.due = due
          if (pending.timer !== null) {
            clearTimeout(pending.timer)
            this._armDirectRetry(pending)
          }
        }
        return
      }

      // the slot holds one coordinate: only a landing follow-up takes it over,
      // as it has nowhere else to go
      if (!landing) return
      this._cancelDirectRetry()
    }

    const entry = {
      key,
      length,
      deadline,
      landed,
      due: due > 0 ? due : Date.now() + Math.max(0, timeout),
      timer: null
    }
    this._armDirectRetry(entry)

    this._directRetry = entry
  }

  _armDirectRetry(entry) {
    const remaining = Math.max(0, entry.due - Date.now())
    entry.timer = setTimeout(() => this._retryDirect(entry), remaining)
    if (entry.timer.unref) entry.timer.unref()
  }

  _directRetryLength(ff) {
    const watcher = ff.directWatcher
    if (watcher === null) return 1

    const signed = watcher.core !== null ? watcher.core.length : 0

    return Math.max(watcher.hint, signed, 1)
  }

  _retryDirect(entry) {
    if (this._directRetry !== entry) return

    // the attempt is no longer scheduled: a same-key handoff may move its due
    // while the trust check runs, but it never starts a second attempt
    if (entry.timer !== null) clearTimeout(entry.timer)
    entry.timer = null

    if (this.isClosed || !this.auto._ffEnabled) {
      this._cancelDirectRetry()
      return
    }
    if (this._directFastForward(entry.key) !== null) {
      this._cancelDirectRetry()
      return
    }

    // the one token stays in place across the async trust check, so a second
    // retry is never captured and close/undo/new admission can cancel it
    this._hintFastForward(entry.key, entry.length, entry)
      .catch(safetyCatch)
      .finally(() => {
        if (this._directRetry === entry) this._cancelDirectRetry()
      })
  }

  // the retry token is one slot: take it only when this key actually gets a
  // seat, so a cancelled retry can never admit a candidate afterwards
  _takeDirectRetry(key) {
    const pending = this._directRetry
    if (pending === null || !b4a.equals(pending.key, key)) return null

    clearTimeout(pending.timer)
    this._directRetry = null

    return pending
  }

  // a displaced or restored seat keeps the earlier of the one deadline it had
  // and any already running: the window is never renewed, and a deadline that
  // already passed is restored as expired so the settled seat cleans itself up
  _restoreDirectGrace(ff, pending) {
    if (pending === null) return

    const watcher = ff.directWatcher
    if (watcher === null) return

    // work this seat already landed is not pending again after the retry
    if (pending.landed > watcher.landed) watcher.landed = pending.landed
    if (pending.deadline === 0) return
    if (watcher.deadline !== 0 && watcher.deadline <= pending.deadline) return

    watcher.graced = true
    watcher.deadline = pending.deadline

    const remaining = pending.deadline - Date.now()
    if (remaining <= 0) {
      watcher._cancelGrace()
      watcher.expired = true
      return
    }

    watcher._armGrace(remaining)
  }

  // a landing at or past the deferred coordinate spends its retry
  _settleDirectRetry(key, length) {
    const pending = this._directRetry
    if (pending === null) return
    if (length < pending.length || !b4a.equals(pending.key, key)) return

    this._cancelDirectRetry()
  }

  _cancelDirectRetry(key) {
    const pending = this._directRetry
    if (pending === null) return
    if (key !== undefined && !b4a.equals(pending.key, key)) return

    clearTimeout(pending.timer)
    this._directRetry = null
  }

  // an undo invalidated the view: release every direct seat admitted from it,
  // including one already detached while an ordinary owner kept the candidate,
  // and scrub whatever only a direct read contributed. Pins, ordinary
  // ownership and the last ordinary head stay. While the view pauses, a bounded
  // descriptor of each seat and of the one deferred retry is kept so the
  // restored view, not the old trust answer, decides again.
  invalidateDirect() {
    const paused = !!(this.auto.trusted && this.auto.trusted.paused)
    const pending = this._directRetry

    this._cancelDirectRetry()
    this._undoNominations =
      paused && !this.isClosed ? this._nominateDirect(this._undoNominations, pending) : null

    if (this.isClosed) return

    for (const ff of this.fastForwards.values()) {
      if (this._isPinned(ff.key)) continue
      if (this.hintedFastForwards.has(ff)) this._releaseDirect(ff, true)
      else ff.resetDirect()
    }
  }

  // at most two nonpinned seats and the one deferred retry survive the pause:
  // a second undo merges into what the first has not settled yet, and the bound
  // is checked before an insertion so a repeated undo can never grow it
  _nominateDirect(previous, pending) {
    const seats = previous !== null ? previous.seats : new Map()
    const retry =
      pending !== null
        ? { key: pending.key, length: pending.length, deadline: pending.deadline, due: pending.due }
        : (previous?.retry ?? null)

    for (const ff of this.hintedFastForwards) {
      if (this._isPinned(ff.key)) continue

      const watcher = ff.directWatcher
      const hint = watcher !== null ? Math.max(watcher.hint, watcher.openingHint) : 0
      const deadline = watcher !== null ? watcher.deadline : 0
      const retried = watcher !== null && watcher.retried
      const known = seats.get(ff.id)

      if (known !== undefined) {
        if (hint > known.length) known.length = hint
        if (deadline > 0 && (known.deadline === 0 || deadline < known.deadline)) {
          known.deadline = deadline
        }
        if (retried) known.retried = true
        continue
      }

      if (seats.size >= MAX_DIRECT_FAST_FORWARDS) continue
      seats.set(ff.id, { key: ff.key, length: hint, deadline, landed: 0, retried, seat: true })
    }

    if (seats.size === 0 && retry === null) return null

    return { seats, retry }
  }

  // the restored view is current: the one retry is re-armed at its original
  // due, because it is not a seat and checks the new trust when it fires. The
  // seats go through the shared hint path independently, so one hanging answer
  // holds neither the other seat nor the apply or the close.
  reauthorizeDirect() {
    const state = this._undoNominations
    if (state === null || this.isClosed || !this.auto._ffEnabled) return

    const retry = state.retry
    state.retry = null

    if (retry !== null) {
      const live = this._directFastForward(retry.key)

      if (live !== null) {
        // a pinned wakeup may already own the key: coalesce the coordinate
        // into that fresh seat without spending its own retry budget
        const seat = { ...retry, seat: true, retried: false }
        this._hintFastForward(retry.key, retry.length, seat).catch(safetyCatch)
      } else {
        this._deferDirectAt(retry.key, retry.length, {
          deadline: retry.deadline,
          due: retry.due
        })
      }
    }

    for (const [id, seat] of state.seats) {
      this._hintFastForward(seat.key, seat.length, seat)
        .catch(safetyCatch)
        .finally(() => {
          if (this._undoNominations !== state) return
          state.seats.delete(id)
          if (state.seats.size === 0) this._undoNominations = null
        })
    }

    if (state.seats.size === 0) this._undoNominations = null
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

    for (const ff of this.fastForwards.values()) {
      if (ff.inflated !== null && ff.inflated.flushes <= flushes) ff.inflated = null
      // the run holds the flushes it was started from: an undo may have reset
      // the head that started it out from under it already
      if (ff.inflating !== null && ff.inflating.flushes <= flushes) ff.cancel()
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
    this.backlog = 0

    this.bufferedLength = 0

    // told by a peer, making its tip a head, or by a link, making it a dependency
    this.announcedLength = 0
    this.linkedLength = 0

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
    let reference = auto._workingView.view
    let epoch = auto.trusted.epoch

    let head = firstStamp(this.latest) || { key: this.key, length: this.latestLength }

    // a stamped head counts if its key is trusted, or its author is
    let trusted =
      (await auto.trusted.isTrusted(head.key, reference)) ||
      (await auto.trusted.isTrusted(this.key, reference))

    // the hook may still vouch for a head, its word is final
    if (!trusted && !this.isClosed && this.latest.views !== null) {
      // the answers above may have spanned an undo: retry against the restored
      // view, or the new epoch would cache a head it never verified
      if (epoch !== auto.trusted.epoch) {
        reference = auto._workingView.view
        epoch = auto.trusted.epoch
      }

      head = await this._signalledHead(reference)
      trusted = head !== null
    }

    if (head === null || !trusted || this.isClosed) return

    // an answer that started before an undo may not create ordinary ownership
    if (epoch !== undefined && epoch !== auto.trusted.epoch) {
      if (!this.writers._isPinned(head.key) && !this.writers._isPinned(this.key)) return
    }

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
            for (const link of await this._missingLinks(node)) {
              const w = this.writers.track(link.key)
              if (w !== null) w.announce(link.length)
            }
          }

          return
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
    for (const link of missing) {
      const w = this.writers.track(link.key)
      if (w !== null) w.link(link.length)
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
