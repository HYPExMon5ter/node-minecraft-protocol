/* eslint-env mocha */
// The 26.4 login: X25519 session keys, and encryption and compression turned on by option flags.
const assert = require('assert')
const crypto = require('crypto')
const http = require('http')
const { Duplex } = require('stream')
const { once } = require('events')
const mc = require('../')
const { createSessionKeys, generateKeyPair } = require('../src/transforms/sessionKeys')

const VERSION = '26.4'
const PROTOCOL_VERSION = 778
const PROFILE = { id: '069a79f444e94726a5befca90e38aaf5', name: 'Verified', properties: [] }

// Two connected sockets. What is written while one is corked arrives at the other in a single
// chunk, or in chunks of `chunkSize` bytes.
function createSocketPair (chunkSize = Infinity) {
  const sockets = [0, 1].map(i => new Duplex({
    allowHalfOpen: false,
    read () {},
    writev (chunks, cb) {
      const data = Buffer.concat(chunks.map(({ chunk }) => chunk))
      const peer = sockets[1 - i]
      // Never within the write, as from a real socket
      setImmediate(() => {
        for (let at = 0; at < data.length; at += chunkSize) peer.push(data.subarray(at, at + chunkSize))
      })
      cb()
    },
    final (cb) {
      setImmediate(() => sockets[1 - i].push(null))
      cb()
    }
  }))
  return sockets
}

function createRawClient (isServer, socket) {
  const client = new mc.Client(isServer, VERSION)
  client.setSocket(socket)
  return client
}

// A client with none of createClient's plugins, up to the login start packet
function startLogin (socket, username = 'player') {
  const client = createRawClient(false, socket)
  client.write('set_protocol', { protocolVersion: PROTOCOL_VERSION, serverHost: 'localhost', serverPort: 25565, nextState: 2 })
  client.state = mc.states.LOGIN
  client.write('login_start', { username, playerUUID: crypto.randomUUID() })
  return client
}

describe(`session login ${VERSION}v`, function () {
  this.timeout(10000)

  const clients = []
  const servers = []
  let sessionServer, joins

  // Session server that only knows the players who joined
  before((done) => {
    sessionServer = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost')
      if (req.method === 'POST' && url.pathname === '/session/minecraft/join') {
        joins.push(JSON.parse(Buffer.concat(await req.toArray())))
        res.writeHead(204).end()
      } else if (url.pathname === '/session/minecraft/hasJoined' && joins.some(join => join.serverId === url.searchParams.get('serverId'))) {
        res.end(JSON.stringify(PROFILE))
      } else {
        res.writeHead(204).end()
      }
    })
    sessionServer.listen(0, '127.0.0.1', done)
  })
  after(() => sessionServer.close())

  beforeEach(() => { joins = [] })
  afterEach(() => {
    for (const client of clients.splice(0)) client.end()
    for (const server of servers.splice(0)) server.close()
  })

  const sessionServerUrl = () => `http://127.0.0.1:${sessionServer.address().port}`

  function track (client) {
    clients.push(client)
    return client
  }

  function createServer (options) {
    const server = mc.createServer({ version: VERSION, port: 0, hideErrors: true, sessionServer: sessionServerUrl(), ...options })
    servers.push(server)
    return server
  }

  function accept (server, socket) {
    const client = track(createRawClient(true, socket))
    server.emit('connection', client)
    return client
  }

  function createClient (socket, options) {
    return track(mc.createClient({ version: VERSION, username: 'player', stream: socket, sessionServer: sessionServerUrl(), ...options }))
  }

  const withCredentials = {
    auth (client, options) {
      client.username = options.username
      client.session = { accessToken: 'token', selectedProfile: { id: PROFILE.id, name: PROFILE.name } }
      options.haveCredentials = true
      options.accessToken = 'token'
      options.connect(client)
    }
  }

  describe('createServer and createClient', () => {
    async function play (serverOptions, clientOptions) {
      const [clientSocket, serverSocket] = createSocketPair()
      const server = createServer(serverOptions)
      const serverClient = accept(server, serverSocket)
      const client = createClient(clientSocket, clientOptions)
      await Promise.all([once(server, 'playerJoin'), once(client, 'playerJoin')])

      assert.strictEqual(client.compressionThreshold, 256)
      assert.strictEqual(serverClient.compressionThreshold, 256)

      const [received] = await Promise.all([
        once(serverClient, 'custom_payload'),
        client.write('custom_payload', { channel: 'test:large', data: Buffer.alloc(10000, 1) })
      ])
      assert.deepStrictEqual(received[0].data, Buffer.alloc(10000, 1))
      return { client, serverClient }
    }

    it('log in offline without encryption', async () => {
      const { client, serverClient } = await play({ 'online-mode': false })
      assert.strictEqual(client.cipher, null)
      assert.strictEqual(serverClient.cipher, null)
    })

    it('log in online with encryption', async () => {
      const { client, serverClient } = await play({ 'online-mode': true }, withCredentials)
      for (const side of [client, serverClient]) {
        assert.ok(side.cipher)
        assert.ok(side.decipher)
        assert.strictEqual(side.username, PROFILE.name)
        assert.strictEqual(side.uuid, '069a79f4-44e9-4726-a5be-fca90e38aaf5')
      }
      assert.strictEqual(joins.length, 1)
      assert.strictEqual(joins[0].accessToken, 'token')
      assert.strictEqual(joins[0].selectedProfile, PROFILE.id)
      assert.match(joins[0].serverId, /^[0-9A-V]{40}$/)
    })
  })

  describe('createServer', () => {
    it('rejects players the session server does not know', async () => {
      const [clientSocket, serverSocket] = createSocketPair()
      const serverClient = accept(createServer(), serverSocket)
      createClient(clientSocket, { auth: 'offline' })
      const [reason] = await once(serverClient, 'end')
      assert.strictEqual(reason, 'Failed to verify username!')
      assert.deepStrictEqual(joins, [])
    })

    for (const [name, publicKey] of [['a wrong signature', generateKeyPair().publicKey], ['an invalid public key', Buffer.alloc(44)]]) {
      it(`rejects ${name}`, async () => {
        const [clientSocket, serverSocket] = createSocketPair()
        const serverClient = accept(createServer(), serverSocket)
        const client = track(startLogin(clientSocket))
        await once(client, 'encryption_begin')
        client.write('encryption_begin', { publicKey, signature: Buffer.alloc(32) })
        const [reason] = await once(serverClient, 'end')
        assert.strictEqual(reason, 'InvalidSessionKey')
      })
    }

    // The acknowledgement and what follows it, which is compressed or encrypted unlike it
    for (const chunkSize of [1, 5, Infinity]) {
      it(`reads login_acknowledged and compressed packets in chunks of ${chunkSize} bytes`, async () => {
        const [clientSocket, serverSocket] = createSocketPair(chunkSize)
        const serverClient = accept(createServer({ 'online-mode': false }), serverSocket)
        serverClient.on('error', assert.ifError)
        const client = track(startLogin(clientSocket))
        const [{ options }] = await once(client, 'success')
        assert.deepStrictEqual([options.encryption, options.compression], [false, true])

        clientSocket.cork()
        client.setInboundCompression(256)
        client.write('login_acknowledged', {})
        client.setOutboundCompression(256)
        client.state = mc.states.CONFIGURATION
        client.write('custom_payload', { channel: 'test:small', data: Buffer.from('small') })
        client.write('custom_payload', { channel: 'test:large', data: Buffer.alloc(10000, 1) })
        const received = []
        serverClient.on('custom_payload', ({ channel, data }) => received.push([channel, data.length]))
        clientSocket.uncork()

        await once(client, 'finish_configuration')
        while (received.length < 2) await once(serverClient, 'custom_payload')
        assert.deepStrictEqual(received, [['test:small', 5], ['test:large', 10000]])
      })

      it(`reads options_applied and encrypted packets in chunks of ${chunkSize} bytes`, async () => {
        const [clientSocket, serverSocket] = createSocketPair(chunkSize)
        const serverClient = accept(createServer(), serverSocket)
        serverClient.on('error', assert.ifError)
        const client = track(startLogin(clientSocket))
        const [request] = await once(client, 'encryption_begin')
        const { privateKey, publicKey } = generateKeyPair()
        const keys = createSessionKeys({
          isServer: false,
          privateKey,
          serverPublicKey: request.publicKey,
          clientPublicKey: publicKey,
          salt: request.salt.valueOf(),
          serverId: request.serverId,
          username: 'player',
          protocolVersion: PROTOCOL_VERSION,
          shouldAuthenticate: request.shouldAuthenticate
        })
        joins.push({ serverId: keys.sessionServerId })
        client.write('encryption_begin', { publicKey, signature: keys.signature })
        const [{ options }] = await once(client, 'apply_options')
        assert.deepStrictEqual([options.encryption, options.compression], [true, false])

        clientSocket.cork()
        client.setInboundEncryption(keys.serverToClient.key, keys.serverToClient.iv)
        client.write('options_applied', {})
        client.setOutboundEncryption(keys.clientToServer.key, keys.clientToServer.iv)
        client.write('cookie_response', { key: 'test:first', value: Buffer.alloc(1000, 1) })
        client.write('cookie_response', { key: 'test:second' })
        const received = []
        serverClient.on('cookie_response', ({ key }) => received.push(key))
        const success = once(client, 'success')
        clientSocket.uncork()

        const [{ username }] = await success
        assert.strictEqual(username, PROFILE.name)
        while (received.length < 2) await once(serverClient, 'cookie_response')
        assert.deepStrictEqual(received, ['test:first', 'test:second'])
      })
    }

    it('cuts the connection properties off the host', async () => {
      const [clientSocket, serverSocket] = createSocketPair()
      const serverClient = accept(createServer({ 'online-mode': false }), serverSocket)
      const client = track(createRawClient(false, clientSocket))
      const handshake = once(serverClient, 'set_protocol')
      client.write('set_protocol', { protocolVersion: PROTOCOL_VERSION, serverHost: 'example.com?_o=play.example.com%3A25565', serverPort: 25565, nextState: 2 })
      await handshake
      assert.strictEqual(serverClient.serverHost, 'example.com')
    })

    it('reports its contact', async () => {
      const [clientSocket, serverSocket] = createSocketPair()
      accept(createServer({ contact: 'admin@example.com' }), serverSocket)
      const client = track(createRawClient(false, clientSocket))
      client.write('set_protocol', { protocolVersion: PROTOCOL_VERSION, serverHost: 'localhost', serverPort: 25565, nextState: 1 })
      client.state = mc.states.STATUS
      client.write('ping_start', {})
      const [{ response }] = await once(client, 'server_info')
      assert.strictEqual(JSON.parse(response).contact, 'admin@example.com')
    })
  })

  // Every way a server may turn on encryption and compression. Vanilla uses the first five.
  describe('createClient', () => {
    const none = { encryption: false, compression: false }
    const encryption = { encryption: true, compression: false }
    const compression = { encryption: false, compression: true }
    const both = { encryption: true, compression: true }
    const scenarios = [
      { name: 'neither encryption nor compression', success: none },
      { name: 'compression', threshold: 256, success: compression },
      { name: 'encryption', applyOptions: encryption, success: none },
      { name: 'encryption, then compression', threshold: 256, applyOptions: encryption, success: compression },
      { name: 'compression of every packet', threshold: 0, success: compression },
      { name: 'compression without a threshold', success: compression },
      { name: 'both before login success', threshold: 256, applyOptions: both, success: none },
      { name: 'both on login success', threshold: 256, success: both },
      { name: 'compression, then encryption', threshold: 256, applyOptions: compression, success: encryption }
    ]

    // Sends as much as possible at once, without waiting for the client's acknowledgements
    function startServer (socket, { threshold, applyOptions, success }) {
      const server = track(createRawClient(true, socket))
      const salt = crypto.randomBytes(8).readBigInt64BE()
      const keyPair = generateKeyPair()
      let keys

      function writeFlags (name, params, flags) {
        server.write(name, { ...params, options: flags })
        if (flags.encryption) server.setOutboundEncryption(keys.serverToClient.key, keys.serverToClient.iv)
        if (flags.compression) server.setOutboundCompression(threshold ?? 0)
      }
      function onAcknowledged (flags) {
        if (flags.encryption) server.setInboundEncryption(keys.clientToServer.key, keys.clientToServer.iv)
        if (flags.compression) server.setInboundCompression(threshold ?? 0)
      }

      server.once('set_protocol', () => { server.state = mc.states.LOGIN })
      server.once('login_start', () => {
        if (!success.encryption && !applyOptions?.encryption) return finishLogin()
        server.write('encryption_begin', { salt, serverId: 'server', publicKey: keyPair.publicKey, shouldAuthenticate: true })
      })
      server.once('encryption_begin', ({ publicKey, signature }) => {
        keys = createSessionKeys({
          isServer: true,
          privateKey: keyPair.privateKey,
          serverPublicKey: keyPair.publicKey,
          clientPublicKey: publicKey,
          salt,
          serverId: 'server',
          username: 'player',
          protocolVersion: PROTOCOL_VERSION,
          shouldAuthenticate: true
        })
        assert.deepStrictEqual(signature, keys.signature)
        finishLogin()
      })
      server.once('options_applied', () => onAcknowledged(applyOptions))
      server.once('login_acknowledged', () => {
        onAcknowledged(success)
        server.state = mc.states.CONFIGURATION
      })

      function finishLogin () {
        const configurationSerializer = mc.createSerializer({ state: mc.states.CONFIGURATION, isServer: true, version: VERSION })
        socket.cork()
        if (threshold !== undefined) server.write('compress', { threshold })
        if (applyOptions) writeFlags('apply_options', {}, applyOptions)
        writeFlags('success', { uuid: crypto.randomUUID(), username: 'player', properties: [], sessionId: crypto.randomUUID() }, success)
        for (const length of [10, 10000]) {
          server.writeRaw(configurationSerializer.createPacketBuffer({ name: 'custom_payload', params: { channel: 'test:payload', data: Buffer.alloc(length, 1) } }))
        }
        socket.uncork()
      }
      return server
    }

    for (const scenario of scenarios) {
      for (const chunkSize of [1, 5, Infinity]) {
        it(`logs in with ${scenario.name}, in chunks of ${chunkSize} bytes`, async () => {
          const [clientSocket, serverSocket] = createSocketPair(chunkSize)
          const server = startServer(serverSocket, scenario)
          const client = createClient(clientSocket)
          const errors = []
          client.on('error', err => errors.push(err))
          server.on('error', err => errors.push(err))

          // The client's acknowledgements and first configuration packet in one go
          clientSocket.cork()
          const settings = once(server, 'settings')
          const received = []
          const payloads = new Promise(resolve => client.on('custom_payload', ({ data }) => {
            received.push(data.length)
            if (received.length === 2) resolve()
          }))
          const flush = () => {
            clientSocket.uncork()
            clientSocket.cork()
          }
          const flusher = setInterval(flush, 5)
          try {
            await Promise.all([settings, payloads])
          } finally {
            clearInterval(flusher)
            clientSocket.uncork()
          }

          const flags = [scenario.applyOptions, scenario.success]
          assert.deepStrictEqual(errors, [])
          assert.deepStrictEqual(received, [10, 10000])
          assert.strictEqual(client.cipher !== null, flags.some(flag => flag?.encryption))
          assert.strictEqual(client.compressionThreshold, flags.some(flag => flag?.compression) ? scenario.threshold ?? 0 : -2)
        })
      }
    }

    it('fails if encryption is turned on without keys', async () => {
      const [clientSocket, serverSocket] = createSocketPair()
      const server = track(createRawClient(true, serverSocket))
      server.once('set_protocol', () => { server.state = mc.states.LOGIN })
      server.once('login_start', () => server.write('apply_options', { options: encryption }))
      const client = createClient(clientSocket)
      const [error] = await once(client, 'error')
      assert.match(error.message, /without exchanging keys/)
    })
  })
})
