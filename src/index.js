'use strict'

const states = require('./states')
const version = require('./version')

let serializer
function getSerializer () {
  return (serializer ??= require('./transforms/serializer'))
}

const lazy = (getter) => {
  let value
  return {
    enumerable: true,
    configurable: true,
    get () {
      if (value === undefined) value = getter()
      return value
    }
  }
}

module.exports = {
  states,
  supportedVersions: version.supportedVersions,
  defaultVersion: version.defaultVersion
}

Object.defineProperties(module.exports, {
  createClient: lazy(() => require('./createClient')),
  createServer: lazy(() => require('./createServer')),
  Client: lazy(() => require('./client')),
  Server: lazy(() => require('./server')),
  createSerializer: lazy(() => getSerializer().createSerializer),
  createDeserializer: lazy(() => getSerializer().createDeserializer),
  ping: lazy(() => require('./ping'))
})
