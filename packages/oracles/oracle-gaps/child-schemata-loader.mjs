// Installed only by the gap-check harness. Never rewrites production files.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inputHash, isRunnerFile } from './inputs.mjs'
import { posix } from './paths.mjs'
import runtimeSources from './runtime-sources.cjs'
const { bindRuntimeSource } = runtimeSources
let manifest
let ownerContext
let sources
let runtime
let log
export function initialize(data) {
  manifest = data.manifest
  ownerContext = data.context
  sources = new Map(JSON.parse(readFileSync(manifest, `utf8`)))
  runtime = pathToFileURL(data.runtime).href
  log = data.log
}
export async function load(url, context, nextLoad) {
  if (url.startsWith(`file:`)) {
    const path = fileURLToPath(new URL(url))
    const source = sources.get(path)
    if (source !== undefined) {
      const loaded = await nextLoad(url, context)
      // Native ESM only. CommonJS and non-JavaScript loaders keep their own semantics.
      if (loaded.format === `module`)
        return {
          ...loaded,
          source: bindRuntimeSource(source, manifest, {
            context: ownerContext,
            format: loaded.format,
          }).replace(
            /^(#![^\r\n\u2028\u2029]*)?/,
            (header) =>
              `${header}${header ? `\n` : ``}import ${JSON.stringify(runtime)};\n`,
          ),
        }
      return loaded
    }
  }
  return nextLoad(url, context)
}

// A native resolver reads package maps and absent paths before load() sees a
// URL. Those reads decide which file an import names, so they are logged as
// the unit's inputs, with their hashes now (child-writes.mjs's `R` lines):
// the nearest package.json of the importing file and of the resolved file
// (each looked for on the way, and the one found), every node_modules
// directory a bare import's lookup passes up to the one it finds, the
// resolved file, and, for a relative or file import that fails, the path it
// named. The unit is uncacheable only when the log cannot be written
// (`<log>.lost`). Builtins and data: imports read no file. (Decision by Kyle
// Mathews, 2026-12-17: the store must keep native runs.)
const upward = (dir) => {
  const dirs = []
  for (let at = dir; ; at = dirname(at)) {
    dirs.push(at)
    if (dirname(at) === at) return dirs
  }
}
const scopeKeys = (file) => {
  const keys = []
  for (const dir of upward(dirname(file))) {
    const manifest = join(dir, `package.json`)
    keys.push(`stat:${manifest}`)
    if (inputHash(`stat:${manifest}`) === `file`) {
      keys.push(`fs:${manifest}`)
      break
    }
  }
  return keys
}
// A bare import names a package: not a relative or absolute path, a URL, or
// a package's own `#` import.
const bare = (specifier) =>
  !/^(\.{0,2}\/|[a-z][a-z0-9+.-]*:|#)/i.test(specifier)
const packageOf = (specifier) =>
  specifier
    .split(`/`)
    .slice(0, specifier.startsWith(`@`) ? 2 : 1)
    .join(`/`)
const lookupKeys = (name, parentFile) => {
  const keys = []
  for (const dir of upward(dirname(parentFile))) {
    const key = `stat:${join(dir, `node_modules`, name)}`
    keys.push(key)
    if (inputHash(key) === `directory`) break
  }
  return keys
}
// The runner's own files (its session directory, whose name changes with
// each run) are no input, as the copy's own reads of them are not.
const record = (keys) => {
  const lines = [...new Set(keys)]
    .filter((key) => !isRunnerFile(posix(key.slice(key.indexOf(`:`) + 1))))
    .map((key) => `${JSON.stringify([`R`, key, inputHash(key)])}\n`)
    .join(``)
  if (lines === ``) return
  try {
    appendFileSync(log, lines)
  } catch {
    try {
      writeFileSync(`${log}.lost`, ``)
    } catch {
      // Neither channel can be written; the lost-telemetry limit applies.
    }
  }
}
export async function resolve(specifier, context, nextResolve) {
  if (!log || isBuiltin(specifier) || specifier.startsWith(`data:`))
    return nextResolve(specifier, context)
  const parentFile = context?.parentURL?.startsWith(`file:`)
    ? fileURLToPath(context.parentURL)
    : undefined
  const keys = parentFile ? scopeKeys(parentFile) : []
  if (parentFile && bare(specifier))
    keys.push(...lookupKeys(packageOf(specifier), parentFile))
  let result
  try {
    result = await nextResolve(specifier, context)
  } catch (error) {
    if (!bare(specifier) && !specifier.startsWith(`#`))
      try {
        const url = new URL(specifier, context?.parentURL)
        if (url.protocol === `file:`) keys.push(`stat:${fileURLToPath(url)}`)
      } catch {
        // A specifier that names no URL reads no path.
      }
    record(keys)
    throw error
  }
  if (result?.url?.startsWith(`file:`)) {
    const file = fileURLToPath(result.url)
    keys.push(`fs:${file}`, ...scopeKeys(file))
  }
  record(keys)
  return result
}
