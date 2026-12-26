import { getPayload, type Payload, type SanitizedConfig } from 'payload'
import { DEFAULT_HERO_BACKGROUND, normaliseHeroBackground } from '../internal/colour.js'
import { cardPaletteOf, heroColoursOf, paletteTags } from '../internal/palette.js'
import type { OgImagePluginOptions } from '../plugin/index.js'
import { payloadSource } from '../plugin/payloadSource.js'
import { onMainThreadDraw } from '../render/drawThread.js'
import { createFallbackTemplate, fallbackTemplate } from '../render/fallback.js'
import { payloadHeroLoader } from '../render/hero.js'
import { nextOgRenderer } from '../render/nextOg.js'
import { createGate } from './gate.js'
import { type CardHandler, createCardHandler, type DocSource, type HeroLoader, type Renderer, type RouteContext } from './handler.js'
import { createInspector, type Inspector, ToolInputError } from './inspect.js'
import type { ResolvedCard, ResolvedPhotos } from './resolve.js'
import { cachedSite } from './site.js'
import { CUSTOM_KEY, type OgState } from './state.js'
import type { CardStore, OnEvent } from './types.js'
import { type UploadField, uploadFieldsOf } from './uploads.js'
import { variantsOf } from './variants.js'

export type OgRuntime = {
  handler(fixedTarget?: string): { GET(r: Request, c: RouteContext): Promise<Response> }
  resolveForMetadata(a: { target: string; id: string | number } | { static: string }, request?: Request): Promise<ResolvedCard>
  /** The card of each of `targets` (a target and its variants) for one document, read once. A size that fails is a rejection of its own. */
  resolveSizes(a: { targets: string[]; id: string | number }, request?: Request): Promise<PromiseSettledResult<ResolvedCard>[]>
  /** The photo set of a document (see `CardHandler.photos`): published unless a draft-mode editor is previewing. Null when the target has none or the document has no usable photograph. */
  resolvePhotos(a: { target: string; id: string | number }, request?: Request): Promise<ResolvedPhotos | null>
  /** The variant names declared on a target, in declaration order. */
  variantsOf(target: string): string[]
  /** An editor's live preview of a document being typed (see `CardHandler.preview`). */
  preview: CardHandler['preview']
  emit: OgState['events']['emit']
  /** Read-only views of cards for tools (published only; nothing drawn except `serve`). */
  inspect: Inspector
}

/** What a test substitutes for the real collaborators; everything else is wired exactly as in production. */
export type RuntimeOverrides = {
  source?: DocSource
  store?: CardStore
  renderer?: Renderer
  heroLoader?: HeroLoader
  isDraftRequest?: (r: Request) => Promise<boolean>
  /** A request carrying the page's headers, for draft-mode metadata (default: from `next/headers`). */
  requestForPage?: () => Promise<Request>
}

const BOTS = /(facebookexternalhit|linkedinbot|twitterbot|slackbot|telegrambot|whatsapp|discordbot|googlebot|bingbot)/i

/**
 * A fraction `sample` (0 < sample <= 1) of requests becomes a `crawler` event naming the bot family, the method, the
 * status and the cache source, never the raw user agent. Deterministic: every `1/sample`-th request.
 */
function withCrawlerEvents(h: CardHandler, state: OgState, sample: number): CardHandler['GET'] {
  let n = 0
  return async (r, c) => {
    const res = await h.GET(r, c)
    n += 1
    if (Math.floor(n * sample) > Math.floor((n - 1) * sample)) {
      const ua_family = (BOTS.exec(r.headers.get('user-agent') ?? '')?.[1] ?? 'other').toLowerCase()
      state.events.emit({
        name: 'crawler',
        detail: { ua_family, method: r.method, status: res.status, cache: res.headers.get('x-og-cache') ?? '' },
      })
    }
    return res
  }
}

const disabledHandler = {
  async GET() {
    return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } })
  },
}

/** The normalised hero background when it is not the default white (the only case the version must mention). */
const heroBackgroundOf = (o: Pick<OgImagePluginOptions, 'heroBackground'>) => {
  if (o.heroBackground === undefined) return undefined
  const c = normaliseHeroBackground(o.heroBackground)
  return c === DEFAULT_HERO_BACKGROUND ? undefined : c
}

/** What the plugin's options say about preparing a hero, apart from where its file is. */
export const heroLoaderOptionsOf = (o: Pick<OgImagePluginOptions, 'allowedImageHosts' | 'heroBackground' | 'palette'>) => ({
  allowedHosts: o.allowedImageHosts,
  background: o.heroBackground === undefined ? undefined : normaliseHeroBackground(o.heroBackground),
  colours: heroColoursOf(o.palette),
})

/** The upload collections of the site, with the folder each keeps its files in. */
const uploadCollections = (payload: Payload) =>
  Object.entries(payload.collections ?? {}).flatMap(([slug, c]) => {
    const up = c.config.upload
    return up && typeof up === 'object' && typeof up.staticDir === 'string' ? [{ slug, dir: up.staticDir }] : []
  })

/** The production hero loader: reads only the hero's own upload collection (`Target.heroCollection`), or the one upload collection there is. */
export function heroLoaderFor(
  payload: Payload,
  o: Pick<OgImagePluginOptions, 'allowedImageHosts' | 'heroBackground' | 'palette'>,
  onEvent?: OnEvent,
) {
  return payloadHeroLoader({
    onEvent,
    staticDirs: async (collection) => {
      const uploads = uploadCollections(payload)
      const own = collection === undefined ? (uploads.length === 1 ? uploads : []) : uploads.filter((u) => u.slug === collection)
      return own.map((u) => u.dir)
    },
    ...heroLoaderOptionsOf(o),
  })
}

export function buildRuntime(state: OgState, payload: Payload, over: RuntimeOverrides = {}): OgRuntime {
  const o = state.options
  if (o.disabled) {
    return {
      handler: () => disabledHandler,
      resolveForMetadata: async () => ({ kind: 'none' }),
      resolveSizes: async (a) => a.targets.map(() => ({ status: 'fulfilled' as const, value: { kind: 'none' as const } })),
      resolvePhotos: async () => null,
      variantsOf: () => [],
      preview: async () => ({ kind: 'none' }),
      emit: state.events.emit,
      inspect: {
        scopes: async () => [],
        card: async () => ({ found: false, reason: 'payload-og-image is disabled' }),
        audit: async () => {
          throw new ToolInputError('payload-og-image is disabled in this config (`disabled: true`), so there is nothing to audit')
        },
        serve: async () => ({ status: 'not_found', reason: 'payload-og-image is disabled' }),
        locate: () => null,
      },
    }
  }
  state.siteCache ??= cachedSite(async () => o.site({ payload, draft: false }))
  const siteCache = state.siteCache
  const source = over.source ?? payloadSource(payload, state, () => siteCache.get())
  onMainThreadDraw((message) => state.events.emit({ name: 'render_error', detail: { message } }))
  const renderer = over.renderer ?? nextOgRenderer({ palette: cardPaletteOf(o.palette) })
  const heroLoader = over.heroLoader ?? heroLoaderFor(payload, o, state.events.emit)
  const only = uploadCollections(payload)
  // The schema's upload fields per collection, read once: the config does not change under a running process.
  const fieldCache = new Map<string, readonly UploadField[]>()
  const uploadFields = (collection: string) => {
    let fields = fieldCache.get(collection)
    if (!fields) {
      const known = payload.collections as unknown as Record<
        string,
        { config?: { fields?: Parameters<typeof uploadFieldsOf>[0] } } | undefined
      >
      fields = uploadFieldsOf(known?.[collection]?.config?.fields)
      fieldCache.set(collection, fields)
    }
    return fields
  }
  const soleUpload = only.length === 1 ? only[0]?.slug : undefined
  const isDraftRequest =
    over.isDraftRequest ??
    (async () => {
      const { draftMode } = await import('next/headers.js')
      return (await draftMode()).isEnabled
    })
  const fallback = o.brand ? createFallbackTemplate(o.brand) : fallbackTemplate
  const make = (fixedTarget?: string, publicOnly = false) => {
    if (fixedTarget !== undefined && !Object.hasOwn(o.targets, fixedTarget))
      throw new Error(`payload-og-image: createOgRoute target "${fixedTarget}" is not a configured target`)
    return createCardHandler({
      targets: o.targets,
      statics: o.static ?? {},
      templates: new Map(o.templates.map((t) => [t.id, t])),
      fonts: state.fonts,
      stacks: o.stacks,
      heroBackground: heroBackgroundOf(o),
      heroFlattened: o.heroBackground !== undefined,
      cardPalette: paletteTags(o.palette).card,
      heroPalette: paletteTags(o.palette).hero,
      heroPaletteLossy: paletteTags(o.palette, true).hero,
      heroColoursLossy: heroColoursOf(o.palette, true),
      format: o.format,
      jpeg: o.jpeg,
      webp: o.webp,
      serverUrl: state.serverUrl,
      source,
      store: over.store ?? state.store(),
      renderer,
      heroLoader,
      uploadCollection: soleUpload,
      uploadFields,
      gate: state.gate,
      admission: state.admission,
      memo: state.memo,
      events: state.events,
      // The inspector's handler answers the public only: no draft-mode cookie, no editor, whatever request context it runs in.
      isDraftRequest: publicOnly ? async () => false : isDraftRequest,
      fixedTarget,
      seoImage: o.seoImage,
      fallback,
      payload: async () => payload,
    })
  }
  const handlers = new Map<string, CardHandler>()
  const routes = new Map<string, { GET: CardHandler['GET'] }>()
  const handlerFor = (fixed?: string) => {
    const key = fixed ?? ''
    let h = handlers.get(key)
    if (!h) {
      h = make(fixed)
      handlers.set(key, h)
    }
    return h
  }
  const store = over.store ?? state.store()
  const publicHandler = make(undefined, true)
  const inspect = createInspector({
    gate: createGate({ concurrency: 2, queue: 2 }), // its own: tool calls must not take admission or render slots from the route
    targets: o.targets,
    statics: o.static ?? {},
    source,
    store,
    heroLoader,
    handler: publicHandler,
  })
  const requestForPage =
    over.requestForPage ??
    (async () => {
      const { headers } = await import('next/headers.js')
      return new Request(state.serverUrl, { headers: await headers() })
    })

  const previewOf = async (request?: Request) => {
    let previewing = true // when the draft check itself fails, behave as a draft
    try {
      previewing = await isDraftRequest(request ?? new Request(state.serverUrl))
    } catch {
      // stays true
    }
    return { previewing, req: previewing ? (request ?? (await requestForPage())) : undefined }
  }
  const docOf = async (target: string, id: string | number, previewing: boolean, req: Request | undefined) =>
    (previewing && req ? await source.draft(target, { id }, req) : null) ?? (await source.publishedById(target, id))

  return {
    emit: state.events.emit,
    inspect,
    preview: (a) => handlerFor().preview(a),
    handler(fixedTarget) {
      const key = fixedTarget ?? ''
      let route = routes.get(key)
      if (!route) {
        // Built once per target: the sampling counter lives in the wrapper, so a new wrapper per request would never sample.
        const h = handlerFor(fixedTarget)
        route = { GET: o.crawlerEvents ? withCrawlerEvents(h, state, o.crawlerEvents.sample) : h.GET }
        routes.set(key, route)
      }
      return route
    },
    variantsOf: (target) => variantsOf(o.targets, target),
    async resolveForMetadata(a, request) {
      const { previewing, req } = await previewOf(request)
      if ('static' in a) {
        const card = Object.hasOwn(o.static ?? {}, a.static)
          ? (o.static as Record<string, { kind: string; slug: string }>)[a.static]
          : undefined
        if (!card) throw new Error(`payload-og-image: no static card "${a.static}"`)
        return handlerFor().resolve({ staticKey: `${card.kind}/${card.slug}` }, { previewing, request: req })
      }
      const doc = await docOf(a.target, a.id, previewing, req)
      if (!doc) return { kind: 'none' }
      return handlerFor().resolve({ target: a.target, doc }, { previewing, request: req })
    },
    async resolvePhotos(a, request) {
      const { previewing, req } = await previewOf(request)
      const doc = await docOf(a.target, a.id, previewing, req)
      return doc ? handlerFor().photos({ target: a.target, doc }, { previewing, request: req }) : null
    },
    async resolveSizes(a, request) {
      const { previewing, req } = await previewOf(request)
      // The first target names the collection; its variants share it, so one read serves every size.
      const doc = await docOf(a.targets[0] as string, a.id, previewing, req)
      const uploads = handlerFor().uploads({ previewing, request: req })
      return Promise.allSettled(
        a.targets.map(async (target): Promise<ResolvedCard> => {
          if (!doc) return { kind: 'none' }
          return handlerFor().resolve({ target, doc }, { previewing, request: req, uploads })
        }),
      )
    },
  }
}

/** Test registry first (`installTestRuntime`), else the runtime built from `config.custom` on first use. */
let testRuntime: OgRuntime | null = null
export const setTestRuntime = (rt: OgRuntime | null) => {
  testRuntime = rt
}

const built = new WeakMap<object, Promise<OgRuntime>>()
export async function getRuntime(config: Promise<SanitizedConfig> | SanitizedConfig): Promise<OgRuntime> {
  if (testRuntime) return testRuntime
  const resolved = await config
  let rt = built.get(resolved)
  if (!rt) {
    rt = (async () => {
      const payload = await getPayload({ config: resolved })
      const state = payload.config.custom?.[CUSTOM_KEY] as OgState | undefined
      if (!state) throw new ToolInputError('payload-og-image: the plugin is not in this Payload config (add ogImagePlugin to `plugins`)')
      return buildRuntime(state, payload)
    })()
    built.set(resolved, rt)
    rt.catch(() => built.delete(resolved))
  }
  return rt
}
