import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'))

test('package.json and manifest.json declare the same version', () => {
	const pkg = read('../package.json')
	const manifest = read('../companion/manifest.json')
	assert.match(pkg.version, /^\d+\.\d+\.\d+/)
	assert.equal(manifest.version, pkg.version, 'run `yarn version:set <x.y.z>` to update both')
})

test('manifest has no legacyIds and a description that matches package.json', () => {
	const pkg = read('../package.json')
	const manifest = read('../companion/manifest.json')
	assert.equal(manifest.legacyIds, undefined)
	assert.equal(manifest.description, pkg.description)
})
