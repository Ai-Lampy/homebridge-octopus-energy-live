import console from 'node:console'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const { name, version } = JSON.parse(readFileSync('package.json', 'utf8'))
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const beta = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-beta(?:\.[0-9A-Za-z-]+)*$/
const npm = (...args) => execFileSync('npm', args, { encoding: 'utf8' })
const tags = () => JSON.parse(npm('view', name, 'dist-tags', '--json', '--prefer-online'))

function compareVersions(a, b) {
  for (let i = 1; i <= 3; i++) {
    if (a[i] !== b[i]) return BigInt(a[i]) < BigInt(b[i]) ? -1 : 1
  }
  return 0
}

function superseded(candidate, release) {
  const match = beta.exec(candidate)
  // A beta precedes the stable release with the same version.
  return match && compareVersions(match, stable.exec(release)) <= 0
}

async function waitForLatest() {
  // Only retry registry reads. Never repeat a publish or a tag removal.
  const retries = 12
  for (let attempt = 0; attempt <= retries; attempt++) {
    const current = tags()
    if (current.latest === version) return current
    const latest = stable.exec(current.latest)
    if (latest && compareVersions(latest, stable.exec(version)) > 0) {
      throw new Error('npm latest is newer than this release. No tag removed.')
    }
    if (attempt === retries) break
    console.log('Waiting for npm latest to reach ' + version + '; retry ' + (attempt + 1) + '/' + retries + ' in 30 seconds.')
    await delay(30_000)
  }
  throw new Error('npm latest did not reach ' + version + '. No tag removed. Check npm and retry cleanup only.')
}

if (stable.test(version)) {
  const current = await waitForLatest()
  if (!current.beta || !superseded(current.beta, version)) {
    console.log('No superseded beta tag to remove.')
  } else {
    const check = tags()
    if (check.latest !== version || check.beta !== current.beta) {
      throw new Error('Registry tags changed during cleanup. No tag removed.')
    }
    npm('dist-tag', 'rm', name, 'beta')
    console.log('Removed beta tag from ' + name + '@' + current.beta + '; all package versions retained.')
  }
} else {
  console.log('Prerelease: retaining the beta tag.')
}
