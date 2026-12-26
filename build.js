const Hyperschema = require('hyperschema')
const path = require('path')

const buildAutobaseSchema = require('./encoding/compat.js')

const DIR = path.join(__dirname, 'encoding')
const SPEC = path.join(DIR, 'spec', 'autobee')

const schema = Hyperschema.from(SPEC, { versioned: false })
const auto = schema.namespace('autobee')

auto.require(path.join(DIR, 'legacy.js'))

buildAutobaseSchema(schema, DIR)

auto.register({
  name: 'system-info-v3',
  fields: [
    {
      name: 'timestamp',
      type: 'uint',
      required: true
    },
    {
      name: 'flushes',
      type: 'uint',
      required: true
    },
    {
      name: 'view',
      type: '@autobee/link',
      required: true
    },
    {
      name: 'heads',
      type: '@autobee/link',
      array: true,
      required: true
    },
    {
      name: 'indexers',
      type: '@autobee/link',
      array: true // just for compat
    },
    {
      name: 'pending',
      type: 'bool',
      array: true
    },
    {
      name: 'hash',
      type: 'fixed8'
    }
  ]
})

auto.register({
  name: 'system-info-v5',
  fields: [
    {
      name: 'timestamp',
      type: 'uint',
      required: true
    },
    {
      name: 'flushes',
      type: 'uint',
      required: true
    },
    {
      name: 'view',
      type: '@autobee/link',
      required: true
    },
    {
      name: 'heads',
      type: '@autobee/weighted-link',
      array: true,
      required: true
    },
    {
      name: 'pending',
      type: 'bool',
      array: true
    },
    {
      name: 'hash',
      type: 'fixed8'
    }
  ]
})

auto.register({
  name: 'system-info',
  versions: [
    {
      version: 1,
      type: '@autobase-compat/info-v1',
      map: 'infoLegacyMap'
    },
    {
      version: 2,
      type: '@autobase-compat/info-v2'
    },
    {
      version: 3,
      type: '@autobee/system-info-v3'
    },
    {
      version: 4,
      type: '@autobee/system-info-v3'
    },
    {
      version: 5,
      type: '@autobee/system-info-v5'
    }
  ]
})

auto.register({
  name: 'system-writer-v4',
  fields: [
    {
      name: 'isRemoved',
      type: 'bool',
      required: true
    },
    {
      name: 'isOplog',
      type: 'bool',
      required: true
    },
    {
      // resolved sort weight of the writer's last applied node
      name: 'weight',
      type: 'uint',
      required: true
    },
    {
      // granted capability - written only by apply ops
      name: 'maxWeight',
      type: 'uint',
      required: true
    },
    {
      name: 'length',
      type: 'uint',
      required: true
    },
    {
      name: 'clock',
      type: 'uint',
      required: true
    },
    {
      // genesis or anchor
      name: 'isGenesis',
      type: 'bool',
      required: true
    },
    {
      name: 'isAnchor',
      type: 'bool',
      required: true
    },
    {
      name: 'timestamp',
      type: 'int',
      required: false
    }
  ]
})

auto.register({
  name: 'system-writer-v5',
  fields: [
    {
      name: 'isRemoved',
      type: 'bool',
      required: true
    },
    {
      name: 'isOplog',
      type: 'bool',
      required: true
    },
    {
      // genesis or anchor
      name: 'isGenesis',
      type: 'bool',
      required: true
    },
    {
      // resolved sort weight of the writer's last applied node
      name: 'weight',
      type: 'uint',
      required: true
    },
    {
      // granted capability - written only by apply ops
      name: 'maxWeight',
      type: 'uint',
      required: true
    },
    {
      name: 'length',
      type: 'uint',
      required: true
    },
    {
      name: 'timestamp',
      type: 'uint',
      required: true
    }
  ]
})

auto.register({
  name: 'system-writer',
  versions: [
    {
      version: 3, // hack: autobase member max flag is 2, so buffer[0] < 4
      type: '@autobase-compat/member',
      map: 'memberLegacyMap'
    },
    {
      version: 4,
      type: '@autobee/system-writer-v4'
    },
    {
      version: 5,
      type: '@autobee/system-writer-v5'
    }
  ]
})

auto.register({
  name: 'link',
  compact: true,
  fields: [
    {
      name: 'key',
      type: 'fixed32',
      required: true
    },
    {
      name: 'length',
      type: 'uint',
      required: true
    },
    {
      // older formats carry no weight
      name: 'weight',
      type: 'uint',
      constant: 0
    }
  ]
})

auto.register({
  name: 'weighted-link',
  compact: true,
  fields: [
    {
      name: 'key',
      type: 'fixed32',
      required: true
    },
    {
      name: 'length',
      type: 'uint',
      required: true
    },
    {
      name: 'weight',
      type: 'uint',
      required: true
    }
  ]
})

auto.register({
  name: 'migrated-head',
  compact: true,
  fields: [
    {
      name: 'system',
      type: '@autobee/link',
      required: true
    },
    {
      name: 'view',
      type: '@autobee/link',
      required: false
    }
  ]
})

auto.register({
  name: 'external-batch',
  compact: true,
  fields: [
    {
      name: 'key',
      type: 'fixed32',
      required: true
    },
    {
      name: 'start',
      type: 'uint',
      required: true
    },
    {
      name: 'length',
      type: 'uint',
      required: true
    }
  ]
})

auto.register({
  name: 'batch',
  compact: true,
  fields: [
    {
      name: 'start',
      type: 'uint',
      required: true
    },
    {
      name: 'end',
      type: 'uint',
      required: true
    }
  ]
})

auto.register({
  name: 'views',
  compact: true,
  fields: [
    {
      name: 'flushes',
      type: 'uint',
      required: true
    },
    {
      name: 'system',
      type: '@autobee/external-batch',
      required: true
    },
    {
      name: 'view',
      type: '@autobee/external-batch',
      required: false
    }
  ]
})

auto.register({
  name: 'signed-backer',
  fields: [
    {
      name: 'key',
      type: 'fixed32',
      required: true
    },
    {
      name: 'length',
      type: 'uint',
      required: true
    },
    {
      name: 'signature',
      type: 'fixed64',
      required: true
    },
    {
      name: 'manifest',
      type: 'buffer',
      required: true
    }
  ]
})

auto.register({
  name: 'witness',
  fields: [
    {
      name: 'weight',
      type: 'uint',
      required: true
    },
    {
      name: 'backer',
      type: '@autobee/signed-backer',
      required: true
    }
  ]
})

auto.register({
  name: 'attestation',
  fields: [
    {
      name: 'key',
      type: 'fixed32',
      required: true
    },
    {
      name: 'weight',
      type: 'uint',
      required: true
    },
    {
      name: 'signature',
      type: 'fixed64',
      required: true
    }
  ]
})

auto.register({
  name: 'grant-witness',
  compact: true,
  fields: [
    {
      name: 'weight',
      type: 'uint',
      required: true
    },
    {
      name: 'link',
      type: '@autobee/link',
      required: true
    }
  ]
})

auto.register({
  name: 'approval',
  compact: true,
  fields: [
    {
      name: 'key',
      type: 'fixed32',
      required: true
    },
    {
      name: 'weight',
      type: 'uint',
      required: true
    }
  ]
})

auto.register({
  name: 'trusted-head',
  fields: [
    {
      name: 'key',
      type: 'fixed32',
      required: true
    },
    {
      name: 'length',
      type: 'uint',
      required: true
    },
    {
      name: 'flushes',
      type: 'uint',
      required: true
    }
  ]
})

auto.register({
  name: 'mailbox-algorithm',
  enum: ['SealedBox']
})

auto.register({
  name: 'mailbox',
  compact: true,
  fields: [
    {
      name: 'algorithm',
      type: '@autobee/mailbox-algorithm',
      required: true
    },
    {
      name: 'publicKey',
      type: 'buffer',
      required: true
    }
  ]
})

auto.register({
  name: 'system-mailbox-v1',
  fields: [
    {
      name: 'algorithm',
      type: '@autobee/mailbox-algorithm',
      required: true
    },
    {
      name: 'publicKey',
      type: 'buffer',
      required: true
    }
  ]
})

auto.register({
  name: 'system-mailbox',
  versions: [
    {
      version: 1,
      type: '@autobee/system-mailbox-v1'
    }
  ]
})

auto.register({
  name: 'oplog-message-v3',
  fields: [
    {
      name: 'timestamp',
      type: 'uint',
      required: true
    },
    {
      name: 'links',
      type: '@autobee/link',
      array: true,
      required: true
    },
    {
      name: 'batch',
      type: '@autobee/batch'
    },
    {
      name: 'views',
      type: '@autobee/views',
      inline: true
    },
    {
      name: 'optimistic',
      type: 'bool'
    },
    {
      name: 'value',
      type: 'buffer'
    },
    {
      name: 'witness',
      type: '@autobee/witness'
    },
    {
      name: 'attestations',
      type: '@autobee/attestation',
      array: true
    },
    {
      name: 'trusted',
      type: '@autobee/trusted-head',
      array: true
    }
  ]
})

auto.register({
  name: 'oplog-message-v4',
  fields: [
    {
      name: 'timestamp',
      type: 'uint',
      required: true
    },
    {
      name: 'links',
      type: '@autobee/link',
      array: true,
      required: true
    },
    {
      name: 'batch',
      type: '@autobee/batch'
    },
    {
      name: 'views',
      type: '@autobee/views'
    },
    {
      name: 'trusted',
      type: '@autobee/link',
      array: true
    },
    {
      name: 'witness',
      type: '@autobee/grant-witness'
    },
    {
      name: 'approvals',
      type: '@autobee/approval',
      array: true
    },
    {
      name: 'optimistic',
      type: 'bool'
    },
    {
      name: 'value',
      type: 'buffer'
    },
    {
      name: 'hash',
      type: 'fixed8'
    },
    {
      name: 'weightHint',
      type: 'uint'
    },
    {
      name: 'drift',
      type: 'uint'
    },
    {
      name: 'mailbox',
      type: '@autobee/mailbox',
      constant: null
    }
  ]
})

auto.register({
  name: 'oplog-message-v5',
  fields: [
    {
      name: 'timestamp',
      type: 'uint',
      required: true
    },
    {
      name: 'links',
      type: '@autobee/weighted-link',
      array: true,
      required: true
    },
    {
      name: 'batch',
      type: '@autobee/batch'
    },
    {
      name: 'views',
      type: '@autobee/views'
    },
    {
      name: 'trusted',
      type: '@autobee/link',
      array: true
    },
    {
      name: 'witness',
      type: '@autobee/grant-witness'
    },
    {
      name: 'approvals',
      type: '@autobee/approval',
      array: true
    },
    {
      name: 'optimistic',
      type: 'bool'
    },
    {
      name: 'value',
      type: 'buffer'
    },
    {
      name: 'hash',
      type: 'fixed8'
    },
    {
      name: 'weightHint',
      type: 'uint'
    },
    {
      name: 'drift',
      type: 'uint'
    },
    {
      name: 'mailbox',
      type: '@autobee/mailbox'
    }
  ]
})

auto.register({
  name: 'oplog',
  versions: [
    {
      version: 0,
      type: '@autobase-compat/oplog-message-v0'
    },
    {
      version: 1,
      type: '@autobase-compat/oplog-message-v1'
    },
    {
      version: 2,
      type: '@autobase-compat/oplog-message-v2'
    },
    {
      version: 3,
      type: '@autobee/oplog-message-v3',
      map: 'oplogLegacyMap'
    },
    {
      version: 4,
      type: '@autobee/oplog-message-v4'
    },
    {
      version: 5,
      type: '@autobee/oplog-message-v5'
    }
  ]
})

auto.register({
  name: 'manifest-data',
  compact: false,
  fields: [
    {
      name: 'version',
      type: 'uint',
      required: true
    },
    {
      name: 'legacyBlocks',
      type: 'uint',
      required: false
    },
    {
      name: 'namespace',
      type: 'fixed32',
      required: false
    }
  ]
})

Hyperschema.toDisk(schema, SPEC)
