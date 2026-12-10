/* eslint-env mocha */
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')
const { promisify } = require('util')
const { Compiler } = require('protodef')
const minecraftData = require('minecraft-data')
const { createSerializer, createDeserializer } = require('../src/transforms/serializer')

const runNode = promisify(execFile)
const SERIALIZER = require.resolve('../src/transforms/serializer')
const CONTEXTS = ['sizeOfCtx', 'writeCtx', 'readCtx']

const nbt = (name) => ({
  type: 'compound',
  ...(name !== undefined && { name }),
  value: {
    text: { type: 'string', value: 'ohi' },
    long: { type: 'long', value: [12, 42] },
    list: { type: 'list', value: { type: 'int', value: [4, 5] } },
    nested: { type: 'compound', value: { ints: { type: 'intArray', value: [12, 42] } } }
  }
})
const uuid = 'a01e3843-e521-3998-958a-f459800e4d11'
const slot = { itemCount: 3, itemId: 7, addedComponentCount: 0, removedComponentCount: 1, components: [], removeComponents: [{ type: 'damage' }] }
const steps = [{ dX: 1, dY: -2, dZ: 3, ticks: 2 }, { dX: -32768, dY: 32767, dZ: 0, ticks: 300 }]
const entityVelocity = ['play', 'toClient', 'entity_velocity', { entityId: 7, velocity: { x: 1.5, y: -20, z: 300 } }]

const modernPackets = [
  ['login', 'toServer', 'login_start', { username: 'bot', playerUUID: uuid }],
  ['login', 'toClient', 'disconnect', { reason: '{"text":"bye"}' }],
  ['configuration', 'toClient', 'registry_data', { id: 'minecraft:chat_type', entries: [{ key: 'a', value: nbt() }, { key: 'b', value: undefined }] }],
  ['configuration', 'toServer', 'finish_configuration', {}],
  ['play', 'toClient', 'system_chat', { content: nbt(), isActionBar: true }],
  ['play', 'toClient', 'set_slot', { windowId: 0, stateId: 300, slot: 36, item: slot }],
  ['play', 'toServer', 'teleport_confirm', { teleportId: 1234 }]
]

// [state, direction, name, params]
const packets = {
  '1.8.8': [
    ['login', 'toServer', 'login_start', { username: 'bot' }],
    ['login', 'toClient', 'disconnect', { reason: '{"text":"bye"}' }],
    ['play', 'toClient', 'set_slot', { windowId: 0, slot: 36, item: { blockId: 5, itemCount: 56, itemDamage: 2, nbtData: nbt('test') } }],
    ['play', 'toServer', 'chat', { message: 'hello' }]
  ],
  '1.21.4': [...modernPackets,
    ['play', 'toClient', 'entity_velocity', { entityId: 7, velocity: { x: 1, y: -2, z: 3 } }]],
  26.3: [...modernPackets, entityVelocity,
    ['play', 'toClient', 'rel_entity_move', { entityId: 7, move: { onGround: true, steps } }]],
  26.4: [...modernPackets, entityVelocity,
    ['play', 'toClient', 'rel_entity_move', { entityId: 7, move: { onGround: true, startImmediately: true, steps } }]]
}

describe('protocol cache', function () {
  this.timeout(60000)

  const environment = { ...process.env }
  const { generate } = Compiler.ReadCompiler.prototype
  let dir

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nmp-proto-cache-test-'))
    delete process.env.NMP_PROTO_CACHE
    process.env.NMP_PROTO_CACHE_DIR = dir
  })

  afterEach(() => {
    delete Compiler.ReadCompiler.prototype.generate
    assert.strictEqual(Compiler.ReadCompiler.prototype.generate, generate)
    for (const name of ['NMP_PROTO_CACHE', 'NMP_PROTO_CACHE_DIR']) {
      if (environment[name] === undefined) delete process.env[name]
      else process.env[name] = environment[name]
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  // A new customPackets object skips the protocols already held in memory
  const serializer = (version, state, direction, customPackets = {}) =>
    createSerializer({ version, state, isServer: direction === 'toClient', customPackets })
  const deserializer = (version, state, direction) =>
    createDeserializer({ version, state, isServer: direction === 'toServer', customPackets: {} })

  const uncached = (create) => {
    process.env.NMP_PROTO_CACHE = '0'
    try { return create() } finally { delete process.env.NMP_PROTO_CACHE }
  }
  const assertHit = (create) => {
    Compiler.ReadCompiler.prototype.generate = () => assert.fail('expected a cache hit')
    try { return create() } finally { delete Compiler.ReadCompiler.prototype.generate }
  }
  const assertMiss = (create) => {
    let compiled = false
    Compiler.ReadCompiler.prototype.generate = function () {
      compiled = true
      return generate.call(this)
    }
    try { return create() } finally {
      delete Compiler.ReadCompiler.prototype.generate
      assert.ok(compiled, 'expected a cache miss')
    }
  }
  // The compiler gives anonymous fields random names
  const reproducibly = (create) => {
    const { random } = Math
    let calls = 0
    Math.random = () => (++calls * Math.SQRT2) % 1
    try { return create() } finally { Math.random = random }
  }
  const assertSameProtocol = (actual, expected) => {
    for (const context of CONTEXTS) {
      assert.deepStrictEqual(Object.keys(actual[context]), Object.keys(expected[context]))
      for (const [type, fn] of Object.entries(expected[context])) {
        assert.strictEqual(String(actual[context][type]), String(fn), `${context}.${type}`)
      }
    }
  }

  for (const [version, versionPackets] of Object.entries(packets)) {
    describe(`${version}v`, () => {
      const { protocol } = minecraftData(version)
      for (const state of Object.keys(protocol).filter(key => key !== 'types')) {
        for (const direction of ['toServer', 'toClient']) {
          it(`stores and loads ${state} ${direction}`, () => {
            const expected = uncached(() => reproducibly(() => serializer(version, state, direction).proto))
            assert.deepStrictEqual(fs.readdirSync(dir), [])
            assertSameProtocol(assertMiss(() => reproducibly(() => serializer(version, state, direction).proto)), expected)
            const files = fs.readdirSync(dir)
            assert.strictEqual(files.length, 1)
            assert.match(files[0], /^[0-9a-f]{64}$/)
            const cached = assertHit(() => serializer(version, state, direction).proto)
            assertSameProtocol(cached, expected)
            // Compiled types are per protocol, only native ones are shared
            assert.notStrictEqual(cached.readCtx, assertHit(() => serializer(version, state, direction).proto).readCtx)
            assertHit(() => deserializer(version, state, direction))
            assert.deepStrictEqual(fs.readdirSync(dir), files)
          })
        }
      }

      for (const [state, direction, name, params] of versionPackets) {
        it(`encodes and decodes ${state} ${direction} ${name}`, () => {
          const packet = { name, params }
          const [expected, expectedPacket] = uncached(() => {
            const buffer = serializer(version, state, direction).createPacketBuffer(packet)
            return [buffer, deserializer(version, state, direction).parsePacketBuffer(buffer)]
          })
          assertMiss(() => serializer(version, state, direction))
          const buffer = assertHit(() => serializer(version, state, direction)).createPacketBuffer(packet)
          assert.strictEqual(buffer.toString('hex'), expected.toString('hex'))
          const parsed = assertHit(() => deserializer(version, state, direction)).parsePacketBuffer(buffer)
          assert.deepStrictEqual(parsed, expectedPacket)
          assert.strictEqual(parsed.metadata.size, buffer.length)
        })
      }
    })
  }

  it('tells custom packets apart', () => {
    const custom = type => ({
      1.8: { play: { toServer: { types: { packet_held_item_slot: ['container', [{ name: 'slotId', type }]] } } } }
    })
    const size = type => serializer('1.8.8', 'play', 'toServer', custom(type))
      .createPacketBuffer({ name: 'held_item_slot', params: { slotId: 1 } }).length
    assert.deepStrictEqual(['i16', 'i32', 'i16', 'i32'].map(size), [3, 5, 3, 5])
    assert.strictEqual(fs.readdirSync(dir).length, 2)
  })

  it('recompiles when a datatype source changes', async () => {
    const source = path.join(__dirname, '..', 'src', 'datatypes', 'compiler-minecraft.js')
    const script = `
      const fs = require('fs')
      const { readFileSync } = fs
      fs.readFileSync = (file, ...args) => {
        const content = readFileSync(file, ...args)
        return file === ${JSON.stringify(source)} && args.length === 0 ? Buffer.concat([content, Buffer.from(process.argv[1])]) : content
      }
      require(${JSON.stringify(SERIALIZER)}).createSerializer({ version: '1.8.8', state: 'login' })`
    for (const [edit, entries] of [['', 1], ['', 1], ['// edited', 2]]) {
      await runNode(process.execPath, ['-e', script, '--', edit])
      assert.strictEqual(fs.readdirSync(dir).length, entries)
    }
  })

  it('replaces damaged entries', () => {
    const create = () => reproducibly(() => serializer('1.8.8', 'play', 'toServer').proto)
    const expected = create()
    const [name] = fs.readdirSync(dir)
    const file = path.join(dir, name)
    const entry = fs.readFileSync(file)
    const flipped = Buffer.from(entry)
    flipped[flipped.length - 1000] ^= 1
    for (const damaged of [Buffer.alloc(0), Buffer.alloc(40), Buffer.alloc(entry.length), entry.subarray(0, entry.length / 2), flipped]) {
      fs.writeFileSync(file, damaged)
      assertSameProtocol(assertMiss(create), expected)
      assertSameProtocol(assertHit(create), expected)
      assert.deepStrictEqual(fs.readdirSync(dir), [name])
    }
  })

  it('compiles when the cache is unusable', () => {
    const file = path.join(dir, 'file')
    fs.writeFileSync(file, '')
    process.env.NMP_PROTO_CACHE_DIR = path.join(file, 'cache')
    assertMiss(() => serializer('1.8.8', 'login', 'toServer'))

    // Entries can be neither read nor replaced when directories take their place
    process.env.NMP_PROTO_CACHE_DIR = dir
    fs.rmSync(file)
    serializer('1.8.8', 'login', 'toServer')
    const [name] = fs.readdirSync(dir)
    fs.rmSync(path.join(dir, name))
    fs.mkdirSync(path.join(dir, name, 'child'), { recursive: true })
    assertMiss(() => serializer('1.8.8', 'login', 'toServer'))
  })

  it('reports an invalid protocol like the compiler does', () => {
    const invalid = { 1.8: { play: { toServer: { types: { packet_chat: ['nonexistent', {}] } } } } }
    assert.throws(() => serializer('1.8.8', 'play', 'toServer', invalid), /Unknown parametrizable type/)
    assert.deepStrictEqual(fs.readdirSync(dir), [])
  })

  it('is bypassed by NMP_PROTO_CACHE=0', () => {
    serializer('1.8.8', 'login', 'toServer')
    const files = fs.readdirSync(dir)
    uncached(() => {
      assertMiss(() => serializer('1.8.8', 'login', 'toServer'))
      assertMiss(() => serializer('1.8.8', 'login', 'toClient'))
      process.env.NMP_PROTO_CACHE_DIR = path.join(dir, 'unused')
      serializer('1.8.8', 'login', 'toServer')
    })
    assert.deepStrictEqual(fs.readdirSync(dir), files)
  })

  it('survives concurrent writers and readers', async () => {
    const script = `
      const { createSerializer } = require(${JSON.stringify(SERIALIZER)})
      setTimeout(() => {
        for (let i = 0; i < 5; i++) {
          const serializer = createSerializer({ version: '26.4', state: 'play', isServer: true, customPackets: {} })
          console.log(serializer.createPacketBuffer(JSON.parse(process.argv[1])).toString('hex'))
        }
      }, Number(process.argv[2]) - Date.now())`
    const [, , name, params] = entityVelocity
    const expected = uncached(() => serializer('26.4', 'play', 'toClient').createPacketBuffer({ name, params }).toString('hex'))
    const start = Date.now() + 2000
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      runNode(process.execPath, ['-e', script, '--', JSON.stringify({ name, params }), String(start)])))
    for (const { stdout, stderr } of results) {
      assert.deepStrictEqual(stdout.trim().split(/\r?\n/), Array(5).fill(expected))
      assert.strictEqual(stderr, '')
    }
    assert.strictEqual(fs.readdirSync(dir).length, 1)
    assertHit(() => serializer('26.4', 'play', 'toClient'))
  })

  it('makes a cold start faster', async () => {
    const script = `
      const { createSerializer, createDeserializer } = require(${JSON.stringify(SERIALIZER)})
      require('minecraft-data')('26.4').protocol
      const start = performance.now()
      createSerializer({ version: '26.4', state: 'play' })
      createDeserializer({ version: '26.4', state: 'play' })
      console.log(performance.now() - start)`
    const coldStart = async (cache) => {
      const { stdout } = await runNode(process.execPath, ['-e', script], { env: { ...process.env, NMP_PROTO_CACHE: cache }, cwd: path.join(__dirname, '..') })
      return Number(stdout)
    }
    const median = async (cache) => {
      const times = []
      for (let i = 0; i < 7; i++) times.push(await coldStart(cache))
      return times.sort((a, b) => a - b)[3]
    }
    const before = await median('0')
    const populating = await coldStart('1')
    const after = await median('1')
    console.log(`        26.4 play createSerializer + createDeserializer: ${before.toFixed(1)} ms uncached, ` +
      `${populating.toFixed(1)} ms populating, ${after.toFixed(1)} ms cached (${(before / after).toFixed(1)}x)`)
    assert.ok(after < before, `${after} ms cached, ${before} ms uncached`)
  })
})
