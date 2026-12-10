module.exports = function (client, options) {
  client.once('compress', onLoginCompression)
  client.on('set_compression', onCompressionRequest)

  function onLoginCompression (packet) {
    const mcData = require('minecraft-data')(client.version)
    if (mcData.supportFeature('loginUsesX25519')) {
      // Compression starts later, see connectionOptions.js
      client._pendingCompressionThreshold = packet.threshold
    } else {
      onCompressionRequest(packet)
    }
  }

  function onCompressionRequest (packet) {
    client.compressionThreshold = packet.threshold
  }
  // TODO: refactor with transforms/compression.js -- enable it here
}
