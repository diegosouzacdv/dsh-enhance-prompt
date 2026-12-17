'use strict'

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const PROTECTED_BRANCHES = new Set(['master', 'main', 'develop', 'staging'])

/**
 * Return the reasons a publish would be unsafe (empty = allowed).
 * Kept pure so the checks can be tested without touching git or the network.
 */
function releaseErrors({ branch, porcelain, version, changelog }) {
  const errors = []
  if (PROTECTED_BRANCHES.has(branch)) errors.push(`refusing to publish from protected branch "${branch}"`)
  if (String(porcelain).trim()) errors.push('refusing to publish with a dirty working tree')
  const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (!version || !new RegExp('^## \\[' + escaped + '\\]', 'm').test(String(changelog))) {
    errors.push(`CHANGELOG.md has no "## [${version}]" section for this version`)
  }
  return errors
}

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
}

function main() {
  let branch
  let porcelain
  let version
  let changelog
  try {
    branch = git(['branch', '--show-current'])
    porcelain = git(['status', '--porcelain'])
    version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
    changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')
  } catch (err) {
    console.error('[release-guard] could not read release inputs: ' + (err && err.message ? err.message : String(err)))
    process.exit(1)
  }
  const errors = releaseErrors({ branch, porcelain, version, changelog })
  if (errors.length) {
    for (const error of errors) console.error('[release-guard] ' + error)
    process.exit(1)
  }
  console.log(`[release-guard] OK: version ${version} on branch ${branch}`)
}

if (require.main === module) main()
module.exports = { releaseErrors }
