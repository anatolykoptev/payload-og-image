/** Mutation table (production line -> the test that goes RED). Silent-failure surface: a draw that quietly holds the host app's event loop,
 * a worker card that differs from the in-thread one under the same URL, a dead worker that takes every later draw with it.
 * - nextOg.ts draws with `drawHere` only -> "the worker draws the same bytes..." and "the event loop keeps turning..." RED
 * - element.ts sends a component's result in place of the component, or drops a fragment -> "the worker draws the same bytes..." RED
 * - drawThread.ts keeps a dead worker (`gone` does not clear `live`) -> "a crashed worker fails its draw and the next one starts another" RED
 * - drawThread.ts has no draw timer -> "a hung worker is terminated" RED */
import { ImageResponse } from 'next/og.js'
import { createElement, Fragment, forwardRef } from 'react'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { drawWorker } from '../../src/render/drawThread.js'
import { encodePng } from '../../src/render/encode.js'
import { nextOgRenderer } from '../../src/render/nextOg.js'
import { loadTestFonts } from '../helpers.js'

const h = createElement
const SIZE = { width: 600, height: 315 }
const renderer = nextOgRenderer({ palette: false })

/** Long text in many boxes: enough layout work that an in-thread draw holds the loop for hundreds of milliseconds. */
const heavy = () =>
  h(
    'div',
    { style: { display: 'flex', flexWrap: 'wrap', width: '100%', height: '100%', fontFamily: 'Archivo', fontSize: 9 } },
    Array.from({ length: 1500 }, (_, i) => h('div', { key: i, style: { display: 'flex' } }, `box number ${i} `)),
  )

/** The longest the loop went without running a 5 ms timer while `work` ran. */
async function longestStall(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now()
  let worst = 0
  const tick = () => {
    const now = performance.now()
    worst = Math.max(worst, now - last)
    last = now
  }
  const timer = setInterval(tick, 5)
  try {
    await work()
    tick()
  } finally {
    clearInterval(timer)
  }
  return worst
}

/** Resolves once the running draw has been handed to the worker. */
const posted = async (spy: { mock: { calls: unknown[] } }) => {
  while (spy.mock.calls.length === 0) await new Promise((r) => setImmediate(r))
}

const Label = () => 'from a component'
const Box = ({ children }: { children?: unknown }) =>
  h('div', { style: { display: 'flex', boxShadow: '0 4px 20px #000' } }, children as never)
const Ref = forwardRef((p: { n: number }, _ref) => h('div', { style: { display: 'flex' } }, p.n))

describe('next/og draws in a worker thread', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('the worker draws the same bytes as an in-thread draw: components, fragments, arrays, tw, images, svg', async () => {
    const { fonts } = await loadTestFonts()
    const dot = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#e33' } })
      .png()
      .toBuffer()
    const src = `data:image/png;base64,${dot.toString('base64')}`
    const card = h(
      'div',
      { tw: 'flex flex-col w-full h-full bg-white p-4', style: { fontFamily: 'Archivo', fontSize: 28, color: '#123' } },
      // a string beside a component that returns a string: two text nodes, not one
      h('div', { style: { display: 'flex', gap: 20 } }, 'text beside ', h(Label)),
      h(Fragment, null, h('div', { style: { display: 'flex' } }, 'in a fragment'), null, false),
      [1, 2].map((n) => h(Ref, { key: n, n })),
      h(Box, null, h('img', { src, width: 40, height: 40 })),
      h(
        'svg',
        { width: 60, height: 60, viewBox: '0 0 10 10', style: { color: '#0a0' } },
        h(Fragment, null, h('circle', { cx: 5, cy: 5, r: 4, fill: 'currentColor' })),
      ),
    )
    const o = { ...SIZE, fonts }
    const inThread = new ImageResponse(card, {
      ...SIZE,
      fonts: fonts.map((f) => ({ name: f.family, data: f.data, weight: f.weight as 400, style: f.style })),
    })
    const want = await encodePng(Buffer.from(await inThread.arrayBuffer()), false)
    const got = await renderer.render(card as never, o)
    expect(drawWorker()).toBeDefined()
    expect(Buffer.from(got).equals(Buffer.from(want))).toBe(true)
  })

  it('the event loop keeps turning while a heavy card is drawn', async () => {
    const { fonts } = await loadTestFonts()
    const o = { ...SIZE, fonts }
    await renderer.render(heavy() as never, o) // the worker's start and first compile are not what is measured
    const started = performance.now()
    const stall = await longestStall(() => renderer.render(heavy() as never, o))
    const took = performance.now() - started
    expect(took).toBeGreaterThan(200) // or the card is too light to tell
    expect(stall).toBeLessThan(took / 3)
  })

  it('a crashed worker fails its draw and the next one starts another', async () => {
    const { fonts } = await loadTestFonts()
    const o = { ...SIZE, fonts }
    await renderer.render(heavy() as never, o)
    const first = drawWorker()
    if (!first) throw new Error('no worker')
    const post = vi.spyOn(first, 'postMessage')
    const failed = expect(renderer.render(heavy() as never, o)).rejects.toThrow(/the draw worker stopped/)
    await posted(post)
    await first.terminate()
    await failed
    expect((await renderer.render(heavy() as never, o)).byteLength).toBeGreaterThan(0)
    expect(drawWorker()).toBeDefined()
    expect(drawWorker()).not.toBe(first)
  })

  it('a hung worker is terminated', async () => {
    const { fonts } = await loadTestFonts()
    const o = { ...SIZE, fonts }
    await renderer.render(heavy() as never, o)
    const first = drawWorker()
    if (!first) throw new Error('no worker')
    const post = vi.spyOn(first, 'postMessage').mockImplementation(() => {}) // the job never arrives: no answer
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const outcome = renderer.render(heavy() as never, o).then(
      () => 'drew',
      (e: Error) => e.message,
    )
    await posted(post)
    await vi.advanceTimersByTimeAsync(60_000)
    vi.useRealTimers()
    expect(await outcome).toMatch(/did not answer within 60 s/)
    expect(drawWorker()).toBeUndefined()
    expect((await renderer.render(heavy() as never, o)).byteLength).toBeGreaterThan(0)
  })
})
