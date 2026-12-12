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
  onblock (roomKey, writerKey, firstSeq, count) {}, // sync or async remote batch admission, see Catch-up throttling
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

Optionally pass `{ optimistic: true }` to write without waiting to be a confirmed writer.

```js
await db.append(buf, { optimistic: true })
```

An optimistic node always reaches `apply`, whoever wrote it, and is always
recorded afterwards. `apply` decides what it does: call `host.addWriter` to
grant the writer, or do nothing to leave it unwritable. An op `apply` does not
accept must be handled in `apply` (ie. ignored) - throwing is a bug, as for any
other node, and closes the db.

#### `await db.update()`

Trigger a new apply cycle. Useful after replication to process new data. Also reopens remote admission after `onblock` returned `false` (see Catch-up throttling).

#### `await db.updated()`

Wait until the current apply cycle has finished.

#### `await db.flush()`

Wait until all known writers have been fully indexed.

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

#### `await db.holdAcks()`

Stop appending acks to the local writer until `releaseAcks()`, so only your own appends land there meanwhile: the next ones go to `db.local.length`, `db.local.length + 1`, and so on. Holds nest. Resolves once an ack already being appended has landed, so `db.local.length` includes it.

#### `db.releaseAcks()`

Release a hold. When the last one is released, an ack that came due meanwhile is appended.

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

### Catch-up throttling

An optional `onblock(roomKey, writerKey, firstSeq, count)` decides whether a new remote writer batch is admitted. `roomKey` is `db.key`, `writerKey` is the writer's oplog public key, and the batch covers zero-based sequence numbers `[firstSeq, firstSeq + count)`. Return `true` to admit the whole batch, `false` to defer it, or a promise that resolves to either. One scheduler can serve every room:

```js
const a = new Autobee(storeA, keyA, { apply, onblock })
const b = new Autobee(storeB, keyB, { apply, onblock })

function onblock(roomKey, writerKey, firstSeq, count) {
  // a boolean is used immediately, a promise is awaited by this room's drain
  return scheduler.admit(roomKey, count)
}

// when the room is allowed to catch up again
await a.update()
```

An async result holds only the returning room's drain. Other rooms keep running. While the decision is outstanding, this room cannot finish local appends, replay or a newly announced writer that needs the drain, so a promise that never settles pins them. A resolved `false` is different: it parks only new remote collection and lets that local work continue as described below. A settled non-boolean value goes through the usual handler error path, as does a rejection while the offer is still being awaited. Do not wait for a same-room drain operation (`db.update()`, `db.updated()` or an append completing) from inside the callback: the drain that called it cannot finish while it waits.

The wait is abandoned only when a fast-forward that needs the drain becomes usable, an explicit `db.moveTo` is queued, or the db closes; an ordinary wakeup does not cancel it. Abandoning the offer does not cancel the caller's promise and does not park the room: the fast-forward lands (or the close proceeds) without that batch, and a late resolution or rejection of the abandoned promise is ignored. While the promise is pending, a newly announced writer whose core the drain still has to open waits with it; heads the room already tracks keep inflating and can still fast-forward.

A deferred batch is not shifted, applied or partially accepted, and the room stops collecting new remote batches. Work admitted earlier can finish, and local appends, replay used to restore ordering, and legacy migration continue: they are not charged to the hook. Replay is only discovered from the room's own saved writes: a range one of them linked, and what those batches linked in turn, is restored without asking when a landing on another branch left it out, while a batch past it still needs a grant. Applying a remote range earlier does not by itself make it replayable — a range only a peer links still goes through the hook. The proof must reach a batch boundary on a writer core that has not reorged; an anchor naming a single node inside a multi-block append, or history from a reorged core, cannot restore a whole batch by itself and stays with the hook. A batch is admitted or deferred whole, so a batch larger than the usual burst must be handled by the caller's policy, for example admit one and carry the debt.

Admission reopens only through `db.update()`: `db.updated()` is a wait, not a grant, and automatic wakes do not retry. Fast-forward discovery and landing keep working while deferred, so a permanently denying hook leaves the room catching up only by fast-forward; with no eligible trusted head it stays behind, which is expected. A settled non-boolean result goes through the usual handler error path instead of being treated as a grant.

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

Acks are appended to the local writer between your own appends. `holdAcks` pauses them while you append nodes whose positions you need to know in advance.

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
