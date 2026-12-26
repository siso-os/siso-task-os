import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { build, verifyBundle } from '../scripts/build-client-bundle.mjs'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-release-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

for (const arch of ['darwin-arm64', 'darwin-x64', 'linux-amd64']) {
  test('reproducible, signed client archive for ' + arch, (t) => {
    const a = folder(t), b = folder(t)
    build(arch, a, privateKey)
    build(arch, b, privateKey)
    const info = verifyBundle(arch, a, publicKey)
    assert.equal(info.arch, arch)
    assert.equal(info.version, JSON.parse(fs.readFileSync('package.json')).version)
    assert.equal(info.sha256, createHash('sha256').update(fs.readFileSync(path.join(a, info.archive))).digest('hex'))
    for (const name of [info.archive, 'SHA256SUMS', 'SHA256SUMS.sig', 'release-manifest.json']) {
      assert.deepEqual(fs.readFileSync(path.join(a, name)), fs.readFileSync(path.join(b, name)))
    }
    const files = execFileSync('tar', ['-tf', path.join(a, info.archive)], { encoding: 'utf8' }).trim().split('\n')
    assert.deepEqual(files.filter((file) => !file.endsWith('/')).sort(), info.files.toSorted())
    assert.ok(files.includes('bin/task-os.mjs') && files.includes('src/house-api.mjs'))
    assert.ok(files.every((file) => /^(bin\/|src\/|web\/|docs\/|examples\/|package.json$|README.md$|LICENSE$)/.test(file)))
  })
}

test('verification rejects substituted keys and modified archives, metadata or checksums', (t) => {
  const dir = folder(t), arch = 'linux-amd64'
  assert.throws(() => build('unknown', dir, privateKey), /architecture/)
  build(arch, dir, privateKey)
  assert.throws(() => verifyBundle(arch, dir, generateKeyPairSync('ed25519').publicKey), /signature/)
  for (const file of ['task-os-linux-amd64.tar', 'release-manifest.json', 'SHA256SUMS', 'SHA256SUMS.sig']) {
    const dest = path.join(dir, file), original = fs.readFileSync(dest)
    fs.appendFileSync(dest, 'x')
    assert.throws(() => verifyBundle(arch, dir, publicKey), /signature|Checksum/)
    fs.writeFileSync(dest, original)
  }
})

test('a linked CLI builds and verifies an installable package outside the checkout', (t) => {
  const dir = folder(t), cli = path.join(dir, 'release.mjs')
  fs.symlinkSync(path.resolve('scripts/build-client-bundle.mjs'), cli)
  fs.writeFileSync(path.join(dir, 'sign.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  fs.writeFileSync(path.join(dir, 'verify.pem'), publicKey.export({ format: 'pem', type: 'spki' }))
  const run = (...args) => execFileSync(process.execPath, args, { cwd: dir, encoding: 'utf8' })
  run(cli, 'build', 'darwin-x64', 'out', 'sign.pem')
  run(cli, 'verify', 'darwin-x64', 'out', 'verify.pem')
  execFileSync('tar', ['-xf', 'out/task-os-darwin-x64.tar'], { cwd: dir })
  assert.match(run('bin/task-os.mjs', 'help'), /task-os api/)
})
