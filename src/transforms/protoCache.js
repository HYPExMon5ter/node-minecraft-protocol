'use strict'

const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const v8 = require('v8')
const vm = require('vm')
const debug = require('debug')('minecraft-protocol')
const { Compiler: { CompiledProtodef }, utils: { PartialReadError } } = require('protodef')

// Bump when the layout of a cache entry or of the generated script changes.
const FORMAT_VERSION = 1
const DIGEST_SIZE = 32
const LENGTH_SIZE = 4
// In the order CompiledProtodef takes them.
const COMPILERS = ['sizeOfCompiler', 'writeCompiler', 'readCompiler']

const sha256 = (...chunks) => {
  const hash = crypto.createHash('sha256')
  for (const chunk of chunks) hash.update(chunk)
  return hash.digest()
}

let generatorFingerprint

// Everything that turns a protocol into code, apart from the protocol itself.
function getGeneratorFingerprint () {
  generatorFingerprint ??= JSON.stringify([
    FORMAT_VERSION,
    require('protodef/package.json').version,
    require('prismarine-nbt/package.json').version,
    ...['compiler-minecraft', 'minecraft'].map(name =>
      sha256(fs.readFileSync(require.resolve(`../datatypes/${name}`))).toString('hex')),
    // The bytecode is only usable by the same V8 version, flags and CPU features
    v8.cachedDataVersionTag()
  ])
  return generatorFingerprint
}

function prepareDirectory () {
  const customDir = process.env.NMP_PROTO_CACHE_DIR
  const dir = customDir || path.join(os.tmpdir(), 'nmp-protodef-cache')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Entries are executed, and the default location is in a directory shared by every user on
  // most POSIX systems, where somebody else could have created it first.
  if (!customDir && process.getuid) {
    const stat = fs.lstatSync(dir)
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0) {
      throw new Error(`${dir} is not exclusively writable by the current user`)
    }
  }
  return dir
}

function locateEntry (compiler, id) {
  // Scripts run in the main realm, so in another one (a vm context, Jest) they would produce
  // objects with foreign prototypes.
  if (vm.runInThisContext('Object') !== Object) throw new Error('not in the main realm')
  // The types hold the protocol (custom packets included) after every override was resolved,
  // so they are exactly what the code is generated from.
  const key = sha256(getGeneratorFingerprint(), id, JSON.stringify(compiler.readCompiler.types)).toString('hex')
  return path.join(prepareDirectory(), key)
}

function generateSource (compiler) {
  return `[${COMPILERS.map(name => `(native, PartialReadError) => (${compiler[name].generate()})()`).join(',\n')}]`
}

function instantiate (script, compiler) {
  const factories = script.runInThisContext()
  return new CompiledProtodef(...COMPILERS.map((name, i) => factories[i](compiler[name].native, PartialReadError)))
}

// An entry is sha256(rest) | uint32 source length | source | V8 bytecode of that source
function readEntry (file) {
  const entry = fs.readFileSync(file)
  const content = entry.subarray(DIGEST_SIZE)
  // V8 trusts the bytecode it is given, so damaged entries must not reach it
  if (!sha256(content).equals(entry.subarray(0, DIGEST_SIZE))) throw new Error('digest mismatch')
  const sourceEnd = LENGTH_SIZE + content.readUInt32LE(0)
  const script = new vm.Script(content.toString('utf8', LENGTH_SIZE, sourceEnd), {
    filename: file,
    cachedData: content.subarray(sourceEnd)
  })
  if (script.cachedDataRejected) throw new Error('bytecode rejected')
  return script
}

// Renaming a complete file into place means other processes never see a partial entry.
function writeEntry (file, source, script) {
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  try {
    const sourceBytes = Buffer.from(source)
    const length = Buffer.alloc(LENGTH_SIZE)
    length.writeUInt32LE(sourceBytes.length)
    const content = Buffer.concat([length, sourceBytes, script.createCachedData()])
    fs.writeFileSync(tmp, Buffer.concat([sha256(content), content]), { flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (err) {
    debug('could not write the protocol cache', err.message)
    fs.rm(tmp, { force: true }, () => {})
  }
}

/**
 * Equivalent of compiler.compileProtoDefSync() that keeps the generated code on disk.
 * Any cache failure falls back to compiling.
 * @param {ProtoDefCompiler} compiler
 * @param {string} id what is compiled (version, state, direction)
 */
function compileProtocol (compiler, id) {
  if (process.env.NMP_PROTO_CACHE === '0') return compiler.compileProtoDefSync()

  let file
  try {
    file = locateEntry(compiler, id)
  } catch (err) {
    debug('protocol cache unavailable', err.message)
    return compiler.compileProtoDefSync()
  }

  try {
    return instantiate(readEntry(file), compiler)
  } catch (err) {
    if (err.code !== 'ENOENT') debug('ignoring protocol cache entry', err.message)
  }

  const source = generateSource(compiler)
  const script = new vm.Script(source, { filename: file })
  const proto = instantiate(script, compiler)
  // Written once instantiated, so the bytecode includes the functions which that compiled
  writeEntry(file, source, script)
  return proto
}

module.exports = { compileProtocol }
