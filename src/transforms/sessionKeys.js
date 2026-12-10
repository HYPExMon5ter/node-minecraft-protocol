'use strict'

// 26.4+ login key exchange (net.minecraft.util.crypto.SessionKeyExchange): both sides derive a key
// and IV per direction from an X25519 shared secret, instead of encrypting one with RSA.

const crypto = require('crypto')
const { concat } = require('./binaryStream')

// The HKDF salt is the i64 salt of the server's key packet followed by this constant
const HKDF_SALT_SUFFIX = Buffer.from('2c57d311d9daf28773382f892c0a48fc5e4ac355533c9a90', 'hex')
const SEPARATOR = '+'
const BASE32_HEX = '0123456789ABCDEFGHIJKLMNOPQRSTUV'

/** Unpadded base32hex. The length must be a multiple of 5 bytes. */
function base32Hex (buffer) {
  const bits = Array.from(buffer, byte => byte.toString(2).padStart(8, '0')).join('')
  return bits.replace(/.{5}/g, group => BASE32_HEX[parseInt(group, 2)])
}

/** java.util.Arrays.hashCode(byte[]) */
function javaArrayHash (buffer) {
  let hash = 1
  for (const byte of new Int8Array(buffer)) hash = (Math.imul(31, hash) + byte) | 0
  return hash
}

/** new java.util.Random(seed).nextBytes(new byte[length]). The length must be a multiple of 4. */
function javaRandomBytes (seed, length) {
  const mask = (1n << 48n) - 1n
  let state = (BigInt(seed) ^ 0x5DEECE66Dn) & mask
  const bytes = Buffer.alloc(length)
  for (let i = 0; i < length; i += 4) {
    state = (state * 0x5DEECE66Dn + 0xBn) & mask
    bytes.writeInt32LE(Number(BigInt.asIntN(32, state >> 16n)), i)
  }
  return bytes
}

/** @returns {{ privateKey: crypto.KeyObject, publicKey: Buffer }} the public key as SPKI DER */
function generateKeyPair () {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519')
  return { privateKey, publicKey: publicKey.export({ type: 'spki', format: 'der' }) }
}

/**
 * Throws if the peer's public key is not a valid X25519 key.
 * @param {Object} params
 * @param {boolean} params.isServer
 * @param {crypto.KeyObject} params.privateKey own private key
 * @param {Buffer} params.serverPublicKey SPKI DER
 * @param {Buffer} params.clientPublicKey SPKI DER
 * @param {bigint} params.salt signed i64 from the server's key packet
 * @param {string} params.serverId
 * @param {string} params.username exactly as sent in the login start packet
 * @param {number} params.protocolVersion
 * @param {boolean} params.shouldAuthenticate
 */
function createSessionKeys ({ isServer, privateKey, serverPublicKey, clientPublicKey, salt, serverId, username, protocolVersion, shouldAuthenticate }) {
  const peerPublicKey = isServer ? clientPublicKey : serverPublicKey
  const sharedSecret = crypto.diffieHellman({
    privateKey,
    publicKey: crypto.createPublicKey({ key: peerPublicKey, format: 'der', type: 'spki' })
  })
  const hkdfSalt = concat('i64', salt, 'buffer', HKDF_SALT_SUFFIX)
  const hkdf = (info, length) => Buffer.from(crypto.hkdfSync('sha256', sharedSecret, hkdfSalt, info, length))
  const hmac = (key, parts) => {
    const hash = crypto.createHmac('sha256', key)
    parts.forEach((part, i) => {
      if (i > 0) hash.update(SEPARATOR)
      hash.update(part)
    })
    return hash.digest()
  }

  const authParams = `a=${serverId};b=${username}`
  const connectionParams = `${authParams};protocol=${protocolVersion}`

  // Proves to the server that the client derived the same secret from the same parameters
  const signature = hmac(hkdf(`verify;${authParams}`, 32), [
    concat('i32', protocolVersion),
    concat('i64', salt),
    Buffer.from([shouldAuthenticate ? 1 : 2]),
    serverId,
    serverPublicKey,
    username,
    clientPublicKey
  ])
  // The `serverId` of the session server's join and hasJoined requests
  const sessionServerId = base32Hex(hmac(hkdf(`authenticate;${authParams}`, 32), [serverPublicKey, clientPublicKey]).subarray(0, 25))

  const ivs = javaRandomBytes(javaArrayHash(signature), 32)
  return {
    signature,
    sessionServerId,
    serverToClient: { key: hkdf(`a_to_b;${connectionParams}`, 16), iv: ivs.subarray(0, 16) },
    clientToServer: { key: hkdf(`b_to_a;${connectionParams}`, 16), iv: ivs.subarray(16, 32) }
  }
}

function signaturesMatch (a, b) {
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

module.exports = { generateKeyPair, createSessionKeys, signaturesMatch }
