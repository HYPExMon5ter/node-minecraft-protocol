'use strict'

const [readVarInt, writeVarInt, sizeOfVarInt] = require('protodef').types.varint
const Transform = require('readable-stream').Transform

module.exports.createSplitter = function () {
  return new Splitter()
}

module.exports.createFramer = function () {
  return new Framer()
}

class Framer extends Transform {
  _transform (chunk, enc, cb) {
    const varIntSize = sizeOfVarInt(chunk.length)
    const buffer = Buffer.alloc(varIntSize + chunk.length)
    writeVarInt(chunk.length, buffer, 0)
    chunk.copy(buffer, varIntSize)
    this.push(buffer)
    return cb()
  }
}

const LEGACY_PING_PACKET_ID = 0xfe

class Splitter extends Transform {
  constructor () {
    super()
    this.buffer = Buffer.alloc(0)
    this.recognizeLegacyPing = false
  }

  _transform (chunk, enc, cb) {
    this.buffer = Buffer.concat([this.buffer, chunk])

    if (this.recognizeLegacyPing && this.buffer[0] === LEGACY_PING_PACKET_ID) {
      // legacy_server_list_ping packet follows a different protocol format
      // prefix the encoded varint packet id for the deserializer
      const header = Buffer.alloc(sizeOfVarInt(LEGACY_PING_PACKET_ID))
      writeVarInt(LEGACY_PING_PACKET_ID, header, 0)
      let payload = this.buffer.slice(1) // remove 0xfe packet id
      if (payload.length === 0) payload = Buffer.from('\0') // TODO: update minecraft-data to recognize a lone 0xfe, https://github.com/PrismarineJS/minecraft-data/issues/95
      this.push(Buffer.concat([header, payload]))
      return cb()
    }

    while (this.buffer.length > 0) {
      let value, size
      try {
        ({ value, size } = readVarInt(this.buffer, 0))
      } catch (e) {
        if (e.partialReadError) break
        throw e
      }
      if (value < 0) return cb(new Error(`Invalid packet length ${value}`))
      if (this.buffer.length < size + value) break
      const packet = this.buffer.slice(size, size + value)
      // Consume the packet before pushing it: its handler runs inside push(), and may call takeUnread()
      this.buffer = this.buffer.slice(size + value)
      this.push(packet)
    }
    return cb()
  }

  /** Removes and returns the bytes received after the last packet pushed. */
  takeUnread () {
    const unread = this.buffer
    this.buffer = Buffer.alloc(0)
    return unread
  }
}
