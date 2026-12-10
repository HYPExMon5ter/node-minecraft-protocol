'use strict'

const crypto = require('crypto')
const debug = require('debug')('minecraft-protocol')
const { concat } = require('../transforms/binaryStream')
const applyConnectionOptions = require('./connectionOptions')

module.exports = function (client, options) {
  let yggdrasilServer
  client.once('encryption_begin', (packet) => {
    const mcData = require('minecraft-data')(client.version)
    if (mcData.supportFeature('loginUsesX25519')) {
      onSessionKeyRequest(packet)
    } else {
      onEncryptionKeyRequest(packet)
    }
  })
  client.on('apply_options', (packet) => applyConnectionOptions(client, packet.options, 'options_applied'))

  // 26.4+. Encryption does not start here, but when the server asks for it: see connectionOptions.js
  async function onSessionKeyRequest (packet) {
    const { createSessionKeys, generateKeyPair } = require('../transforms/sessionKeys')
    const keyPair = generateKeyPair()
    try {
      client._sessionKeys = createSessionKeys({
        isServer: false,
        privateKey: keyPair.privateKey,
        serverPublicKey: packet.publicKey,
        clientPublicKey: keyPair.publicKey,
        salt: packet.salt.valueOf(),
        serverId: packet.serverId,
        username: client.username,
        protocolVersion: options.protocolVersion,
        shouldAuthenticate: packet.shouldAuthenticate
      })
    } catch (err) {
      client.emit('error', err)
      client.end('encryptionSecretError')
      return
    }

    if (packet.shouldAuthenticate && options.haveCredentials) {
      try {
        await require('../sessionServer').join({
          host: options.sessionServer,
          agent: options.agent,
          accessToken: options.accessToken,
          selectedProfile: client.session.selectedProfile.id,
          serverId: client._sessionKeys.sessionServerId
        })
      } catch (err) {
        client.emit('error', err)
        client.end('encryptionLoginError')
        return
      }
    } else if (packet.shouldAuthenticate) {
      debug('This server appears to be an online server and you are providing no password, the authentication will probably fail')
    }

    client.write('encryption_begin', {
      publicKey: keyPair.publicKey,
      signature: client._sessionKeys.signature
    })
  }

  function onEncryptionKeyRequest (packet) {
    crypto.randomBytes(16, gotSharedSecret)

    function gotSharedSecret (err, sharedSecret) {
      if (err) {
        debug(err)
        client.emit('error', err)
        client.end('encryptionSecretError')
        return
      }
      if (options.haveCredentials) {
        joinServerRequest(onJoinServerResponse)
      } else {
        if (packet.serverId !== '-') {
          debug('This server appears to be an online server and you are providing no password, the authentication will probably fail')
        }
        sendEncryptionKeyResponse()
      }

      function onJoinServerResponse (err) {
        if (err) {
          client.emit('error', err)
          client.end('encryptionLoginError')
        } else {
          sendEncryptionKeyResponse()
        }
      }

      function joinServerRequest (cb) {
        yggdrasilServer ??= require('yggdrasil').server({ agent: options.agent, host: options.sessionServer || 'https://sessionserver.mojang.com' })
        yggdrasilServer.join(options.accessToken, client.session.selectedProfile.id,
          packet.serverId, sharedSecret, packet.publicKey, cb)
      }

      function sendEncryptionKeyResponse () {
        const mcData = require('minecraft-data')(client.version)

        const pubKey = mcPubKeyToPem(packet.publicKey)
        const encryptedSharedSecretBuffer = crypto.publicEncrypt({ key: pubKey, padding: crypto.constants.RSA_PKCS1_PADDING }, sharedSecret)
        const encryptedVerifyTokenBuffer = crypto.publicEncrypt({ key: pubKey, padding: crypto.constants.RSA_PKCS1_PADDING }, packet.verifyToken)

        if (mcData.supportFeature('signatureEncryption')) {
          const salt = BigInt(Date.now())
          client.write('encryption_begin', {
            sharedSecret: encryptedSharedSecretBuffer,
            hasVerifyToken: client.profileKeys == null,
            crypto: client.profileKeys
              ? {
                  salt,
                  messageSignature: crypto.sign('sha256WithRSAEncryption',
                    concat('buffer', packet.verifyToken, 'i64', salt), client.profileKeys.private)
                }
              : {
                  verifyToken: encryptedVerifyTokenBuffer
                }
          })
        } else {
          client.write('encryption_begin', {
            sharedSecret: encryptedSharedSecretBuffer,
            verifyToken: encryptedVerifyTokenBuffer
          })
        }
        client.setEncryption(sharedSecret)
      }
    }
  }
}

function mcPubKeyToPem (mcPubKeyBuffer) {
  let pem = '-----BEGIN PUBLIC KEY-----\n'
  let base64PubKey = mcPubKeyBuffer.toString('base64')
  const maxLineLength = 64
  while (base64PubKey.length > 0) {
    pem += base64PubKey.substring(0, maxLineLength) + '\n'
    base64PubKey = base64PubKey.substring(maxLineLength)
  }
  pem += '-----END PUBLIC KEY-----\n'
  return pem
}
