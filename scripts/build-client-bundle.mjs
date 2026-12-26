// The payload is portable JavaScript. Pin all inputs to one Git commit so local
// databases, credentials, output files and unstaged edits cannot enter a release.
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.join(import.meta.dirname, '..')
const targets = ['darwin-arm64', 'darwin-x64', 'linux-amd64']
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 })
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const manifestFile = 'release-manifest.json'

function archiveName(arch) {
  if (!targets.includes(arch)) throw new Error('Unsupported architecture')
  return 'task-os-' + arch + '.tar'
}

function checksums(name, archive, manifest) {
  return Buffer.from(hash(archive) + '  ' + name + '\n' + hash(manifest) + '  ' + manifestFile + '\n')
}

export function build(arch, dir, privateKey) {
  const name = archiveName(arch)
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 signing key')
  const commit = git('rev-parse', '--verify', 'HEAD').toString().trim()
  const pkg = JSON.parse(git('show', commit + ':package.json'))
  const paths = ['package.json', ...pkg.files]
  const files = git('ls-tree', '-r', '--name-only', commit, '--', ...paths).toString().trimEnd().split('\n')
  // A commit (unlike a tree) fixes tar timestamps. Normalize permissions and line endings.
  const archive = git('-c', 'tar.umask=0022', '-c', 'core.autocrlf=false', '-c', 'core.attributesFile=/dev/null',
    'archive', '--format=tar', commit, '--', ...paths)
  const manifest = Buffer.from(JSON.stringify({
    version: pkg.version, arch, commit, node: pkg.engines.node, files, archive: name, sha256: hash(archive),
  }, null, 2) + '\n')
  const sums = checksums(name, archive, manifest)
  const signature = sign(null, sums, privateKey)
  fs.mkdirSync(dir, { recursive: true })
  for (const [file, bytes] of [[name, archive], [manifestFile, manifest], ['SHA256SUMS', sums], ['SHA256SUMS.sig', signature]]) {
    fs.writeFileSync(path.join(dir, file), bytes)
  }
}

export function verifyBundle(arch, dir, publicKey) {
  const name = archiveName(arch)
  const read = (file) => fs.readFileSync(path.join(dir, file))
  const sums = read('SHA256SUMS')
  if (publicKey.asymmetricKeyType !== 'ed25519' || !verify(null, sums, publicKey, read('SHA256SUMS.sig'))) {
    throw new Error('Invalid release signature')
  }
  const manifest = read(manifestFile), archive = read(name)
  if (!sums.equals(checksums(name, archive, manifest))) throw new Error('Checksum mismatch')
  const info = JSON.parse(manifest)
  if (info.arch !== arch || info.archive !== name || info.sha256 !== hash(archive)) throw new Error('Manifest mismatch')
  return info
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, arch, dir, key] = process.argv.slice(2)
  if (!['build', 'verify'].includes(action) || !key) throw new Error('Usage: build-client-bundle.mjs build|verify ARCH DIR KEY.pem')
  if (action === 'build') build(arch, dir, createPrivateKey(fs.readFileSync(key)))
  else verifyBundle(arch, dir, createPublicKey(fs.readFileSync(key)))
  console.log(action + ' OK for ' + arch)
}
