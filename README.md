# autobee

Unstoppable, scalable multiwriter Hyperbee.

> **Still experimental and under heavy development. Expect breaking changes.**

```sh
npm install autobee
```

Multiple peers each write to their own local Hypercore. An `apply` function you provide merges those writes into a shared Hyperbee view deterministically. The view is consistent across all peers once they replicate.

## Usage

```js
const Autobee = require('autobee')
const Corestore = require('corestore')

const store = new Corestore('./my-db')

const db = new Autobee(store, null, { apply })
await db.ready()

// append some data
await db.append(Buffer.from(JSON.stringify({ hello: 'world' })))

// read it back from the view
const node = await db.view.get(Buffer.from('latest'))
console.log(JSON.parse(node.value))

async function apply(nodes, view, host) {
  for (const node of nodes) {
    const op = JSON.parse(node.value)

    if (op.addWriter) host.addWriter(op.addWriter)
    if (op.removeWriter) host.removeWriter(op.removeWriter)

    const w = view.write()
    w.tryPut(Buffer.from('latest'), node.value)
    await w.flush()
  }
}
```

To add a second writer and replicate:

```js
const db1 = new Autobee(store1, null, { apply })
await db1.ready()

// share db1.key with others so they can join
const db2 = new Autobee(store2, db1.key, { apply })
await db2.ready()

// db1 adds db2 as a writer
await db1.append(Buffer.from(JSON.stringify({ addWriter: db2.local.id })))

// replicate using any stream
const s1 = db1.replicate(true)
const s2 = db2.replicate(false)
s1.pipe(s2).pipe(s1)
```

## API

#### `const db = new Autobee(store, [key], [options])`

Create a new Autobee. `store` is a Corestore. `key` is the public key of an existing Autobee to join — omit or pass `null` to create a new one.

Options:

```js
{
  apply (nodes, view, host) {},  // called with batches of new nodes to apply to the view
  open (bee, db) {},             // called to create a custom view, return it
  close (view) {},               // called when the db closes
  update (view, changes) {},     // called after apply when the view has been updated
  encryptionKey: Buffer,         // 32-byte key to encrypt all data at rest
  encrypted: false,              // set true if using encryptionKey
  keyPair: { publicKey, secretKey }, // custom signing key pair for the local writer
  optimistic: true,              // allow optimistic writes from unknown writers
  isTrusted (key, reference) {}, // do we trust this writer, see Fast-forward
  mostRecentTrusted (target, reference) {}, // the head we vouch for, see Fast-forward
  warmup (view) {},              // prepare a candidate view, see Fast-forward
  ackThreshold: 32,              // flushes we may fall behind before acking, see Acking
  fastForward: {}                // see Fast-forward
}
```

#### `db.key`

The public key of this Autobee. Share this with peers so they can join.

#### `db.discoveryKey`

The discovery key. Use this to find peers on the network.

#### `db.id`

The public key encoded as a hex string.

#### `db.local`

The local writer Hypercore. Use `db.local.key` or `db.local.id` to identify this writer to others.

#### `db.view`

A read-only snapshot of the Hyperbee view. Updated after each apply cycle. Use the standard [Hyperbee](https://github.com/holepunks/hyperbee) API to read from it.

#### `db.bee`

Alias for `db.view`.

#### `db.writable`

`true` if this instance has been added as a writer.

#### `await db.append(value | values)`

Append one or more values to the local writer. Triggers an apply cycle.

```js
await db.append(Buffer.from('hello'))
await db.append([buf1, buf2, buf3])
```

`append` is shorthand for a single-use batch: it buffers the values in order,
flushes them as one multi-value append, then closes the batch. It resolves to
`undefined`. Every call increments `db.stats.appends` once.

Only strings and Buffers are valid values. `null`, `undefined`, numbers,
objects and nested arrays are rejected; an invalid element anywhere in an array
rejects the call without persisting the valid prefix. `[]` is an empty append.
The same rules apply to `batch.append`.

A non-optimistic append requires a locally confirmed writer
(`db.writers.writable`). Pass `{ optimistic: true }` to write without waiting
to be a confirmed writer:

```js
await db.append(buf, { optimistic: true })
```

Optimistic writes may use unknown or removed writers, subject to the existing
reader/apply policy. They do not promise a grant or global acceptance: an
optimistic node always reaches `apply`, whoever wrote it, and is always
recorded afterwards, while `apply` decides what it does. An optimistic append
still has to persist its nodes locally; before the system has any head
(genesis) an unknown writer cannot emit one, so the call rejects instead of
resolving before persistence. An op `apply` does not
accept must be handled in `apply` (ie. ignored) - throwing is a bug, as for any
other node, and closes the db. Rejection or removal is not a rollback: a write
that already persisted stays persisted.

Buffered values must fit the reader's batch limit: 1024 values normally, or 32
for an optimistic batch whose writer is not added. Removed and unadded writers
have different limits. A batch never splits itself to fit.

#### `const batch = db.batch([options])`

Create an exclusive append batch for the local writer. A batch is lazy and
single-use: nothing is locked until `await batch.ready()` or the first
`batch.append(value)`. `ready()` resolves to the batch itself and repeated
readiness shares one acquisition.

```js
const batch = db.batch()

// buffered in call order, each resolves to its 1-based local writer length
const first = await batch.append(buf1)
const second = await batch.append(buf2)

// one multi-value append, then the writer is released for good
const last = await batch.flush()
```

`db.batch({ optimistic: true })` allows an unknown or removed writer, with the
same reader/apply policy and grant caveats as `db.append`. Buffering never
enqueues: other appends and batches wait FIFO behind it, and implicit acks are
deferred until it releases. Replication and apply keep running. Buffering does
not read links, the clock, witnesses or approvals: `flush()` prepares those
once.

`batch.flush()` freezes the batch and runs once, sharing its result - including
the first rejection - with any later callers. It writes the buffered values as
one multi-value batch and resolves to the last 1-based local length, or `null`
when nothing was buffered. The returned length means the blocks were physically
persisted on the pinned core. It rejects if validation, permission, preparation
or the commit fails, if the batch can no longer be persisted, or if the db is
interrupted or closed. While the reader is still waiting on a link or a later
round it keeps waiting instead of rejecting work that may still land. An
untouched empty flush returns `null` without acquiring the writer or requiring
permission; an empty flush that already started acquiring waits for the
acquisition and releases it.

`batch.close()` is idempotent and discards anything unflushed. A close before
the flush has a ready, pinned writer cancels boot, rotation and acquisition
waits promptly and releases the writer. A queued acquisition's caller is freed
immediately, but its raw place in the queue stays until the current holder
releases it, so a later batch cannot jump ahead of the live FIFO order. Once a
flush has a pinned writer, that flush wins the race and `close()` only waits for
its settlement (without rethrowing its error). `db.close()` and interrupts can
still settle it as below.

Once a flushing batch's blocks are physically on disk it records the commit and
releases the writer, before the `update` hook runs. Persistence is not a success
shortcut though: a flush that is still pending when `db.close()` or an interrupt
settles it rejects promptly, even if its blocks already reached the core, and an
automatic close after a hook or storage failure rejects it with that original
error. The blocks themselves are retained on disk, not rolled back. Settlement
happens even while the shared drain is still unwinding, and does not cancel that
drain or its commit. A batch holds at most the reader batch limit (1024 normally,
32 for an unadded optimistic writer); appending past it rejects without
buffering, and a limit that shrinks during preparation rejects before enqueue.

#### Append hooks

The local commit is persisted and the writer released before the `update` hook
runs. An uncontended hook may therefore buffer the next batch:

```js
update (view, changes) {
  // this batch stays buffered; flush it after the hook returns
  next = db.batch()
  return next.append(buf)
}
```

That `next.append` resolves only while no other appender is queued: it acquires
the writer the hook's own commit just released.

A hook must not wait for work that the shared drain still has to finish. In a
contended cycle another appender can take the writer between the commit and the
hook; the hook then waits for that writer, while the appender's flush waits for
the drain that is running the hook. Awaiting a batch `flush()` that is already
in flight, or that otherwise needs this same drain, has the same cycle. A
pending local-writer rotation also needs the drain, so an acquisition blocked
behind it must not be awaited from the hook either.

When contention or a pending rotation is possible, schedule the whole
follow-up - acquisition, append and flush - after the hook returns:

```js
update (view, changes) {
  setImmediate(async () => {
    const next = db.batch()
    await next.append(buf)
    await next.flush()
  })
}
```

`db.flush()` is unrelated to a batch flush: it only waits for the boot/online
guard. On a fresh instance that guard can include the initial online drain, so
do not await it from a hook that the same drain is running; afterwards it is
safe. `db.append()` and batch `flush()` calls that need this drain are not.
Buffering an uncontended `batch.append()` is the supported case;
do not call `flush()` on that batch from inside the same hook, even when no
other appender is queued, because it waits for this drain too. A batch
`flush()` called after the hook returns is fine. Fast-forward hooks may run
before persistence and have no unconditional acquisition guarantee.

#### `await db.update()`

Trigger a new apply cycle. Useful after replication to process new data.

#### `await db.updated()`

Wait until the current apply cycle has finished.

#### `await db.flush()`

Wait until the boot/online guard has opened. On a fresh instance that can
include the initial online drain and its hooks; it does not wait for a later
drain or for a batch flush.

#### `stream = db.replicate(isInitiator)`

Create a replication stream. Pass `true` for the initiating side, `false` for the other.

```js
const s1 = db1.replicate(true)
const s2 = db2.replicate(false)
s1.pipe(s2).pipe(s1)
```

#### `db.wakeup({ key, length })`

Hint that a new writer core is available at `key` with at least `length` entries. Used to wake up replication when you learn about a peer out of band.

#### `await db.setLocal(key, [options])`

Rotate the local writer to a different key. The new writer takes over as the active oplog.

#### `db.setAcking(acking, [options])`

Override acking, which is otherwise driven by `isTrusted`, see Acking. `options.threshold` defaults to the current threshold.

#### `views = db.views()`

Returns the current system and view core positions. Used for replication coordination.

#### `Autobee.isAutobee(val)`

Returns `true` if `val` is an Autobee instance.

### Apply

The `apply` function is called with a batch of nodes from writers, a writable `view` (Hyperbee batch), and a `host` object.

```js
async function apply(nodes, view, host) {
  for (const node of nodes) {
    // node.key    — writer public key (Buffer)
    // node.value  — the value appended (Buffer)
    // node.length — position in the writer's core

    const op = JSON.parse(node.value)

    // manage writers
    if (op.addWriter) host.addWriter(op.addWriter)
    if (op.removeWriter) host.removeWriter(op.removeWriter)

    // write to the view
    const w = view.write()
    w.tryPut(Buffer.from('key'), node.value)
    await w.flush()
  }
}
```

#### `host.addWriter(key, [options])`

Add a writer by public key (Buffer or hex string). Options:

```js
{
  isIndexer: true // default
}
```

#### `host.removeWriter(key)`

Remove a writer by public key (Buffer or hex string).

#### `host.ackWriter(key)`

Deprecated, a no-op. Optimistic nodes are always recorded once applied, whether
or not apply acks the writer. Kept so existing apply functions keep working.

#### `host.interrupt(reason)`

Interrupt the current apply cycle. The db emits `'interrupt'` with the reason. Useful for pausing apply while waiting on external data.

#### `anchor = await host.createAnchor()`

Create an anchor node. Returns `{ key, length }`. Anchors are used to create a verifiable checkpoint in the log that can be used by future writers to prove causal ordering.

#### `host.genesis`

`true` if the system has not yet processed any nodes. Use this to bootstrap the first writer.

### Fast-forward

Fast-forward only ever deals in oplog heads — `{ key, length }` of a writer's core, never a system head.

Each flush stamps the head you vouch for into your own oplog, and peers read those stamps out of the writers they wake up on, so trust travels with the log.

A stamped head is followed when the key it names is trusted, or the writer that stamped it is. A writer that stamps nothing vouches for its own head.

#### `isTrusted(key, reference)`

Return whether `key` is a writer you trust, judged against the `reference` view.

Positive answers are cached until an undo rewinds the view, and the default is `true` unless you supply `mostRecentTrusted`, in which case it is `false`.

A key you hand in yourself, through `fastForward.boot` or `moveTo`, is trusted from then on without asking the hook.

#### `mostRecentTrusted(target, reference)`

Return the oplog head you most recently vouched for, given the `target` view being considered.

Called at flush time to stamp your own oplog (with your view as `target` and a `null` reference), and again per candidate during discovery.

During discovery `target` is a view opened for the candidate. Reads through it wait for a peer for as long as the candidate stands, and fail once it is abandoned for a newer head or the db closes. Anything else the hook awaits is unbounded, so if it reaches beyond that view, put a timeout on it.

#### `warmup(view)`

Prepare a candidate `view` before the fast-forward onto it is applied.

Called as soon as the candidate's view head is known, and runs alongside the block downloads the fast-forward is already doing rather than after them. Throw or reject to reject the candidate: the fast-forward is abandoned and the usual apply path catches up instead.

`view` is opened and closed through the `open` and `close` handlers, so don't build or close a db of your own. Reads through it wait for a peer for as long as the candidate stands, and fail once it is abandoned for a newer head or the db closes.

Only reads through `view` are cancelled with the candidate. Anything else the handler awaits, such as other cores or your own network calls, is up to you to time out: the fast-forward waits on the handler, and a candidate abandoned for a newer head cannot start on that head until it returns.

#### `fastForward.boot`

```js
{
  head: { key, length } // oplog head to boot from
}
```

`head` must be a v3 or newer oplog node. `length` is a floor, and can be left at `0` when only the key is known.

The key is marked trusted and its head is handed to the writers as a hint, so it is fast-forwarded onto like any other trusted head: only when it is far enough ahead to be worth it, and subject to `conservative`. A head that is close is caught up to by applying. Nothing waits on it, so a boot head nobody serves yet does not hold the db up. Use `moveTo` to land on a head regardless.

#### `fastForward.conservative`

Defaults to `false`. When `true`, only fast-forward once the system and view lengths the head stamps are held whole, either locally or by a connected peer.

The check runs at the end of the fast-forward, after the system has booted and the view head has been fetched, so a sparse view nobody can serve is skipped instead of landed on.

A node that landed via fast-forward holds its cores sparse, so it never satisfies the check for others. Leave it off unless every peer is warmed up to hold the view whole.

#### `db.moveTo(head)`

Fast-forward onto an oplog head, ignoring the usual distance and conservative checks, backwards included. Returns straight away: the db lands once the head is in hand and emits `'move-to'` with `(to, from)` when it has. The reads wait for a peer for as long as it takes, closing the db ends them, and a later `moveTo` replaces one that has not landed.

The db lands on the first head of that writer at or past `length`, not on its newest. While a move has not landed no other fast-forward runs.

The head's key is trusted from then on.

### Acking

Peers fast-forward onto the heads of writers they trust, so a trusted writer that has nothing to say still has to stamp its view progress into its own oplog.

Acking does that: an empty node is appended whenever the local writer falls `ackThreshold` (default `32`) flushes behind the system.

It is enabled for exactly the writers `isTrusted` accepts. The local key is judged when the db opens, after a fast-forward, and after the local writer rotates, so a writer that becomes trusted starts acking without being told to. `setAcking` overrides it until the next of those points.

### Encryption

Pass an `encryptionKey` to encrypt all writer cores and the view at rest.

```js
const db = new Autobee(store, null, {
  apply,
  encrypted: true,
  encryptionKey: crypto.randomBytes(32)
})
```

All peers must use the same encryption key.

### Static methods

#### `buf = Autobee.encodeValue(value, [opts])`

Encode a value into an Autobee block with optional metadata.

#### `value = Autobee.decodeValue(buf, [opts])`

Decode an Autobee block back to its value.

#### `Autobee.GENESIS`

`{ length: 0, key: null }`. The empty head used to represent the genesis state.

## License

Apache-2.0
