const test = require('brittle')
const crypto = require('hypercore-crypto')
const ns = require('../lib/namespaces.js')

test('namespaces - constants match their derivation', function (t) {
  const [signer, view, hash] = crypto.namespace('autobase', 4)
  const [entropy] = crypto.namespace('autobase/entropy', 2)
  const [mapped] = crypto.namespace('autobee/remap', 1)

  t.alike(ns.NS_SIGNER_NAMESPACE, signer)
  t.alike(ns.NS_VIEW_BLOCK_KEY, view)
  t.alike(ns.NS_HASH_KEY, hash)
  t.alike(ns.GENESIS_ENTROPY, entropy)
  t.alike(ns.NS_MAPPED, mapped)
})
