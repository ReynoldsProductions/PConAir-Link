// Sets the module version in package.json and companion/manifest.json together.
// Usage: yarn version:set 0.2.0   (a leading "v", as in a git tag, is accepted)
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const raw = process.argv[2] ?? ''
const version = raw.replace(/^[a-z-]*v/, '')
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
	console.error(`Usage: set-version.mjs <x.y.z>   (got "${raw}")`)
	process.exitCode = 1
} else {
	// Replace only the first "version" value so the rest of each file keeps its formatting.
	for (const rel of ['../package.json', '../companion/manifest.json']) {
		const file = fileURLToPath(new URL(rel, import.meta.url))
		const text = readFileSync(file, 'utf8')
		const next = text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`)
		if (next === text && !text.includes(`"version": "${version}"`)) throw new Error(`no version field in ${file}`)
		writeFileSync(file, next)
		console.log(`${rel.replace('../', '')} -> ${version}`)
	}
}
