const b4a = require('b4a')
const encoding = require('./encoding.js')

exports.currentWeight = currentWeight
exports.resolveWeight = resolveWeight
exports.verifyClaim = verifyClaim
exports.describeProof = describeProof
exports.verifyProof = verifyProof

function currentWeight(rec) {
  if (!rec) return 0
  if (rec.maxWeight > 0 && rec.isGenesis) return rec.maxWeight
  return rec.weight
}

function seedWeight(auto, node) {
  if (node.length === 1 && b4a.equals(node.key, auto.key)) return auto.bootstrapWeight
  return 0
}

// wait: false never goes to the network, a claim it cannot check does not count
async function resolveWeight(auto, node, wait) {
  const rec = await auto.system.get(node.key)
  const prev = rec ? currentWeight(rec) : seedWeight(auto, node)

  const witness = node.witness
  if (!witness) return prev

  const { weight, link } = witness
  if (weight <= prev) return prev
  if (!(await verifyClaim(auto, node.key, weight, link, wait))) return prev

  return weight
}

async function verifyClaim(auto, key, weight, link, wait) {
  if (!link || !link.length) return false

  const anchor = await readOplogNode(auto, link.key, link.length, wait)
  if (anchor === null) return false

  const entry = anchor.approvals ? anchor.approvals.find((a) => b4a.equals(a.key, key)) : null
  if (!entry || entry.weight < weight) return false

  return approverQualified(auto, link.key, entry.weight)
}

// the approval sits in the causal past of any citation of it, so the approver's
// record is lower-bounded by the standing it held when it approved - no need to
// walk its own witness chain back to genesis
async function approverQualified(auto, key, weight) {
  if (b4a.equals(key, auto.key)) return auto.bootstrapWeight >= weight

  const rec = await auto.system.get(key)
  return currentWeight(rec) >= weight
}

async function readOplogNode(auto, key, length, wait) {
  const core = auto.openCore(key)

  try {
    await core.ready()
    const block = await core.get(length - 1, { wait })
    return block === null ? null : encoding.decodeOplog(block)
  } finally {
    await core.close()
  }
}

// the approval blocks backing a weight, back to the bootstrap
async function describeProof(auto, key, weight) {
  const chain = []
  const seen = new Set()

  while (!b4a.equals(key, auto.key)) {
    const hex = b4a.toString(key, 'hex')
    if (seen.has(hex)) return null
    seen.add(hex)

    const hint = await auto.system.grantHint(key)
    if (hint === null || hint.weight < weight) return null

    chain.push({ key: hint.key, length: hint.length })
    key = hint.key
  }

  return auto.bootstrapWeight >= weight ? chain : null
}

async function verifyProof(auto, key, weight, chain, { wait = true, timeout = 0 } = {}) {
  const own = await auto.system.get(key)
  if (own !== null && own.isRemoved) return false
  if (knownWeight(auto, key, own) >= weight) return true

  const hops = await Promise.all(chain.map((link) => loadHop(auto, link, wait, timeout)))

  for (const hop of hops) {
    if (hop === null || b4a.equals(hop.key, key)) return false

    const entry = hop.approvals.find((a) => b4a.equals(a.key, key))
    if (!entry || entry.weight < weight) return false
    if (hop.root >= weight) return true

    key = hop.key
  }

  return false
}

async function loadHop(auto, link, wait, timeout) {
  const [approvals, rec] = await Promise.all([
    readApprovals(auto, link, wait, timeout),
    auto.system.get(link.key)
  ])

  return approvals === null
    ? null
    : { key: link.key, approvals, root: knownWeight(auto, link.key, rec) }
}

function knownWeight(auto, key, rec) {
  const standing = rec ? Math.max(currentWeight(rec), rec.maxWeight) : 0
  return b4a.equals(key, auto.key) ? Math.max(standing, auto.bootstrapWeight) : standing
}

async function readApprovals(auto, link, wait, timeout) {
  const core = auto.openCore(link.key)

  try {
    await core.ready()
    const block = await core.get(link.length - 1, { wait, timeout })
    if (block === null) return null
    return encoding.decodeOplog(block).approvals || null
  } catch {
    return null
  } finally {
    await core.close()
  }
}
