const ReadyResource = require('ready-resource')
const ReadyGuard = require('ready-guard')
const b4a = require('b4a')
const safetyCatch = require('safety-catch')
const Hyperbee = require('hyperbee2')
const ID = require('hypercore-id-encoding')
const Signal = require('signal-promise')
const Wakeup = require('./lib/wakeup.js')
const Hypercore = require('hypercore')
const crypto = require('hypercore-crypto')
const c = require('compact-encoding')
const asserts = require('./lib/asserts.js')
const boot = require('./lib/boot.js')
const {
  MAPPED_AUTOBEE_VERSION,
  MAPPED_MANIFEST_VERSION,
  DEFAULT_MANIFEST_VERSION
} = require('./lib/constants.js')

const { resolveWeight, currentWeight } = require('./lib/witness.js')
const encoding = require('./lib/encoding.js')
const { AutobeeEncryption, WriterEncryption, ViewEncryption } = require('./lib/encryption.js')
const System = require('./lib/system.js')
const ApplyCalls = require('./lib/apply-calls.js')
const { LocalMailbox } = require('./lib/mailbox.js')
const topo = require('./lib/topo.js')
const { ActiveWriters } = require('./lib/writers.js')
const TrustedPeers = require('./lib/trusted.js')
const { Remapper, recoveryPeersConfigured } = require('./lib/remap.js')
const ApplyView = require('./lib/apply-view.js')
const UpdateChanges = require('./lib/updates.js')
const migrations = require('./lib/migrations.js')

const EMPTY_HEAD = { length: 0, key: null }
const DEFAULT_ACK_THRESHOLD = 32
const INTERRUPT = new Error('Apply interrupted')

module.exports = class Autobee extends ReadyResource {
  constructor(store, key = null, handlers = {}) {
    super()

    if (isObject(key)) {
      handlers = key
      key = null
    }

    const {
      name = null,
      encrypted,
      encryptionKey,
      viewName = 'view',
      bootstrapWeight = 2
    } = handlers

    this.encrypted = encrypted === true || !!encryptionKey
    this.bootstrapWeight = bootstrapWeight

    this.getSystemEncryption = this._getEncryptionProvider.bind(this, '_system')
    this.getViewEncryption = this._getEncryptionProvider.bind(this, viewName)

    const beeStore = store.session()
    const bee = new Hyperbee(beeStore, {
      core: beeStore.get({ preload: this._getCorePreload(viewName) }),
      // defer one tick to ensure consistent state, then return state prom
      preload: async () => {
        await 1
        await this._bootGuard.ready()
      },
      getEncryptionProvider: this.getViewEncryption,
      mappings: true
    })

    this.store = store

    this.key = key ? ID.decode(key) : null
    this.discoveryKey = null
    this.id = null
    this.bootstrap = null
    this._handlers = handlers
    this.stats = {
      undos: 0,
      fastForwards: 0,
      drains: 0,
      applies: 0,
      appends: 0,
      writersOpened: 0,
      writersClosed: 0
    }

    const systemStore = this.store.session()
    this.system = new System(this, systemStore, {
      core: systemStore.get({ preload: this._getCorePreload('system') }),
      encrypted: this.encrypted,
      getEncryptionProvider: this.getSystemEncryption
    })

    this.bee = bee.snapshot()
    this.view = ApplyView.open(this.bee, this)
    this.optimistic = handlers.optimistic !== false // TODO: should default to false instead

    this.name = name // for debugging

    this.local = null
    this.encryptionKey = null
    this.keyPair = null
    this._mailbox = new LocalMailbox(this)
    this.writers = null
    this.bumping = 0
    this.remapped = false

    // fastForward: false disables all fast-forwards - both wakeup and boot
    const fastForward = handlers.fastForward === false ? null : handlers.fastForward || {}

    this._ffEnabled = fastForward !== null

    // oplog head to boot from: migrates or fast-forwards depending on its version
    this.bootFrom = (fastForward && fastForward.boot) || null

    // conservative (default off): only fast-forward onto a system and view held whole
    this._conservativeFF = fastForward !== null && fastForward.conservative === true

    this.trusted = new TrustedPeers(this, handlers)

    this._moveTo = null
    this._bumpSignal = new Signal()

    this._workingBee = bee
    this._workingView = new ApplyView(this._workingBee, this)

    this._localSystemStart = 0
    this._acking = false
    this._ackThreshold = handlers.ackThreshold || DEFAULT_ACK_THRESHOLD
    this._ackFlushes = -1
    this._localViewStart = 0

    this._draining = null
    this._paused = false
    this._pauseEpoch = 0
    this._batchActive = 0
    this._flushingLocal = false
    // shared waker for pause and queued appends: recheck state, never success
    this._progressSignal = new Signal()

    this.legacyViews = handlers.legacyViews || []

    // the guards may be destroyed before anyone waits on them
    this._bootGuard = new ReadyGuard()
    this._bootGuard.ready().catch(safetyCatch)
    this._bootOnlineGuard = new ReadyGuard()
    this._bootOnlineGuard.ready().catch(safetyCatch)

    this._now = handlers.now || Date.now // overridable for clock-drift tests
    this._preapply = handlers.preapply || null
    this._preApplied = false
    this._remapper = null
    this._remapFailed = false
    this._remapSettle = handlers.remapSettle // override in tests
    this._forceAck = false
    this._ackHolds = 0
    this._warmup = handlers.warmup || null
    this._hasApply = !!handlers.apply
    this._hasUpdate = !!handlers.update
    this._needsUpdate = false
    this._approvalCheck = true
    this._approvedPending = new Map()
    this._prefetchingApprovals = false
    this._updateLocalCore = null
    this._host = new ApplyCalls(this)
    this._notifyHandler = null

    this.interrupted = null
    this._interrupting = false
    this._onErrorBound = this._onError.bind(this)
    this._warn = emitWarning.bind(this)
    this._onGroupUpdateBound = this._onGroupUpdate.bind(this)

    this.wakeupCapability = null
    this._wakeup = new Wakeup(this, handlers)
    this.previousDrain = 0
    this._bootHeads = null

    this._catchupMigratedNodes = null
    this._migratedCores = null
    this._migrating = false
    this._prebooting = null

    this.ready().catch(noop)
  }

  static GENESIS = EMPTY_HEAD
  static MailboxAlgorithm = encoding.MailboxAlgorithm

  static isAutobee(auto) {
    return auto instanceof Autobee
  }

  get appending() {
    return this.writers ? this.writers.localWriter.appending : false
  }

  // until the store is on the remapped generation, by its own remap or a landing
  get remapping() {
    return !this.remapped
  }

  // the commit of a remap is the only thing a landing waits for
  get committing() {
    return this._remapper !== null && this._remapper.committing
  }

  get mailbox() {
    return this._mailbox.value
  }

  get mailboxKeyPair() {
    return this._mailbox.keyPair
  }

  get writable() {
    return this.writers ? this.writers.writable : false
  }

  // autobase compat
  get activeWriters() {
    return this.writers
  }

  get flushes() {
    return this.system.flushes
  }

  get busy() {
    return !!this._draining
  }

  async _getCorePreload(name) {
    await 1
    const result = await this._prebooting
    return {
      name: 'autobee/' + result.local.id + '/view/' + name,
      manifestVersion: DEFAULT_MANIFEST_VERSION,
      encryption: name === 'system' ? this.getSystemEncryption() : this.getViewEncryption(),
      inflightRange: [256, 512]
    }
  }

  setAcking(acking, { threshold = this._ackThreshold } = {}) {
    this._acking = acking !== false && threshold > 0
    this._ackThreshold = threshold

    if (this._acking) this.bumpSoon()
  }

  async holdAcks() {
    this._ackHolds++
    // the hold counts before the await, so the drain we wait on cannot ack past it
    await this.updated()
  }

  releaseAcks() {
    if (this._ackHolds === 0) return
    this._ackHolds--
    if (this._ackHolds === 0 && (this._acking || this._forceAck)) this.bumpSoon()
  }

  isLocalTrusted() {
    return this.trusted.isTrusted(this.local.key, this._workingView.view)
  }

  async _updateAcking() {
    if (this._interrupting) return
    this.setAcking(await this.isLocalTrusted())
  }

  // network free: only a migration needs peers, so ready() awaits the full
  // state boot unless one is pending and defers it to the background if so -
  // anything needing the booted system must wait on the boot guard
  async _open() {
    this._prebooting = this._preBoot()

    let result = null

    try {
      result = await this._prebooting

      this.key = result.key
      this.bootstrap = result.bootstrap
      this.discoveryKey = result.bootstrap.core.discoveryKey
      this.id = result.bootstrap.core.id
      this.encryptionKey = result.encryptionKey
      this.previousDrain = result.previousDrain
      this._bootHeads = result.unappliedHeads
      this.local = result.local

      if (this.encrypted && this.encryptionKey === null) {
        throw new Error('Encryption key is expected')
      }

      this.local.setEncryption(this._getEncryptionProvider())
      await this._mailbox.refresh()
      this.writers = new ActiveWriters(this)
    } catch (err) {
      // unblock the guard awaiters (bee preloads, bumps, wakeups, flushes)
      this._bootGuard.destroy(err)
      this._bootOnlineGuard.destroy(err)
      throw err
    }

    const booting = this._boot()

    // waits on the boot guard internally and destroys its own guard on failure
    this._bootOnline()

    // if migrating, we might need network io, if not lets wait on it - less surprises
    if (result.migration) booting.catch(this._onErrorBound)
    else await booting
  }

  _requestWakeup() {
    const session = this._wakeup._session
    if (session) session.broadcastLookup()
  }

  _registerWakeup() {
    if (!this.wakeupCapability) return
    this._wakeup.recouple()
    this._wakeup.setCapability(this.wakeupCapability.key, this.wakeupCapability.discoveryKey)
  }

  getExternalWriters() {
    const keys = []
    for (const w of this.writers) {
      if (w === this.writers.localWriter) continue
      keys.push(w.key)
    }
    return keys
  }

  getWriterViews(key) {
    const w = this.writers.get(key)
    if (w === null) return []
    return w.views()
  }

  // the cores a mirror should pin: our writer core, our views when we are
  // trusted, and (with wait) the most recent trusted head so a mirror that
  // forgets to add one still pins a valid entrypoint
  async cores({ wait = true, local = true, all = false, recursive = false, timeout } = {}) {
    if (!this._bootGuard.opened) await this._bootGuard.ready()

    const result = { key: this.key, views: null, writers: [] }
    const views = new Map()

    if (local) {
      result.writers.push(this.local.key)

      if (await this.trusted.isTrusted(this.local.key, this._workingView.view)) {
        // views() answers from the loaded head, after a reopen it is not loaded yet
        await this.writers.getLatestLocalOplog()

        for (const { key } of this.writers.localWriter.views()) {
          views.set(b4a.toString(key, 'hex'), key)
        }
      }
    }

    if (wait) {
      const head = await this.trusted.mostRecentTrusted(this.view, null)

      if (head && (!local || !b4a.equals(head.key, this.local.key))) {
        const oplog = await this._resolveOplogHint(head.key, head.length, { timeout })
        if (oplog && oplog.op.views) {
          const skey = oplog.op.views.system.key
          const vkey = oplog.op.views.view.key

          views.set(b4a.toString(skey, 'hex'), skey)
          views.set(b4a.toString(vkey, 'hex'), vkey)
        }

        result.writers.push(head.key)
      }

      // nothing trusted to anchor on: pin the bootstrap so a mirror still
      // has a bootable entrypoint for this room
      if (views.size === 0 && !b4a.equals(this.bootstrap.key, this.local.key)) {
        result.writers.push(this.bootstrap.key)
      }

      if (all) {
        const [viewCores, systemCores] = await Promise.all([
          this.bee.cores({ local: false, recursive, timeout }),
          this.system.bee.cores({ local: false, recursive, timeout })
        ])

        for (const key of viewCores) {
          views.set(b4a.toString(key, 'hex'), key)
        }
        for (const key of systemCores) {
          views.set(b4a.toString(key, 'hex'), key)
        }
      }
    }

    result.views = [...views.values()]

    return result
  }

  static getViewEncryption(bootstrap, encryptionKey, name) {
    return AutobeeEncryption.getViewEncryption(bootstrap, encryptionKey, name)
  }

  views() {
    const sys = this.system.bee.context.local
    const view = this._workingBee.context.local

    // todo: figure out why blind-peer doesn't mirror core
    // without adding it to mirror request here
    const head = this.system.bee.head()

    // signedLength for autobase compat
    return [
      { key: sys.key, length: sys.length, signedLength: sys.length },
      { key: view.key, length: view.length, signedLength: view.length },
      { key: head.key, length: head.length, signedLength: head.length }
    ]
  }

  async _close() {
    this._interrupting = true
    this._bumpSignal.notify()
    this._progressSignal.notify()

    if (this._remapper !== null) this._remapper.destroy()
    await this._closeMigratedCores()

    const pendingRotation = this._updateLocalCore
    if (pendingRotation !== null && !b4a.equals(this.local.key, pendingRotation.key)) {
      this._updateLocalCore = null
      await pendingRotation.close().catch(safetyCatch)
    }

    // the local core holds the exclusive lock but the local writer closes it
    // early in the teardown, so hand the lock to a detached session that
    // outlives the teardown and only release it once everything is down
    let lock = null

    if (this.local.exclusive) {
      lock = this.store.session()
      const local = lock.get({ key: this.local.key, active: false })
      await local.ready()

      // transfer exclusiveness, the detached session now unlocks on close
      local.exclusive = true
      this.local.exclusive = false
    }

    try {
      await this._teardown()
    } finally {
      if (lock) await lock.close()
    }
  }

  async _teardown() {
    try {
      await ApplyView.close(this.view, this)
    } catch (err) {
      safetyCatch(err)
    }

    if (this.writers) await this.writers.close()
    await this.system.close()
    await this._wakeup.close()
    if (this.bootstrap) await this.bootstrap.close()

    try {
      await this._workingView.close()
      await this.bee.close()
    } catch (err) {
      safetyCatch(err)
    }

    // don't rely on the store teardown to stop the notify watcher
    if (this._notifyHandler) this._notifyHandler.destroy()

    await this.local.close()

    // rugpull the rest
    await this.store.close()

    if (this._draining) await this._draining

    // let in-flight writer adds finish
    try {
      await this._bootOnlineGuard.ready()
    } catch {}
  }

  replicate(...args) {
    const stream = this.store.replicate(...args)
    this._wakeup.addStream(stream)
    return stream
  }

  async flush() {
    await this._bootOnlineGuard.ready()
  }

  hintWakeup(wakeup) {
    this._wakeup.hint(wakeup)
  }

  // the view an oplog head points at, opened and closed through the handlers
  openViewAt(oplog, { timeout } = {}) {
    const v = oplog.op.views.view
    if (!v) return null

    return this.openView({ key: v.key, length: v.start + v.length }, { timeout })
  }

  // timeout bounds every hypercore read done through the view, defaults to the main bee's
  openView(head, { timeout } = {}) {
    const bee = this.bee.checkout({ key: head.key, length: head.length, timeout })
    return new ApplyView(bee, this)
  }

  openCore(key) {
    const encryption = this.encryptionKey ? new WriterEncryption(this) : null
    const group = this.wakeupCapability ? this.wakeupCapability.discoveryKey : null
    return this.store.get({ key, encryption, group })
  }

  _getEncryptionProvider(view) {
    if (!this.encrypted) return null
    if (view) return new ViewEncryption(this, view)
    return new WriterEncryption(this)
  }

  async _preBoot() {
    if (this._handlers.wait) await this._handlers.wait()

    await this.store.ready()

    if (this._handlers.encryptionKey) {
      this.encryptionKey = await this._handlers.encryptionKey
    }

    if (this._handlers.keyPair) {
      this.keyPair = await this._handlers.keyPair
    }

    if (this._handlers.mailbox || this._handlers.mailbox === false) {
      this._mailbox.set(await this._handlers.mailbox)
    }

    if (this.bootFrom) {
      this.bootFrom = getBootOption(await this.bootFrom)
    }

    const result = await boot(this.store, this.key, {
      encryptionKey: this.encryptionKey,
      keyPair: this.keyPair
    })

    if (result.encryptionKey) this.encrypted = true

    return result
  }

  async _boot() {
    if (!this._bootGuard.enter()) return this._bootGuard.ready()

    try {
      await this._bootUnsafe()
    } catch (err) {
      this._bootGuard.destroy(err)
      throw err
    }

    this._bootGuard.exit()

    await this._updateAcking()

    this.bumpSoon()

    return this._bootGuard.ready()
  }

  async _bootUnsafe() {
    const result = await this._prebooting

    if (this._handlers.wakeupCapability) {
      this.wakeupCapability = await this._handlers.wakeupCapability
    } else {
      this.wakeupCapability = { key: this.key, discoveryKey: this.discoveryKey }
    }

    this._registerWakeup()

    if (this.wakeupCapability) {
      if (this.bootstrap !== this.local && !this.store.storage.readOnly) {
        await this.bootstrap.setGroup(this.wakeupCapability.discoveryKey)
      }

      this._notifyHandler = this.store.notifyGroup(this.wakeupCapability.discoveryKey)
      this._notifyHandler.on('update', this._onGroupUpdateBound)
      await this._drainBootHints()
    }

    const system = result.system || EMPTY_HEAD

    await this.system.boot(system)
    if (this.system.migration) await this._runMigration()

    if (result.migration) {
      this._migrating = true
      this._catchupMigratedNodes = result.migration.catchup
      this._migratedCores = new Set()

      // ff boot invalidated by migration, unless nothing migrated
      if (system.length > 0) this.bootFrom = null

      for (const batch of result.migration.catchup) {
        for (const node of batch) {
          if (node.from) this._migratedCores.add(node.from)
        }
        const { key, length } = batch[batch.length - 1]
        this.writers.wakeup(key, length)
      }
    }

    // since we are doing this DURING the hyperbee2 boot we need to ready the core
    // be good if we had better plumbing for it
    await this._workingBee.core.ready()
    await this.bee.core.ready()

    const view = this.system.view

    this._workingBee.move(view)
    this.bee.move(view)

    await this.writers.updateLocalState()

    // roots are moved, so these resolve without re-entering the boot guard
    await this.bee.ready()
    await this._workingBee.ready()

    // baseline before the guard opens so an early drain can't flush against stale offsets
    this._localSystemStart = this.system.bee.context.local.length
    this._localViewStart = this._workingBee.context.local.length
  }

  async _bootOnline() {
    if (!this._bootOnlineGuard.enter()) return

    try {
      if (!this._bootGuard.opened) await this._bootGuard.ready()

      // known heads count as announced
      for (const head of this.system.heads) this.writers.wakeup(head.key, 0)
      if (!this.system.heads.length) this.writers.wakeup(this.bootstrap.key, 0)

      await this._bump(true)
    } catch (err) {
      this._bootOnlineGuard.destroy(err)
      return
    }

    this._bootOnlineGuard.exit()
  }

  bumpSoon() {
    this._bumpSignal.notify()
    this._bump(false).catch(safetyCatch)
  }

  async _bump(force) {
    if (!force && !this._bootGuard.opened) await this._bootGuard.ready()

    if (!force && !this._bootOnlineGuard.opened) await this._bootOnlineGuard.ready()

    this.bumping++

    if (!this._draining) {
      this._draining = this._drain().catch(this._onErrorBound)
    }

    return this._draining
  }

  update() {
    return this._bump(false)
  }

  async pause() {
    this._paused = true
    this._pauseEpoch++
    if (!this._bootGuard.opened) await this._bootGuard.ready()

    while (this._paused && !this.closing) {
      if (this._batchActive === 0) {
        if (!this._hasPendingLocal()) return
        if (this._lastError === INTERRUPT) throw INTERRUPT
      }

      await this._progressSignal.wait()
    }
  }

  resume() {
    this._paused = false
    this._progressSignal.notify()
    return this._bump(false)
  }

  _hasPendingLocal() {
    if (this._flushingLocal) return true
    return !!this.writers && this.writers.localWriter.applied() > 0
  }

  _canRotate() {
    return !this._interrupting && !this.appending && !this._migrating
  }

  _assertRotationAllowed() {
    if (this.closing) throw new Error('Autobee closed')
    if (!this._paused) return
    if (this._migrating) {
      throw new Error('Cannot rotate local writer while paused during migration')
    }
    if (this.appending) throw new Error('Autobee paused')
  }

  async updated() {
    if (!this._bootGuard.opened) await this._bootGuard.ready()
    if (this._draining) return this._draining
    return Promise.resolve()
  }

  interrupt(reason) {
    asserts.assert(!!this._host.applying, 'Interrupt is only allowed in apply')
    this._interrupting = true
    if (reason) this.interrupted = reason
    throw INTERRUPT
  }

  getLastError() {
    return this._lastError
  }

  _onError(err) {
    if (this.closing) return

    this._lastError = err

    if (err === INTERRUPT) {
      this._progressSignal.notify()
      this.emit('interrupt', this.interrupted)
      this.emit('update')
      return
    }

    this.close().catch(safetyCatch)

    // if no one is listening we should crash! we cannot rely on the EE here
    // as this is wrapped in a promise so instead of nextTick throw it
    if (ReadyResource.listenerCount(this, 'error') === 0) {
      crashSoon(err)
      return
    }

    this.emit('error', err)
  }

  // the remap runs in the background, the drain picks it up once finished
  _startRemap() {
    // a migration is walked once it has caught up
    if (this._migrating || this.system.migration) return

    // a system of the remapped generation reads current cores only
    if (this.system.isGenesis() || this.system.version >= MAPPED_AUTOBEE_VERSION) {
      this._onremapped(null, false)
      return
    }

    // without recovery peers nothing the remap reads can be trusted: not
    // attempted, and said once until a landing asks again
    if (!recoveryPeersConfigured()) {
      if (!this._remapFailed) {
        this._remapFailed = true
        this._warn(new Error('No recovery peers configured'))
      }
      return
    }

    const remapper = new Remapper(this)
    this._remapper = remapper
    this._remapFailed = false

    // a destroyed remap fails its reads after the fact, which says nothing
    // a remap that was replaced meanwhile fails on its own, not the store's
    const failed = (err) => {
      if (remapper.destroyed || this.closing || this._remapper !== remapper) return
      this._remapFailed = true
      this._warn(err)
    }

    remapper.run({ settle: this._remapSettle }).then(this.bumpSoon.bind(this), failed)
  }

  // applies ran meanwhile, but only a landing could have linked new cores and
  // a landing destroys the remap, so what the walk found is all there is
  async _finishRemap() {
    const remapper = this._remapper

    if (this.remapped) {
      this._remapper = null
      return
    }

    const mappings = remapper.mappings

    // the remap stays in place until the claim, so an old head is still refused
    try {
      if (mappings.views.length === 0 && mappings.systems.length === 0) {
        this._onremapped(null, true)
        return
      }

      if (mappings.views.length > 0) {
        await this._workingBee.write({ mappings: mappings.views }).flush()
        if (remapper.destroyed) return

        // the table may have been known before the write (a run interrupted
        // before its claim), in which case the root is still the original:
        // moving onto the head resolves it through the table
        const head = this._workingBee.head()
        this._workingBee.move(head)
        this.bee.move(head)
      }

      this.system.mappings = mappings.systems
      this._onremapped(mappings, true)
    } finally {
      if (this._remapper === remapper) this._remapper = null
    }
  }

  _onremapped(mappings, ack) {
    this.remapped = true
    // a writer flushes right away, claiming the generation for whoever lands on it
    if (ack && this.writers.writable) this._forceAck = true
    this.emit('remap', mappings)
  }

  async _onLegacyHead(bee) {
    const head = bee.head()
    if (head === null) return false

    const core = this.store.get({ key: head.key, active: false })

    try {
      await core.ready()
      return core.manifest !== null && core.manifest.version <= 1
    } finally {
      await core.close()
    }
  }

  async _reachable(bee, opts) {
    if (await this._onLegacyHead(bee)) return []
    return bee.cores({ recursive: true, local: false, ...opts })
  }

  async _unmappedCores(opts) {
    const [views, systems] = await Promise.all([
      this._reachable(this._workingBee, opts),
      this._reachable(this.system.bee, opts)
    ])

    const cores = { views: [], systems: [] }

    // a view never written is recorded at length 0: nothing is read from it
    const view = this.system.view
    const empty = view && view.length === 0 ? view.key : null

    for (const key of views) {
      if (empty !== null && b4a.equals(key, empty)) continue
      if (await this._needsRemap(key)) cores.views.push(key)
    }

    for (const key of systems) {
      if (await this._needsRemap(key)) cores.systems.push(key)
    }

    return cores
  }

  async _needsRemap(key, { unknown = true, length = 0, timeout = 0 } = {}) {
    // an inactive session never attaches to a peer, so fetching needs an active one
    const core = this.store.get({ key, active: unknown && length > 0 })

    try {
      await core.ready()

      if (core.manifest === null && length > 0) {
        await core.get(length - 1, { raw: true, timeout }).catch(safetyCatch)
      }

      if (core.manifest === null) return unknown
      if (core.manifest.version >= MAPPED_MANIFEST_VERSION) return false
      return core.manifest.version > 1
    } finally {
      await core.close()
    }
  }

  // one-shot user gate: nothing applies until the host has resolved whatever
  // state apply depends on (e.g. legacy views recorded by a migration)
  async _runPreApply() {
    if (this._preapply === null || this._preApplied) return

    this._preApplied = true
    await this._preapply(this.view)
  }

  async _drain() {
    await this._runPreApply()

    this.stats.drains++

    if (this.bootFrom) {
      const { head } = this.bootFrom

      this.bootFrom = null

      this.trusted.pin(head.key)
      this._wakeup.hint({ key: head.key, length: head.length || 1 })
    }

    if (this._bootHeads !== null) {
      this.writers.restoreUnapplied(this._bootHeads)
      this._bootHeads = null
    }

    if (this._remapper !== null && this._remapper.mappings !== null && !this._remapFailed) {
      await this._finishRemap()
    }
    if (!this.remapped && this._remapper === null && this._nextFastForward() === null) {
      this._startRemap()
    }

    while (!this._interrupting) {
      const changes = this._hasUpdate ? new UpdateChanges(this) : null
      if (changes) changes.track()

      // Anything expecting work to be done during bumpSoon should do it here
      while (!this._interrupting && this.bumping > 0) {
        // Ensure we catch updates during the drain (i.e. setLocal will bump)
        if (this._updateLocalCore !== null && this._canRotate()) {
          await this._rotateLocalWriter(this._updateLocalCore)
        }

        if (this._moveTo !== null) {
          const head = this._moveTo
          this._moveTo = null
          this.writers.moveTo(head)
        }

        try {
          while (!this._interrupting) {
            await this._flushWakeup()
            if (this._interrupting) break

            // flush an applied prefix against its pre-landing views before a
            // ready landing can reset the writer lengths under it
            if (this._paused && this.writers.localWriter.applied() > 0) {
              await this._flushLocal()
            }
            if (this._interrupting) break

            const ff = this._nextFastForward()

            if (ff !== null) {
              await this._applyFastForward(ff)
              if (changes) changes.track()
              this._needsUpdate = false
              break // revaluate conditions...
            }

            if (await this._bumpPendingWriters()) continue

            if (!(await this._appendAck())) break
            this._needsUpdate = true
          }

          await this._flushLocal()

          if (!this._interrupting) await this.writers.refresh()
        } finally {
          if (this.bumping === 1) this.bumping = 0
          else this.bumping = 1
        }
      }

      if (this._interrupting) break

      if (this._needsUpdate) await this._update(changes, false)
      await this._storeBoot()

      // a deferred rotation runs once its writer and migration are settled
      if (
        this.bumping === 0 &&
        this._updateLocalCore !== null &&
        this._canRotate() &&
        !this.closing
      ) {
        this.bumpSoon()
      }

      // bumps that landed during update or storeBoot get one more pass
      if (this.bumping === 0) break
    }

    this._draining = null
  }

  _onGroupUpdate({ key, length }) {
    this._wakeup.hint({ key, length })
    this.bumpSoon()
  }

  async _drainBootHints() {
    if (!this._notifyHandler) return

    const keys = []
    for await (const key of this._notifyHandler.updates({ since: this.previousDrain })) {
      keys.push(key)
    }
    if (!keys.length) return

    // read the lengths straight from storage in one batch instead of opening cores
    const discoveryKeys = keys.map((key) => crypto.discoveryKey(key))
    const infos = await this.store.storage.getInfos(discoveryKeys, {
      auth: false,
      head: true,
      hints: false
    })

    for (let i = 0; i < keys.length; i++) {
      const info = infos[i]
      const length = info && info.head ? info.head.length : 0
      this._wakeup.hint({ key: keys[i], length })
    }
  }

  // wakeup hints keep arriving asynchronously
  async _applyWakeupHints() {
    const hints = this._wakeup.flush()
    if (!hints.size) return []

    this.previousDrain = Date.now()
    const results = await this._filterHints(hints)

    for (const { key, length } of results) {
      // wakeup() itself no-ops the add for an already-active writer, but still
      // needs to run so it can hint() the announced length - skipping it here
      // for active writers left gc with no hint to protect them
      await this.writers.wakeup(key, length)
    }

    return results
  }

  async _filterHints(hints) {
    const results = []
    const promises = []
    for (const [hex, length] of hints) {
      const key = b4a.from(hex, 'hex')
      promises.push(this._filterTracked(key, length, results))
    }
    await Promise.all(promises)
    return results
  }

  async _filterTracked(key, length, results) {
    if (length) {
      const info = await this.system.get(key)
      // if we've seen this already, ignore - unless we may still land on it
      if (info && info.length >= length && !(await this._isLandingHead(key))) return
    }
    results.push({ key, length })
  }

  async _isLandingHead(key) {
    if (!this._ffEnabled || this.system.isGenesis()) return false
    if (this.system.version >= MAPPED_AUTOBEE_VERSION) return false
    // if we are behind and the peer is trusted, check them anyway
    return !!(await this.trusted.isTrusted(key, this._workingView.view))
  }

  async _flushWakeup() {
    const hints = await this._applyWakeupHints()
    // what we applied is not in the stored boot head yet, so its heads have to stay
    if (hints.length && !this._needsUpdate) await this._storeDrain()
  }

  // the writers inflate the heads they vouch for, the best landed one is ours
  _nextFastForward() {
    // the migrated legacy nodes have to land on the legacy system before we move off it
    if (this._catchupMigratedNodes !== null) return null
    // a queued move is the only fast-forward that runs
    if (this._moveTo !== null) return null
    return this.writers.nextFastForward()
  }

  async _resolveOplogHint(key, length, opts) {
    const core = this.openCore(key)

    try {
      await core.ready()
      const max = Math.max(length, core.length)

      const block = await this.readOplog(core, max, opts)
      if (max >= core.length) return block // best one

      return await this.readOplog(core, core.length, opts)
    } finally {
      await core.close()
    }
  }

  async _getOplog(key, length, opts) {
    const core = this.openCore(key)

    try {
      return await this.readOplog(core, length, opts)
    } finally {
      await core.close()
    }
  }

  // reads on a core the caller owns, so a walk does not churn a session per step
  async readOplog(core, length, { timeout = 0 } = {}) {
    await core.ready()

    const target = length >= 0 ? length : core.length
    if (target === 0) return null

    const buf = await core.get(target - 1, { timeout })
    if (buf === null) return null

    let op = encoding.decodeOplog(buf)

    // legacy nodes always inflate, but only indexers carry views - callers
    // that need system info must check op.views
    if (op.version < 3) {
      op = await migrations.inflateLegacyOplog(buf, core, target - 1, timeout)
    }

    return {
      key: core.key,
      length: target,
      op
    }
  }

  async _update(changes, fastForward) {
    this._needsUpdate = false
    this.bee.update(this._workingBee.root)

    if (!changes) return

    changes.finalise(fastForward)
    await this._handlers.update(this.view, changes)
  }

  async setLocal(key, { keyPair } = {}) {
    if (!this._bootGuard.opened) await this._bootGuard.ready()
    if (this.closing) throw new Error('Autobee closed')

    const manifest = keyPair
      ? { version: this.store.manifestVersion, signers: [{ publicKey: keyPair.publicKey }] }
      : null
    if (!key) key = Hypercore.key(manifest)
    // If the keys are the same, no need to rotate
    if (b4a.equals(key, this.local.key)) return
    this._assertRotationAllowed()

    const encryption = this.encryptionKey ? this._getEncryptionProvider() : null

    const local = this.store.get({
      key,
      manifest,
      active: false,
      exclusive: true,
      encryption
    })

    try {
      await local.ready()
      this._assertRotationAllowed()

      this._updateLocalCore = local

      let runs = 0
      while (!this._interrupting && this.appending && runs++ < 16) {
        await this.update()
        this._assertRotationAllowed()
      }

      this.bumpSoon()
    } catch (err) {
      if (this._updateLocalCore === local) this._updateLocalCore = null
      if (!b4a.equals(this.local.key, local.key)) await local.close().catch(safetyCatch)
      throw err
    }
  }

  async _rotateLocalWriter(newLocal) {
    asserts.assert(!this.appending, 'Cannot rotate a newLocal writer if an append is in progress')

    const oldLocal = this.local

    this.local = newLocal
    await this.writers.rotateLocalWriter(this.local)

    this._updateLocalCore = null
    this._ackFlushes = -1
    await this._mailbox.refresh()

    this.local.setUserData('referrer', this.key)
    if (this.encryptionKey) {
      await this.local.setUserData('autobee/encryption', this.encryptionKey)
    }

    await this.bootstrap.setUserData('autobee/local', this.local.key)
    await oldLocal.close()

    await this._updateAcking()

    // done, soft restart
    this.emit('rotate-local-writer')
  }

  async createAnchor(key, length) {
    let node = null
    for (let i = this._host.applying.length - 1; i >= 0; i--) {
      const n = this._host.applying[i]
      if (b4a.equals(n.key, key) && n.length === length) {
        node = n
        break
      }
    }

    if (!node) throw new Error('Anchor node is not in system')

    const legacy = node.version <= 2

    const info = await this.system.get(key, { unflushed: true })
    if (!info || info.length < length) throw new Error('Anchor node is not in system')

    const state = { start: 0, end: 40, buffer: b4a.alloc(40) }
    c.fixed32.encode(state, key)
    c.uint64.encode(state, length)

    const namespace = crypto.hash(state.buffer)
    const manifestData = c.encode(encoding.ManifestData, { version: 0, legacyBlocks: 0, namespace })

    const padding = this.encryptionKey ? AutobeeEncryption.PADDING : 0
    const links = [{ key, length }]

    const block = Autobee.encodeValue(null, {
      legacy,
      timestamp: 0,
      links,
      heads: links, // legacy compat
      padding
    })

    if (this.encryptionKey) {
      AutobeeEncryption.encryptAnchor(block, this.key, this.encryptionKey, namespace)
    }

    const root = { index: 0, size: block.byteLength, hash: crypto.data(block) }
    const hash = crypto.tree([root])
    const prologue = { hash, length: 1 }

    const core = createAnchorCore(this.store, prologue, manifestData)
    await core.ready()

    if (core.length === 0) {
      await core.append(block, { writable: true, maxLength: 1 })
    }

    await this.system.addAnchor(core.key)

    const anchor = { key: core.key, length: core.length }

    this.emit('anchor', anchor, { key, length })

    await core.close()

    return anchor
  }

  // apply in linearizer order so the catchup never undoes. weights are fixed,
  // legacy nodes carry no witness
  async _bumpMigratedWriters() {
    const pending = this._catchupMigratedNodes

    let updated = false
    let keep = false

    try {
      for (const batch of pending) await this._resolveWeight(batch, true)

      // linearize orders writers by their tail, the migrated batches stand in
      const tails = pending.map((tail) => ({ tail }))
      const order = topo.linearize(tails).map((entry) => entry.tail)

      let i = 0
      while (i < order.length) {
        if (this._paused || this._interrupting) break

        if (!(await this._processBatch(order[i]))) break

        i++
        updated = true
      }

      const remaining = i < order.length ? order.slice(i) : null
      this._catchupMigratedNodes = remaining
      keep = this._paused && !this._interrupting && remaining !== null
      return updated
    } finally {
      if (!keep) await this._closeMigratedCores()
    }
  }

  async _closeMigratedCores() {
    const cores = this._migratedCores
    if (cores === null) return
    this._migratedCores = null
    await Promise.allSettled([...cores].map((core) => core.close()))
  }

  async _prefetchApprovals() {
    if (this._prefetchingApprovals) return
    this._prefetchingApprovals = true

    try {
      const prefetch = []
      const standing = await this._standing()
      if (standing <= 0 || !this._pendingWork(standing)) return
      for await (const p of this._servableRequests(standing)) {
        prefetch.push(this.system.get(p.key).catch(safetyCatch))
        prefetch.push(this.system.grantHint(p.key).catch(safetyCatch))
      }
      await Promise.allSettled(prefetch)
    } finally {
      this._prefetchingApprovals = false
    }
  }

  async _standing() {
    const rec = await this.system.get(this.local.key)
    return currentWeight(rec)
  }

  // only our own tiers: a request whose lower tiers are already anchored is
  // somebody stronger's job, and must not keep every peer at this standing
  // rescanning (or offering) while it waits
  _pendingWork(standing) {
    const digest = this.system.promotions.digest
    const end = Math.min(standing, digest.length)
    for (let w = 1; w <= end; w++) {
      if (digest[w - 1]) return true
    }
    return false
  }

  // the requests we could serve and by how much - shared by the prefetch and
  // the collector so the two cannot drift on what counts as ours
  async *_servableRequests(standing) {
    for await (const p of this.system.listPendingPromotions()) {
      const amount = Math.min(standing, p.weight)
      if (amount <= 0) continue
      yield { key: p.key, amount }
    }
  }

  // take the scan hints synchronously, before any read: a change raised while
  // the scan runs stays set for the next round instead of being consumed behind it
  _takeApprovalHints() {
    const hints = { changed: this.system.promotions.changed, check: this._approvalCheck }
    this.system.promotions.changed = false
    this._approvalCheck = false
    return hints
  }

  _rearmApprovalHints(hints) {
    if (hints === null) return
    if (hints.changed) this.system.promotions.changed = true
    if (hints.check) this._approvalCheck = true
  }

  async _collectApprovals() {
    if (!this.system.promotions.changed && !this._approvalCheck) return null
    if (!this.writers.writable) return null

    const hints = this._takeApprovalHints()

    const standing = await this._standing()
    if (standing <= 0) {
      this._rearmApprovalHints(hints)
      return null
    }

    // nothing this standing can serve is the quiet state: leave it consumed
    if (!this._pendingWork(standing)) return null

    const approvals = []
    const approving = []

    for await (const p of this._servableRequests(standing)) {
      approving.push(fetchApproval.call(this, p.key, p.amount, approvals))
      if (approving.length === 32) break
    }

    if (!approving.length) return null

    try {
      await Promise.all(approving)
    } catch (err) {
      if (this._interrupting) return null
      this._rearmApprovalHints(hints)
      throw err
    }

    if (!approvals.length) return null

    return approvals

    async function fetchApproval(key, weight, approvals) {
      const hex = b4a.toString(key, 'hex')
      if ((this._approvedPending.get(hex) || 0) >= weight) return
      const [target, hint] = await Promise.all([this.system.get(key), this.system.grantHint(key)])
      if (!target || target.isRemoved) return
      if (hint && hint.weight >= weight) return
      approvals.push({ key, weight })
    }
  }

  async _appendAck() {
    if (this._paused) return false
    if (!this._acking && !this._forceAck) return false
    if (!this.writers.writable) return false

    if (this.writers.localWriter.appending) return false

    if (!this._forceAck) {
      if ((await this._flushesBehind()) < this._ackThreshold) return false
      if (this._paused) return false
      if (await this._allHeadsTrusted()) return false
    }

    if (this._paused || this._ackHolds > 0) return false

    const links = this.system.getLinks(this.local.key)
    const now = this._now()
    const t = Math.max(now, this.system.timestamp)

    this.writers.appendLocal(null, t, { start: 0, end: 0 }, links, false, null, null, null, t - now)
    this._forceAck = false
    return true
  }

  async _allHeadsTrusted() {
    const heads = this.system.heads.slice()
    if (!heads.length) return false

    const promises = []
    for (const head of heads) {
      promises.push(this.trusted.isTrusted(head.key, this._workingView.view))
    }

    for (const isTrusted of await Promise.all(promises)) {
      if (!isTrusted) return false
    }

    return true
  }

  async _flushesBehind() {
    if (this._ackFlushes === -1) {
      const latest = await this.writers.getLatestLocalOplog()
      this._ackFlushes = latest && latest.views ? latest.views.flushes : this.system.flushes
    }

    return this.system.flushes - this._ackFlushes
  }

  async _bumpPendingWriters({ local = false } = {}) {
    if (this._paused) {
      if (!local) await this.writers.discover()
      return false
    }

    if (!local && this._catchupMigratedNodes !== null) {
      const updated = await this._bumpMigratedWriters()
      if (updated) this._needsUpdate = true
      if (this._paused) return false
      if (updated) return true
      if (this._catchupMigratedNodes !== null) return false
    }

    const batches = await this.writers.drain({ local })
    if (batches.length === 0) return false

    let done = false

    try {
      done = await this._processBatches(batches, true)
    } finally {
      // the unapplied rest, including an undone replay suffix, is loaded again
      if (!done) this.writers.reset()
    }

    if (done) return true

    // paused work is only retried by resume or a later bump
    if (this._paused) return false

    // the main round lands it on its way round, a local flush cannot, so it
    // ends there and asks for one
    if (local) this.bumpSoon()
    return !local
  }

  async _resolveWeight(batch, wait) {
    const weight = await resolveWeight(this, batch[0], wait)
    for (const n of batch) n.weight = weight
  }

  async prepareBatch(batch) {
    const node = batch[0]
    // recomputed on every application, converges because prefixes converge
    await this._resolveWeight(batch, true)

    if (
      node.hash &&
      this.system.hash &&
      b4a.equals(node.hash, this.system.hash) &&
      topo.isLinkingAll(node, this.system.heads)
    ) {
      return { undo: null, view: null, tip: [batch] }
    }

    const t = await topo.sort(this, batch)

    if (t.undo) {
      this.stats.undos++
      t.view = await this.system.undo(t.undo)
      await this.writers.moved()
    }

    return t
  }

  _processBatch(batch) {
    return this._processBatches([batch], false)
  }

  // false when a ready fast-forward took over before all of it was applied
  async _processBatches(batches, interruptible) {
    // a stack: reversed in place so it pops in order
    const stack = batches.reverse()

    while (stack.length) {
      if (interruptible && this._nextFastForward() !== null) return false
      if (this._paused) return false

      const batch = stack.pop()
      this._batchActive++

      try {
        const t = await this.prepareBatch(batch)

        if (t.view) {
          this._workingBee.move(t.view)
          this._needsUpdate = true

          // what is still to come is sorted into what we undid, so the tip is undone once
          // a round: an unreadable claim does not count, a weight raised mid-round costs one
          const pending = stack.reverse()
          for (const b of pending) await this._resolveWeight(b, false)

          const order = topo.merge(t.tip, pending)
          stack.length = 0
          for (let i = order.length - 1; i >= 0; i--) stack.push(order[i])
          continue
        }

        if (b4a.equals(batch[0].key, this.key) && batch[0].length === 1) {
          await this._host.addWriter(batch[0].key, { weight: this.bootstrapWeight })
        }

        await this._applyBatch(batch, batch[0].optimistic)

        this.writers.resolved(batch[0].key, batch[batch.length - 1].length)
        this._needsUpdate = true
      } finally {
        this._batchActive--
        if (this._paused) this._progressSignal.notify()
      }
    }

    return true
  }

  async _applyBatch(batch, optimistic) {
    const local = batch[0].core === this.local

    const userBatch = []
    for (const node of batch) {
      this.system.addNode(node)

      if (node.mailbox) this.system.putMailbox(node.key, node.mailbox)

      if (node.approvals) {
        for (const a of node.approvals) {
          await this.system.addWriter(a.key, {
            weight: a.weight,
            coord: { key: node.key, length: node.length },
            carrier: node.weight,
            anchor: true
          })
        }
      }

      // compat: autobase nodes may be null (legacy null decodes to 0-length buffer)
      if (node.value && node.value.length) userBatch.push(node)
    }

    if (this._hasApply && (await this.system.canApply(batch[0].key, optimistic))) {
      this.stats.applies++
      this._host.applying = batch
      try {
        await this._workingView.apply(userBatch)
      } finally {
        this._host.applying = null
      }
    }

    // an optimistic node is always consumed: record its length and, unless apply
    // granted the writer, record the writer as removed so that only its
    // optimistic nodes reach apply
    if (optimistic) await this.system.ackWriter(batch[0].key)

    const changed = await this.system.flush(batch, this._workingBee)

    if (this.system.promotions.changed) this._prefetchApprovals().catch(safetyCatch)

    if (local) {
      const views = {
        flushes: this.system.flushes,
        system: {
          key: this.system.bee.context.local.key,
          start: this._localSystemStart,
          length: this.system.bee.context.local.length - this._localSystemStart
        },
        view: {
          key: this._workingBee.context.local.key,
          start: this._localViewStart,
          length: this._workingBee.context.local.length - this._localViewStart
        }
      }

      for (const node of batch) node.appliedViews = views
    }

    // a writer added at the top weight is likely trusted, so its head is a fast-forward candidate
    for (const { key, added, maxWeight } of changed) {
      this.writers.changed(key, added && maxWeight >= this.bootstrapWeight)
    }
  }

  _storeDrain() {
    return this.local.setUserData(
      'autobee/previous-drain',
      encoding.encodePreviousDrain({
        timestamp: this.previousDrain,
        heads: this.writers.unappliedHeads()
      })
    )
  }

  async _storeBoot() {
    const proms = [this._storeDrain()]

    const boot = this.system.bootRecord()
    if (boot) {
      proms.push(this.local.setUserData('autobee/head', encoding.encodeBootRecord(boot)))
    }

    await Promise.all(proms)

    if (this._migrating && this._catchupMigratedNodes === null) {
      // clear legacy data
      await this.bootstrap.setUserData('autobase/local', null)
      await this.local.setUserData('autobase/boot', null)
      await this.local.setUserData('autobase/encryption', null)
      this._migrating = false
    }
  }

  static decodeValue(buf, opts) {
    return encoding.decodeValue(buf, opts)
  }

  static encodeValue(value, opts) {
    return encoding.encodeValue(value, opts)
  }

  // gates on the state boot only, so hints can still feed a parked boot-from -
  // the trailing bump waits for bootAll like any other drain
  async wakeup({ key, length }) {
    if (!this._bootGuard.opened) await this._bootGuard.ready()
    await this.writers.wakeup(key, length)
    await this._bump(false)
  }

  // TODO: a mode that force appends now, a sparse offline peer waits on reads
  async append(values, { optimistic = false, mailbox = null } = {}) {
    if (this.closing) throw new Error('Autobee closed')
    if (this._paused) throw new Error('Autobee paused')

    if (mailbox) {
      mailbox = encoding.toMailbox(mailbox)
      if (mailbox === null) throw new Error('Invalid mailbox')
    }

    this.stats.appends++

    if (!Array.isArray(values)) values = [values]

    if (!this._bootGuard.opened) await this._bootGuard.ready()

    if (this._paused) throw new Error('Autobee paused')

    if (!optimistic && this.writers.localWriter.isRemoved) {
      throw new Error('Not writable')
    }

    await this.local.ready()

    if (this._paused) throw new Error('Autobee paused')

    const explicit = !!mailbox
    const mailboxKey = explicit ? null : this.local.key
    if (values.length > 0) {
      mailbox = await this._mailbox.next(mailbox)
      if (this._paused) throw new Error('Autobee paused')
    }

    const links = this.system.getLinks(this.local.key)
    const hash = this.system.hash

    // never stamp before anything we link, but record how far our clock lagged
    const now = this._now()
    const t = Math.max(now, this.system.timestamp)
    const drift = t - now
    const batch = []

    const rec = await this.system.get(this.local.key)
    if (this._paused) throw new Error('Autobee paused')

    let witness = null
    if (rec) {
      const hint = await this.system.grantHint(this.local.key)
      if (this._paused) throw new Error('Autobee paused')
      if (hint && hint.weight > currentWeight(rec)) {
        witness = { weight: hint.weight, link: { key: hint.key, length: hint.length } }
      }
    }

    const approvalHints = optimistic
      ? null
      : { changed: this.system.promotions.changed, check: this._approvalCheck }
    const approvals = optimistic ? null : await this._collectApprovals()

    if (this._paused) {
      this._rearmApprovalHints(approvalHints)
      throw new Error('Autobee paused')
    }

    const pauseEpoch = this._pauseEpoch

    // a mailbox publication or local rotation can make the lookup stale
    if (!explicit && mailbox !== null && this._mailbox.isStale(mailbox, mailboxKey)) {
      mailbox = null
    }

    for (let i = 0; i < values.length; i++) {
      const value = values[i]
      const buffer = typeof value === 'string' ? b4a.from(value) : value
      const lnk = i === 0 ? links : []
      const node = this.writers.appendLocal(
        buffer,
        t,
        { start: i, end: values.length - 1 - i },
        lnk,
        optimistic,
        i === 0 ? witness : null,
        i === 0 ? approvals : null,
        i === 0 ? hash : null,
        drift,
        i === values.length - 1 ? mailbox : null
      )
      batch.push(node)
    }

    if (mailbox !== null && batch.length > 0) this._mailbox.markChecked(explicit)

    if (approvals !== null) {
      for (const a of approvals) {
        this._approvedPending.set(b4a.toString(a.key, 'hex'), a.weight)
      }
    }

    const last = batch[batch.length - 1]
    let fastForwards = this.stats.fastForwards

    await this._bump(false)

    // a fast-forward can take a drain over before our nodes went in
    while (
      this.stats.fastForwards !== fastForwards &&
      this.writers.localWriter.queue.includes(last) &&
      !this.closing &&
      !this._paused
    ) {
      fastForwards = this.stats.fastForwards
      await this._bump(false)
    }

    if (!last || this._pauseEpoch === pauseEpoch) return

    if (this.writers.localWriter.queue.includes(last)) {
      if (this.closing) throw new Error('Autobee closed')
      if (this._interrupting) throw INTERRUPT

      while (!last.flushed) {
        await this._progressSignal.wait()
        if (last.flushed) break
        if (this._lastError === INTERRUPT) throw INTERRUPT
        if (this.closing) throw new Error('Autobee closed')
        if (this._interrupting) throw INTERRUPT
      }
    } else if (!last.flushed) {
      if (this.closing) throw new Error('Autobee closed')
      throw new Error('Autobee append not stored')
    }

    if (this._draining) await this._draining
  }

  async _flushLocal() {
    // pull any available local nodes in before flushing
    while (!this._interrupting && (await this._bumpPendingWriters({ local: true }))) {
      // a bump that applied a batch flags the update itself
    }

    const local = this.writers.localWriter
    const applied = local.applied()
    // the last surviving applied batch owns the stamp, not a later undone one
    const views = applied > 0 ? local.queue[applied - 1].appliedViews : null

    this._flushingLocal = true
    let flushed = false

    try {
      flushed = await this.writers.flushLocal(views)
    } finally {
      this._flushingLocal = false
      if (flushed || this._paused) this._progressSignal.notify()
    }

    if (flushed) this._ackFlushes = views.flushes

    this._localSystemStart = this.system.bee.context.local.length
    this._localViewStart = this._workingBee.context.local.length
  }

  // lands from the drain once the head is in hand, 'move-to' says when
  moveTo(head) {
    if (this.closing) throw new Error('Autobee closed')

    // a head we were handed is one we trust
    this.trusted.pin(head.key)

    // a commit does not cover the head we move to
    if (this._remapper !== null && this._remapper.committing) {
      this._remapper.destroy()
      this._remapper = null
    }

    this._moveTo = head
    this.bumpSoon()
  }

  async _runMigration() {
    if (!this._handlers.migrate) {
      throw new Error('Missing migration handler')
    }

    const migration = this.system.migration
    this.system.migration = null

    await this._handlers.migrate(migration.views, migration.head)
  }

  async _applyFastForward(ff) {
    const changes = this._hasUpdate ? new UpdateChanges(this) : null
    if (changes) changes.track()

    const { head, version } = ff.inflated

    // the exact oplog coordinate, before the landing cleans its candidate up
    const reached = { key: ff.key, length: ff.inflated.length }

    const isRemap =
      this.system.version < MAPPED_AUTOBEE_VERSION && version >= MAPPED_AUTOBEE_VERSION

    // a remapped head replaces whatever we were about to remap ourselves, as
    // does a forced move during the commit: its walk no longer covers the head
    if (this._remapper !== null) {
      if (isRemap || this._remapper.committing) {
        this._remapper.destroy()
        this._remapper = null
      } else {
        this._remapper.cancel()
      }
    }

    const from = this.system.bee.head()
    const to = head

    this.system.bee.move(head)
    await this.system.reset()
    if (this.system.migration) await this._runMigration()

    this.bee.move(this.system.view)
    this._workingBee.move(this.system.view)

    if (this.system.version < MAPPED_AUTOBEE_VERSION) this.remapped = false
    this._remapFailed = false

    // a remap that already ended is replaced, a cancelled one picks up from here
    if (this._remapper !== null && this._remapper.finished) this._remapper = null
    if (!this.remapped && this._remapper === null) this._startRemap()

    this._approvalCheck = true

    // process any wakeup while fast-forward itself was in flight
    await this._applyWakeupHints()

    await this.writers.fastForwarded(ff)

    if (this._paused) this._progressSignal.notify()

    this._wakeup.announceReached(reached.key, reached.length)

    // we moved, so ask our peers to tell us their heads again
    this._requestWakeup()

    await this._update(changes, true)
    await this._storeBoot()

    await this._updateAcking()

    // the landing cancelled the remap, it picks up from here unless another
    // landing is ready. the guards _startRemap has are not needed: a remap only
    // exists once the boot migration is over, and a migration the landing
    // brought along was run above, before the remap is touched
    if (this._remapper !== null && this._nextFastForward() === null) this._remapper.restart()

    this.stats.fastForwards++
    this.emit('move-to', to, from)
  }

  replay() {
    return topo.replay(this)
  }
}

function isObject(o) {
  return typeof o === 'object' && o && !b4a.isBuffer(o)
}

function getBootOption(boot) {
  if (!boot) return null

  asserts.assert(!!boot.head, 'Boot from an oplog head, the legacy system pointer is gone')

  return boot
}

function noop() {}

function createAnchorCore(store, prologue, manifestData) {
  const manifest = {
    version: 2,
    hash: 'blake2b',
    prologue,
    allowPatch: false,
    quorum: 0,
    signers: [],
    userData: manifestData,
    linked: null
  }

  const core = store.get({
    manifest,
    active: false
  })

  return core
}

function crashSoon(err) {
  queueMicrotask(() => {
    throw err
  })
  throw err
}

function emitWarning(err) {
  safetyCatch(err)
  this.emit('warning', err)
}
