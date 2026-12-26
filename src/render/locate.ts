import { createRequire } from 'node:module'
import path from 'node:path'

// Where a package is looked for: next to this module (an installed package, a linked checkout), then from the working directory (a bundled
// server, where this module's own location is a build chunk). `resolve` is bound, not called on the `createRequire` result: a bundler follows
// `require.resolve(...)` calls it can see into the package.
const resolvers = () =>
  [createRequire(import.meta.url), createRequire(path.join(process.cwd(), 'noop.js'))].map((r): ((id: string) => string) =>
    r.resolve.bind(r),
  )

/** The file an id names, for code that loads it in a worker thread. Throws when neither place has it. */
export const locate = (id: string): string => {
  let last: unknown
  for (const resolve of resolvers()) {
    try {
      return resolve(id)
    } catch (error) {
      last = error
    }
  }
  throw last
}
