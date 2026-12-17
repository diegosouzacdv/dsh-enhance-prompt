// The release guard refuses unsafe publishes before npm reaches the registry.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { releaseErrors } = require('../scripts/release-guard.cjs')

test('release-guard: a release branch, clean tree and matching CHANGELOG heading are accepted', () => {
  assert.deepEqual(releaseErrors({ branch: 'release/1.9.0', porcelain: '', version: '1.9.0', changelog: '# Changelog\n\n## [1.9.0] - 2026-12-17\n' }), [])
})

test('release-guard: protected branches, a dirty tree, missing CHANGELOG heading and missing version are refused', () => {
  for (const branch of ['master', 'main', 'develop', 'staging']) {
    const errors = releaseErrors({ branch, porcelain: '', version: '1.9.0', changelog: '## [1.9.0]' })
    assert.match(errors.join('\n'), /protected branch/, branch)
  }
  assert.match(releaseErrors({ branch: 'release/x', porcelain: ' M index.js', version: '1.9.0', changelog: '## [1.9.0]' }).join('\n'), /dirty working tree/)
  assert.match(releaseErrors({ branch: 'release/x', porcelain: '', version: '1.9.0', changelog: '## [1.10.0]' }).join('\n'), /no "## \[1\.9\.0\]" section/)
  assert.match(releaseErrors({ branch: 'release/x', porcelain: '', version: '1.9.0', changelog: '1.9.0 sem heading' }).join('\n'), /no "## \[1\.9\.0\]" section/)
  assert.match(releaseErrors({ branch: 'release/x', porcelain: '', version: '', changelog: '## [1.9.0]' }).join('\n'), /no "## \[\]" section/)
})
