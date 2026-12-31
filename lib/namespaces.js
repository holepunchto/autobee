const b4a = require('b4a')

// crypto.namespace('autobase', 4)
exports.NS_SIGNER_NAMESPACE = hex(
  '3418ef42d8d19fe32b0331940ec158444921fce7190236fbd6cb5460d431592a'
)
exports.NS_VIEW_BLOCK_KEY = hex('0c246ba8c6b578479ac948d37bf94a7153a05321638b46534b5a7f8ff73b02d4')
exports.NS_HASH_KEY = hex('c388d1bc00239009be3dde0e4440ad3ca341376b89d95843ee541bc31bb94511')

// crypto.namespace('autobase/entropy', 2)
exports.GENESIS_ENTROPY = hex('a6fea3a8774fc9479c09e6b336fa1f726d90c71cdca949c1ff85ba64467bda5c')

// crypto.namespace('autobee/remap', 1)
exports.NS_MAPPED = hex('b42a672ff9010696affc45a97892c92126001c93698b0210780dbed2daea129d')

function hex(s) {
  return b4a.from(s, 'hex')
}
