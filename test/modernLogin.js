/* eslint-env mocha */
const assert = require('assert')
const { once } = require('events')
const mc = require('../')
const { watchPacketErrors } = require('./common/packetErrors')

describe('login compatibility', function () {
  this.timeout(10000)

  let packetErrors
  before(() => { packetErrors = watchPacketErrors() })
  after(() => packetErrors.restore())

  for (const version of ['1.8.8', '26.1', '26.2', '26.3', '26.4']) {
    it(`completes offline login on ${version}`, async () => {
      const server = mc.createServer({ version, 'online-mode': false, port: 0 })
      const configurationPackets = []
      let client
      try {
        await once(server, 'listening')
        client = mc.createClient({ version, username: 'audit', host: '127.0.0.1', port: server.socketServer.address().port, auth: 'offline' })
        client.on('packet', (data, { name, state }) => {
          if (state === mc.states.CONFIGURATION) configurationPackets.push(name)
        })
        const [packet] = await once(client, 'success')
        assert.strictEqual(packet.username, 'audit')
        assert.match(packet.uuid, /^[0-9a-f-]{36}$/i)
        if (require('minecraft-data')(version).version['>=']('26.2')) {
          assert.match(packet.sessionId, /^[0-9a-f-]{36}$/i)
        }
      } finally {
        // The server closes before it has read login_acknowledged. Wait for both ends, to check
        // everything that was still in flight.
        const ended = Promise.all([client && once(client, 'end'), once(server, 'close')])
        client?.end()
        server.close()
        await ended
      }
      assert.deepStrictEqual(packetErrors.take(), [], 'packets could not be decoded')
      // Until login_acknowledged the server has nothing to say that the client would understand
      assert.deepStrictEqual(configurationPackets, [])
    })
  }
})
