import console from 'node:console'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const { name, version } = JSON.parse(readFileSync('package.json', 'utf8'))
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const beta = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-beta(?:\.[0-9A-Za-z-]+)*$/
const npm = (...args) => execFileSync('npm', args, { encoding: 'utf8' })
const tags = () => JSON.parse(npm('view', name, 'dist-tags', '--json', '--prefer-online'))

function superseded(candidate, release) {
  const a = beta.exec(candidate)
  const b = stable.exec(release)
  if (!a || !b) return false
  for (let i = 1; i <= 3; i++) {
    if (a[i] !== b[i]) return BigInt(a[i]) < BigInt(b[i])
  }
  return true // A beta precedes the stable release with the same version.
}

if (stable.test(version)) {
  const current = tags()
  if (current.latest !== version) {
    throw new Error('Registry latest differs from this release. Check npm and retry cleanup only.')
  }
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
