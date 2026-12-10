/* eslint-env mocha */
const assert = require('assert')
const minecraft = require('../src/datatypes/minecraft')
const compiled = require('../src/datatypes/compiler-minecraft')

const linear = [{ dX: 4096, dY: -4096, dZ: 0, ticks: 0 }]
const stepped = [{ dX: 1, dY: -2, dZ: 3, ticks: 2 }, { dX: -32768, dY: 32767, dZ: 0, ticks: 300 }]

const types = {
  entityDelta: [
    { onGround: false, steps: linear },
    { onGround: true, steps: linear },
    { onGround: false, steps: stepped },
    { onGround: true, steps: stepped }
  ],
  entityDeltaV2: [
    { onGround: false, startImmediately: false, steps: linear },
    { onGround: true, startImmediately: false, steps: linear },
    { onGround: false, startImmediately: false, steps: stepped },
    { onGround: true, startImmediately: false, steps: stepped },
    { onGround: false, startImmediately: true, steps: stepped },
    { onGround: true, startImmediately: true, steps: stepped },
    { onGround: true, startImmediately: true, steps: [stepped[0]] }
  ]
}

for (const [name, values] of Object.entries(types)) {
  const [read, write, sizeOf] = minecraft[name]

  describe(name === 'entityDelta' ? '26.3 entity deltas' : '26.4 entity deltas', () => {
    for (const value of values) {
      it(`round trips ${JSON.stringify(value)}`, () => {
        const buffer = Buffer.alloc(sizeOf(value))
        assert.strictEqual(write(value, buffer, 0), buffer.length)
        assert.deepStrictEqual(read(buffer, 0), { value, size: buffer.length })
        for (let end = 0; end < buffer.length; end++) {
          assert.throws(() => read(buffer.subarray(0, end), 0), { partialReadError: true })
        }
      })
    }
    it('rejects an empty path instead of emitting a truncated linear packet', () => {
      const value = { onGround: false, steps: [] }
      assert.throws(() => sizeOf(value), /at least one/)
      assert.throws(() => write(value, Buffer.alloc(16), 0), /at least one/)
    })
    it('is available to compiled protocols', () => {
      assert.deepStrictEqual(compiled.Read[name], ['native', read])
      assert.deepStrictEqual(compiled.Write[name], ['native', write])
      assert.deepStrictEqual(compiled.SizeOf[name], ['native', sizeOf])
    })
  })
}

describe('26.4 entity deltas from vanilla', () => {
  const [read, write] = minecraft.entityDeltaV2
  // rel_entity_move bodies written by the vanilla codec, for entity 7
  const bodies = {
    '070500020001fffe0003ac0280007fff0000': { onGround: true, startImmediately: false, steps: stepped },
    '070501020001fffe0003ac0280007fff0000': { onGround: true, startImmediately: true, steps: stepped }
  }
  for (const [hex, value] of Object.entries(bodies)) {
    it(`reads and writes ${hex}`, () => {
      const body = Buffer.from(hex, 'hex')
      assert.deepStrictEqual(read(body, 1), { value, size: body.length - 1 })
      const written = Buffer.from([7, ...Buffer.alloc(body.length - 1)])
      assert.strictEqual(write(value, written, 1), body.length)
      assert.strictEqual(written.toString('hex'), hex)
    })
  }
})
