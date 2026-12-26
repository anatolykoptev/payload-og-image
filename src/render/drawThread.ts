import { Worker } from 'node:worker_threads'
import { loadSharp } from '../internal/deps.js'
import type { LoadedFont } from '../internal/fonts.js'
import { createGate } from '../internal/gate.js'
import { locate } from './locate.js'
import { hostOf, LOCAL_URL, refusal, urlOf } from './noNetwork.js'

/**
 * One long-lived worker thread that draws with `next/og`. A draw is seconds of uninterrupted satori and resvg work: on the main thread it
 * holds every other request of the host app for that long. The worker is started at the first draw, kept (the WebAssembly and the fonts
 * are loaded once), never keeps a process alive, and draws one card at a time.
 */

/** A draw that has not answered by then has hung: the worker is terminated and the next draw starts another. */
const DRAW_TIMEOUT_MS = 60_000
/** A process that keeps loading new font buffers starts a new worker rather than growing this one without bound. */
const MAX_FONTS = 32

/**
 * The worker's program, evaluated as text so it runs from `src` and `dist` alike. It draws nothing but cards, so the network guard needs no
 * async scope: every `fetch` that is not a `data:` or `blob:` URL is refused.
 */
const PROGRAM = () => `
const { parentPort, workerData } = require('node:worker_threads')
const urlOf = ${urlOf}
const hostOf = ${hostOf}
const refusal = ${refusal}
const inner = globalThis.fetch
let refused
globalThis.fetch = function (...args) {
  const url = urlOf(args[0])
  if (${LOCAL_URL}.test(url)) return inner.apply(this, args)
  const host = hostOf(url)
  refused ??= host
  return Promise.reject(new Error(refusal(host)))
}
const { pathToFileURL } = require('node:url')
const revive = (n) => {
  if (Array.isArray(n)) return n.map(revive)
  if (n === null || typeof n !== 'object') return n
  if ('$component' in n) {
    const drawn = revive(n.$component)
    return { type: () => drawn, props: {} }
  }
  if ('$symbol' in n) return { type: Symbol.for(n.$symbol), props: revive(n.props) }
  return Object.fromEntries(Object.entries(n).map(([k, v]) => [k, revive(v)]))
}
const faces = new Map()
let ImageResponse
const draw = async (job) => {
  refused = undefined
  try {
    for (const [id, data] of job.added) faces.set(id, data)
    const fonts = job.fonts.map((f) => ({ ...f, data: faces.get(f.data) }))
    const res = new ImageResponse(revive(job.el), { width: job.width, height: job.height, fonts })
    if (!res.ok) throw new Error('payload-og-image: next/og answered ' + res.status)
    const png = new Uint8Array(await res.arrayBuffer())
    parentPort.postMessage({ png, refused })
  } catch (error) {
    parentPort.postMessage({ error: String((error && error.message) || error) })
  }
}
// A failed load is an uncaught rejection: the worker dies before \`ready\`. Jobs posted meanwhile wait on the port.
import(pathToFileURL(workerData.og).href).then((og) => {
  ImageResponse = og.ImageResponse
  parentPort.on('message', draw)
  parentPort.postMessage({ ready: true })
})
`

/**
 * The renderer `next/og` itself loads and only wraps. The worker loads this file, not the `next/og.js` entry: a standalone build traces the
 * compiled renderer and not that entry. Named through a variable so a bundler does not follow it.
 */
const RENDERER = ['next', 'dist/compiled/@vercel/og/index.node.js'].join('/')

type Answer = { png?: Uint8Array; refused?: string; error?: string; died?: string }
type Thread = { worker: Worker; ready: boolean; fonts: Map<ArrayBuffer, number>; answer?: (a: Answer) => void }

let live: Thread | undefined
/** Set once a worker could not start: every later draw is in-thread. */
let unavailable = false
let report: (message: string) => void = (message) => console.warn(`[payload-og] event=render_error detail=${JSON.stringify({ message })}`)
const reported = new Set<string>()
const turn = createGate({ concurrency: 1, queue: Number.MAX_SAFE_INTEGER })

/** Where the "drawing on the main thread" notices go (the plugin's event sink). */
export function onMainThreadDraw(sink: (message: string) => void): void {
  report = sink
}

/** Says once per process, for each kind of cause, that cards are drawn on the main thread. */
export function reportMainThreadDraw(kind: 'no-worker' | 'element', cause: unknown): void {
  if (reported.has(kind)) return
  reported.add(kind)
  const why = String((cause as Error)?.message ?? cause)
    .replace(/[^\x20-\x7e]+/g, ' ')
    .slice(0, 200)
  report(
    `${kind === 'element' ? 'a card element cannot be sent to the draw worker' : 'the draw worker cannot start'}, drawing on the main thread, which blocks it: ${why}`,
  )
}

/** The running worker, if any. */
export const drawWorker = (): Worker | undefined => live?.worker

const drop = (t: Thread) => {
  if (live === t) live = undefined
  void t.worker.terminate()
}

function start(): Thread {
  const worker = new Worker(PROGRAM(), { eval: true, workerData: { og: locate(RENDERER) } })
  const t: Thread = { worker, ready: false, fonts: new Map() }
  const gone = (died: string) => {
    if (live === t) live = undefined
    t.answer?.({ died })
  }
  worker.on('message', (m: Answer & { ready?: boolean }) => {
    if (m.ready) t.ready = true
    else t.answer?.(m)
  })
  worker.on('error', (e: Error) => gone(e.message))
  worker.on('exit', (code) => gone(`exit code ${code}`))
  worker.unref() // after the listeners: adding a `message` listener refs the port again
  return t
}

export type DrawJob = { el: unknown; width: number; height: number; fonts: LoadedFont[] }

/** The card's PNG, drawn in the worker; null when no worker can start (the caller draws in-thread). `el` is `plainElement`'s output. */
export function drawInWorker({ el, width, height, fonts }: DrawJob): Promise<Buffer | null> {
  return turn.run(async () => {
    if (unavailable) return null
    const give = (cause: unknown) => {
      unavailable = true
      reportMainThreadDraw('no-worker', cause)
      return null
    }
    // sharp's libraries must be loaded by the main thread before a worker loads them (sharp's documented rule); encoding needs it anyway.
    await loadSharp().catch(() => undefined)
    if (live && live.fonts.size >= MAX_FONTS) drop(live)
    try {
      live ??= start()
    } catch (error) {
      return give(error)
    }
    const t = live
    const added: [number, ArrayBuffer][] = []
    const faces = fonts.map((f) => {
      let id = t.fonts.get(f.data)
      if (id === undefined) {
        id = t.fonts.size
        t.fonts.set(f.data, id)
        added.push([id, f.data])
      }
      return { name: f.family, weight: f.weight, style: f.style, data: id }
    })
    return new Promise<Buffer | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        t.answer = undefined
        drop(t)
        reject(new Error(`payload-og-image: the draw worker did not answer within ${DRAW_TIMEOUT_MS / 1000} s`))
      }, DRAW_TIMEOUT_MS)
      t.answer = (a) => {
        clearTimeout(timer)
        t.answer = undefined
        if (a.died !== undefined) {
          if (!t.ready) resolve(give(a.died))
          else reject(new Error(`payload-og-image: the draw worker stopped: ${a.died}`))
        } else if (a.error !== undefined) reject(new Error(a.error))
        // `next/og` swallows a refused font download and draws without the glyphs: that is a card that is not what was asked for.
        else if (a.refused !== undefined) reject(new Error(refusal(a.refused)))
        else resolve(Buffer.from(a.png as Uint8Array))
      }
      t.worker.postMessage({ el, width, height, fonts: faces, added })
    })
  })
}
