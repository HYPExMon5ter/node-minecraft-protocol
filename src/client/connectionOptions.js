'use strict'

/**
 * Acknowledges a packet that can turn on encryption and compression (26.4+). Everything received
 * after that packet uses them, and everything sent after the acknowledgement does. This must run
 * synchronously in the packet's handler.
 *
 * @param {import('../index').Client} client
 * @param {{ encryption: boolean, compression: boolean } | undefined} flags undefined before 26.4
 * @param {string} acknowledgement name of the packet to answer with
 */
module.exports = function applyConnectionOptions (client, flags, acknowledgement) {
  const keys = client._sessionKeys
  const threshold = client._pendingCompressionThreshold ?? 0

  if (flags?.encryption && !keys) {
    client.emit('error', new Error('Server enabled encryption without exchanging keys'))
    client.end('encryptionSecretError')
    return
  }

  if (flags?.encryption) client.setInboundEncryption(keys.serverToClient.key, keys.serverToClient.iv)
  if (flags?.compression) client.setInboundCompression(threshold)
  client.write(acknowledgement, {})
  if (flags?.encryption) client.setOutboundEncryption(keys.clientToServer.key, keys.clientToServer.iv)
  if (flags?.compression) client.setOutboundCompression(threshold)
}
