/** Mutation table (production line -> the test that goes RED). Silent-failure surface: a card that fails, or quietly blocks the app, where
 * the worker cannot be used.
 * - nextOg.ts has no in-thread fallback -> both tests RED
 * - drawThread.ts reports every draw, or none -> both tests RED */
import { createElement as h } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { onMainThreadDraw } from '../../src/render/drawThread.js'
import { nextOgRenderer } from '../../src/render/nextOg.js'
import { loadTestFonts } from '../helpers.js'

// A bundle with no renderer where a worker could load it from.
vi.mock('../../src/render/locate.js', () => ({
  locate: (id: string) => {
    throw new Error(`Cannot find module '${id}'`)
  },
}))

const card = (extra: Record<string, unknown> = {}) =>
  h('div', { style: { display: 'flex', fontFamily: 'Archivo', fontSize: 40 }, ...extra }, 'Hello')

describe('drawing on the main thread when the worker cannot be used', () => {
  const messages: string[] = []
  onMainThreadDraw((m) => messages.push(m))

  it('an element that cannot be sent is drawn in-thread, and reported once', async () => {
    const { fonts } = await loadTestFonts()
    const o = { width: 300, height: 100, fonts }
    messages.length = 0
    for (let i = 0; i < 2; i++)
      expect((await nextOgRenderer().render(card({ onClick: () => 1 }) as never, o)).byteLength).toBeGreaterThan(0)
    expect(messages).toEqual([expect.stringContaining('cannot be sent to the draw worker')])
  })

  it('a worker that cannot start leaves the draw in-thread, and reports it once', async () => {
    const { fonts } = await loadTestFonts()
    const o = { width: 300, height: 100, fonts }
    messages.length = 0
    for (let i = 0; i < 2; i++) expect((await nextOgRenderer().render(card() as never, o)).byteLength).toBeGreaterThan(0)
    expect(messages).toEqual([expect.stringMatching(/cannot start.*Cannot find module 'next\/dist\/compiled/)])
  })
})
