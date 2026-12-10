/* eslint-env mocha */
const assert = require('assert')
const crypto = require('crypto')
const { createSessionKeys, generateKeyPair, signaturesMatch } = require('../src/transforms/sessionKeys')
const { createCipher, createDecipher } = require('../src/transforms/encryption')

// Written by the vanilla 26.4 SessionKeyExchange classes
const vectors = require('./sessionKeysVectors.json')

const fromHex = hex => Buffer.from(hex, 'hex')
const PLAINTEXT = 'hello world 26.4 cfb8'

function transform (stream, data) {
  return new Promise((resolve, reject) => {
    stream.once('data', (result) => resolve(Buffer.from(result)))
    stream.once('error', reject)
    stream.write(data)
  })
}

describe('session keys 26.4v', () => {
  for (const [i, vector] of vectors.entries()) {
    for (const isServer of [true, false]) {
      it(`match vanilla vector ${i} on the ${isServer ? 'server' : 'client'}`, async () => {
        const keys = createSessionKeys({
          isServer,
          privateKey: crypto.createPrivateKey({ key: fromHex(isServer ? vector.serverPkcs8 : vector.clientPkcs8), format: 'der', type: 'pkcs8' }),
          serverPublicKey: fromHex(vector.serverSpki),
          clientPublicKey: fromHex(vector.clientSpki),
          salt: BigInt(vector.salt),
          serverId: 'server',
          username: vector.username,
          protocolVersion: 778,
          shouldAuthenticate: vector.auth
        })
        assert.strictEqual(keys.sessionServerId, vector.digest)
        assert.strictEqual(keys.signature.toString('hex'), vector.sig)
        assert.strictEqual(keys.serverToClient.key.toString('hex'), vector.aToB)
        assert.strictEqual(keys.serverToClient.iv.toString('hex'), vector.ivS2C)
        assert.strictEqual(keys.clientToServer.key.toString('hex'), vector.bToA)
        assert.strictEqual(keys.clientToServer.iv.toString('hex'), vector.ivC2S)

        for (const [{ key, iv }, encrypted] of [[keys.clientToServer, vector.encC], [keys.serverToClient, vector.encS]]) {
          assert.strictEqual((await transform(createCipher(key, iv), Buffer.from(PLAINTEXT))).toString('hex'), encrypted)
          assert.strictEqual((await transform(createDecipher(key, iv), fromHex(encrypted))).toString(), PLAINTEXT)
        }
      })
    }
  }

  it('only agree if both sides use the same parameters', () => {
    const server = generateKeyPair()
    const client = generateKeyPair()
    const params = {
      serverPublicKey: server.publicKey,
      clientPublicKey: client.publicKey,
      salt: -1n,
      serverId: 'server',
      username: 'player',
      protocolVersion: 778,
      shouldAuthenticate: true
    }
    const { signature } = createSessionKeys({ ...params, isServer: true, privateKey: server.privateKey })
    const signedBy = (changes) => createSessionKeys({ ...params, isServer: false, privateKey: client.privateKey, ...changes }).signature

    assert.ok(signaturesMatch(signature, signedBy({})))
    assert.ok(!signaturesMatch(signature, signedBy({ salt: 1n })))
    assert.ok(!signaturesMatch(signature, signedBy({ username: 'Player' })))
    assert.ok(!signaturesMatch(signature, signedBy({ shouldAuthenticate: false })))
    assert.ok(!signaturesMatch(signature, signedBy({ privateKey: generateKeyPair().privateKey })))
    assert.ok(!signaturesMatch(signature, signature.subarray(1)))
  })

  it('reject public keys that are not X25519', () => {
    const own = generateKeyPair()
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'der' })
    for (const clientPublicKey of [rsa, Buffer.alloc(0), Buffer.alloc(44)]) {
      assert.throws(() => createSessionKeys({
        isServer: true,
        privateKey: own.privateKey,
        serverPublicKey: own.publicKey,
        clientPublicKey,
        salt: 0n,
        serverId: 'server',
        username: 'player',
        protocolVersion: 778,
        shouldAuthenticate: true
      }))
    }
  })
})

describe('encryption transforms', () => {
  // The aes-js fallback, for runtimes without aes-128-cfb8 (Bun)
  const { getCiphers } = crypto
  before(() => { crypto.getCiphers = () => [] })
  after(() => { crypto.getCiphers = getCiphers })

  it('use the given IV in the fallback', async () => {
    const { bToA, ivC2S, encC } = vectors[0]
    const [key, iv] = [fromHex(bToA), fromHex(ivC2S)]
    assert.strictEqual((await transform(createCipher(key, iv), Buffer.from(PLAINTEXT))).toString('hex'), encC)
    assert.strictEqual((await transform(createDecipher(key, iv), fromHex(encC))).toString(), PLAINTEXT)
  })

  it('use the key as the IV without one in the fallback', async () => {
    const key = crypto.randomBytes(16)
    const encrypted = await transform(createCipher(key), Buffer.from(PLAINTEXT))
    assert.deepStrictEqual(encrypted, await transform(createCipher(key, key), Buffer.from(PLAINTEXT)))
    assert.strictEqual((await transform(createDecipher(key), encrypted)).toString(), PLAINTEXT)
  })
})
