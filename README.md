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
  trustedPeers (reference) {},   // every writer we trust, see Fast-forward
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

Trigger a new apply cycle. Useful after replication to process new data.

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

Hint that a new writer core is available at `key` with at least `length` entries. Used to wake up replication when you learn about a peer out of band, see Wakeup hints.

#### `await db.setLocal(key, [options])`

Rotate the local writer to a different key. The new writer takes over as the active oplog.

#### `const chain = await db.weightProof([key], [options])`

Describe what backs a writer's weight, as the list of oplog blocks a peer has to read to check it. `key` defaults to the local writer, and `options.weight` to the weight the writer stands at.

```js
[
  { key, length }, // the block where a writer approved `key`
  { key, length }, // the block where that writer was approved itself
  ...              // and so on, the last one is the bootstrap's
]
```

The list is empty for the bootstrap, which needs no approval, and `null` when the writer does not hold the weight or the chain behind it is not there to describe, as after one of its approvers was removed.

#### `const ok = await db.verifyWeightProof(key, weight, chain, [options])`

Check a chain from `weightProof`, and return whether it proves that `key` was granted at least `weight`.

Each block has to carry an approval of the key before it, of `key` itself for the first, for at least `weight`. The chain counts from the first writer along it that your own order stands behind, or from the bootstrap. A writer your order already knows at that weight is answered without reading anything, otherwise the blocks are all fetched at once.

Options:

```js
{
  wait: true, // fetch the blocks from peers, false only reads what is stored
  timeout: 0  // how long to wait for each block, 0 for no limit
}
```

The proof says a writer was granted the weight, not that it still holds it: a removal you have not applied yet does not show.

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
  isIndexer: true, // default
  mailbox: null // { algorithm, publicKey }, how to share an encrypted message with the writer
}
```

`mailbox.algorithm` is one of `Autobee.MailboxAlgorithm` (`SealedBox`, a 32 byte
`crypto_box_seal` public key). Omitting it keeps the writer's current mailbox,
the latest one set wins. Removing the writer deletes it.

A mailbox can also be passed as just the public key, a Buffer, which means
`SealedBox`.

A writer can also set its own with `db.append(value, { mailbox })`, `value` may
be `null`, or by passing `mailbox` (or a promise for one) to the constructor, in
which case it is sent with the first append if it differs from the current one.

By default a mailbox key pair is generated and stored with the local writer,
available as `db.mailboxKeyPair`, and its public key is published the same way.
Rotating the local writer generates a new one. Pass `mailbox: false` to publish
nothing.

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

Positive answers are cached, and the default is `true` unless you supply `mostRecentTrusted`, in which case it is `false`.

Revoking a trusted writer is best effort. A view that was trusted once may already have been seen, and fast-forwarded onto, by other peers, so a revoke cannot take it back.

If you need to revoke a writer, rotate it instead, and keep in mind that any revoke ultimately depends on the cooperation of the writer being revoked. The effort is better spent up front: only promote writers you can truly trust.

A key you hand in yourself, through `fastForward.boot` or `moveTo`, is trusted from then on without asking the hook.

#### `mostRecentTrusted(target, reference)`

Return the oplog head you most recently vouched for, given the `target` view being considered.

Called at flush time to stamp your own oplog (with your view as `target` and a `null` reference), and again per candidate during discovery.

During discovery `target` is a view opened for the candidate. Reads through it wait for a peer for as long as the candidate stands, and fail once it is abandoned for a newer head or the db closes. Anything else the hook awaits is unbounded, so if it reaches beyond that view, put a timeout on it.

#### `trustedPeers(reference)`

Return the keys of every writer you trust, judged against the `reference` view. Optional.

An untrusted peer only tracks so many writers at once, and past that cap a fast-forward is its only way forward. Once a wakeup finds the peer tracking half that many the hook is called, and the newest head of every writer it returns is tried as a fast-forward candidate alongside the ones found through wakeups, so the peer does not have to wait for a trusted writer to announce itself.

The keys it returns are trusted as if `isTrusted` had accepted them. It is called again after a fast-forward lands if the peer is still past half the cap, and a hook that rejects is asked again on the next wakeup.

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

### Wakeup hints

A wakeup hint tells the db that a writer has new data. Peers send them to each other while connected, and `db.wakeup` lets you pass one in yourself.

Across restarts the db picks up where it left off: writers that received data while it was closed, and writers it had not caught up with yet, are hinted again when it opens.

At most 64 writers are remembered this way, and a writer the db still cannot catch up with after two days is forgotten. A forgotten writer is picked up again as soon as a peer announces it.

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
