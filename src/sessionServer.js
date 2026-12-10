'use strict'

// Session server requests for 26.4+, whose `serverId` is ready-made. yggdrasil, used for older
// versions, always sends the SHA-1 digest of what it is given instead.

const fetch = require('node-fetch')

const DEFAULT_HOST = 'https://sessionserver.mojang.com'

async function join ({ host, agent, accessToken, selectedProfile, serverId }) {
  const response = await fetch(`${host || DEFAULT_HOST}/session/minecraft/join`, {
    agent,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken, selectedProfile, serverId })
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    throw new Error(body.errorMessage ?? body.error ?? `Session server responded with status ${response.status}`)
  }
}

async function hasJoined ({ host, agent, username, serverId }) {
  const query = new URLSearchParams({ username, serverId })
  const response = await fetch(`${host || DEFAULT_HOST}/session/minecraft/hasJoined?${query}`, { agent })
  // 204 without a body if the player has not joined
  if (response.status !== 200) throw new Error('Failed to verify username!')
  return response.json()
}

module.exports = { join, hasJoined }
