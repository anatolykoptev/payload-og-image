# Reference

Detail behind the [README](../README.md): how a page picks its image, cache headers, Next 16 specifics, who counts as an editor, related documents, the card store, the crawler notes and the test kit. [Templates](templates.md), [operations](operations.md) and [crawlers](crawlers.md) have their own pages.

## Which image a page gets

1. The image the editor set at `seoImage.path` (for example `meta.image`), unless it is the hero itself or
   `isDeliberate` says it is a placeholder.
2. Any other eligible image the target lists in `share`.
3. Otherwise the generated card.

An image is eligible when its width, height and MIME type are on record and it is a JPEG, PNG, WebP or GIF:
never an SVG (X's large card takes none), never an upload with no size. A card that would be blank (an empty
title) advertises nothing.

## Cache headers

| Answer                                                                     | `Cache-Control`                                     |
| -------------------------------------------------------------------------- | --------------------------------------------------- |
| `?v=` is the current version                                               | `public, max-age=31536000, immutable, no-transform` |
| any other or missing `v` (the current card is served)                      | `public, max-age=3600, no-transform`                |
| the hero could not be read, or the card fell back                          | `public, max-age=300, no-transform`                 |
| unknown document, shed (503 with `Retry-After: 5`), any draft-mode request | `no-store`                                          |

A card answer carries `etag: "<v>"` and `x-og-cache` (`render`, `memo`, `store`, `draft`, `downgraded` or `fallback`). A downgraded card
(`x-og-cache: downgraded`, hero missing) and the brand fallback carry no `etag`, so a cache cannot revalidate them
into the current version; a 304 carries the `etag`, `cache-control`, `content-type` and `x-og-cache` and is sent only once the current card is in hand. The request's `?v=` only picks the header; it is never a key, and the version is always derived
on the server.

A stale `?v` is not an error: the route answers it with the **current** bytes and the one-hour header, because the version
is derived on the server and the request's `?v` only picks the header. The old URL therefore never shows the old card
again, but a platform that fetched the card under it earlier keeps those bytes until it re-scrapes the page (it caches
by full URL, and the page now advertises the new one). A CDN in front of the route must keep the query string in its
cache key: the current-`v` answer is `immutable` for a year, any other `?v` is not, and a cache that drops the query
would hand one answer to every `?v`.

### When an upload is made private or deleted

A card is a public copy of what the public could read when it was drawn. The origin keeps itself correct: the version is derived
from the uploads the card draws, and every request reads them again with the visitor's access. When one becomes unreadable (made
private, unpublished, deleted) or changes, the next request computes a new `v` and draws the card without it. A stored file is
looked up under that current `v` only, so a stored card is never served for a version whose inputs no longer resolve the same; the
old files are pruned by the store's own retention (the newest two versions of a page). The contract for an obsolete `v` is the one
above: the origin answers it with the current card and the one-hour header, never with old pixels. The plugin adds no hook and
keeps no index for this.

What the origin cannot reach is a copy somebody else already holds: a browser or CDN that fetched the old `?v=` URL (one year,
`immutable`), a messenger's or a crawler's preview cache. Treat a card as public once its page is: revoking access to an upload
does not recall the card, and a CDN needs its own purge for the old URL. If the image must never appear on a card, keep it out
of every upload the card can draw.

Draft mode is never cached, never stored, and shows draft text only to an authenticated editor. An HTTP cache
that already holds a card for the same URL may serve it during a preview without asking the app; preview with a
fresh URL (`?preview=1`) if you need to be sure.

## Next 16 specifics (measured in the dev app)

- A page component's `params` arrive percent-encoded (`a%25b`). `generateMetadata` params and a route
  handler's `params` arrive already decoded (`a%b`). Decode in the page component only: decoding the others
  again throws on a literal `%`. The card route never decodes.
- The card route exports `GET` and `HEAD = GET`. `withHead` is for Payload's own REST route only (see below).
- The card route, the preset's `[file]` route and a classic `card.png` route alike, needs no `dynamic` export. A `GET` route
  handler is not cached by default in Next 16, and a `[kind]/[slug]` route has nothing to prerender (measured in a scratch
  app, Next 16.4.6 `next build`: both routes are listed as dynamic, `ƒ`). Do not add `export const dynamic`: with
  `cacheComponents: true` it fails the build ("Route segment config "dynamic" is not compatible with `nextConfig.cacheComponents`").
- A collection with drafts must allow public reads of published documents, because the plugin reads with
  `overrideAccess: false`:
  `read: ({ req: { user } }) => (user ? true : { _status: { equals: 'published' } })`.

## Pages that Next caches

`ogMetadata` runs when Next renders the page. A page Next keeps (measured: a route with `generateStaticParams`) is
rendered once and serves the same `og:image`, `?v` included, until it is revalidated. Editing a title changes the card's
URL, not the cached page that links to it, so a crawler reading the page finds the old URL (measured in the dev app,
Next 16.4.6: a dynamic-segment page without `generateStaticParams` is rendered on every request and has no such problem).
Two ways out:

- **Render on every request**: `export const dynamic = 'force-dynamic'` on the page, as the dev app's `posts/[slug]` does (not with `cacheComponents: true`, where the export fails the build).
- **Revalidate on save**: tag what the page reads and expire the tag from an `afterChange` hook. `ogTag(collection, key)` and
  `OG_SITE_TAG` from `payload-og-image/next` only name the tags, so the page and the hook agree (`key` is anything both
  know: the slug, the id; a tag over Next's 256-character limit (`unstable_cache` drops it with a console warning, `revalidateTag` silently matches
  nothing) is shortened to a hash; a raw key shaped like a shortened tag can equal one, which only refreshes one page too many).

```ts
// page: what it reads carries the tag
const bySlug = (slug: string) => unstable_cache(() => find(slug), ['post', slug], { tags: [ogTag('posts', slug), OG_SITE_TAG] })()

// collection hook
import { revalidateTag } from 'next/cache.js' // `.js`: plain-Node ESM (the Payload CLI) cannot resolve the bare `next/cache`
export const revalidatePost: CollectionAfterChangeHook = ({ doc, previousDoc, req }) => {
  if (req.context.disableRevalidate) return doc // scripts outside Next (a seed) have no cache to talk to
  if (doc._status !== 'published' && previousDoc?._status !== 'published') return doc // never published: no public page
  for (const slug of new Set([doc.slug, previousDoc?.slug])) if (slug) revalidateTag(ogTag('posts', slug), { expire: 0 })
  return doc
}
// the same for `afterDelete` (a deleted post must not leave its cached page behind): revalidateTag(ogTag('posts', doc.slug), { expire: 0 })
// a global that `site()` reads (the business name on every card): revalidateTag(OG_SITE_TAG, { expire: 0 })
```

Use `{ expire: 0 }`, not `'max'`: `'max'` serves the stale page to the next visitor, and the next visitor after a save is
often the crawler. `afterChange` (and `afterOperation`) run inside the operation's transaction, before it commits (Payload 3.94.2: `updateByID` calls
`buildAfterOperation` before `commitTransaction`; `req.transactionID` is set while one is open). A request that re-renders the
page in that window reads the old document and caches it again, with the old `og:image`. For a rarely read page the window is
milliseconds and does not matter. For a hot page, collect the tags of the request and expire them
once the commit is done, from outside Payload: wrap the REST route's handlers in `app/(payload)/api/[...slug]/route.ts` and share the
tags through an `AsyncLocalStorage` (the wrapper cannot see `req`, and a module-level set would mix the tags of overlapping saves).
Every mutating REST method needs the wrapper: `POST`, `PATCH` and `DELETE`. The hook falls back to expiring at once when it runs
outside a wrapper (GraphQL, a job, the Local API, a script), which is inside the transaction, so that window stays open there:
`const tags = new AsyncLocalStorage<Set<string>>()`; in the hook, `const s = tags.getStore(); s ? s.add(t) : revalidateTag(t, { expire: 0 })`
with `t = ogTag('posts', slug)`; and
`export const PATCH = async (r, c) => { const mine = new Set<string>(); const res = await tags.run(mine, () => REST_PATCH(config)(r, c)); for (const t of mine) revalidateTag(t, { expire: 0 }); return res }`
(that wrapper resolves after the commit), the same for `POST` and `DELETE`.

Deleting a document runs no `afterChange`: add an `afterDelete` hook that expires the same tag. Without a tagged read, `revalidatePath('/posts/<slug>')` does the same for one page. The plugin's own
`afterChange` on `siteGlobals` only drops its per-process `site()` cache; it never touches Next's page cache. A vitest suite
has no Next page cache, so the proof is over HTTP: `scripts/probe-dev-server.mjs` (run in CI after the build) edits a post
of the dev app's cached page `/cached/[slug]` and requires the page to advertise a new card URL at once.

## Who counts as an editor

Draft text and draft site data go only to users of the admin user collection (`admin.user`, normally `users`), or of
the auth collections named in the `editors` option. A user of any other auth collection (customers, say) is never
an editor, and `site()` is told which user it is serving (`site({ payload, draft: true, user })`).

## Per-document share card fields

Set `fields: { enabled: true }` on `ogImagePlugin` and each target's collection gets a group `og` with five
fields: `mode`, `headline`, `subtitle`, `label` and `accent`. It is off by default, and with it off the schema is exactly what it
was without the option. The plugin only adds fields: it never adds a collection or a job. Its endpoints are listed under [Endpoints](#endpoints).

```ts
ogImagePlugin({ /* ... */, fields: { enabled: true } }) // the group sits in the sidebar
ogImagePlugin({ /* ... */, fields: { enabled: true, position: 'tab' } }) // a "Share card" tab instead
```

To place the group yourself, call `ogFields()` and leave `fields` off. The group must be named `og` and must sit at
the top level of the document: directly in the collection's `fields`, or inside a row, a collapsible or an unnamed
tab. The plugin reads `doc.og` only. An `og` nested under a named group (such as `meta`), an array or a named tab is
never read, so the plugin warns at start-up and, with `fields` on, still adds the top-level group. A collection that
already has a top-level `og` is not given a second one. If it has its own `og` group with a `mode` field, the
plugin reads that on upgrade: rename yours first if its values differ from `inherit`, `generated`, `custom`, `off`.

| `og.mode`               | What the page advertises                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inherit` (the default) | Exactly what 0.1 did: the editor's image, else `share`, else the generated card.                                                                  |
| `generated`             | The generated card, even when the editor set an eligible image.                                                                                   |
| `custom`                | The editor's image only (`share` is not asked). A generated card if it is not eligible.                                                           |
| `off`                   | No card of its own: the page adds no `og:image`, so a site-wide default image set in the layout still applies. It does not suppress that default. |

A document with no `og` data, or `inherit`, resolves to the same card and the same `?v=` as before: the mode does
not enter the version. The headline and the subtitle reach a target through `overrides`, trimmed and left out
when empty, and they change a card only when its `props` reads them:

```ts
defineTarget({
  // ...
  props: ({ doc, overrides, site }) => ({ title: overrides?.headline ?? doc.title, subtitle: overrides?.subtitle, site: site.name }),
})
```

Because they go through `props`, they are part of the version like any other prop, and a document with a
headline gets its own URL. A target that sets `select` keeps `og` selected without listing it.

`label` (at most 30 characters) and `accent` (`#rgb` or `#rrggbb`) are the two per-document settings of the
[presets](../README.md#zero-config-the-built-in-presets). The preset's card draws a document's `label` instead of the
collection's (`label` in the collection's options, else `labels.plural`), and its `accent` instead of the preset's
on the strip, the badge and the accent pill; a document without them draws what the collection says. The label is
drawn beside the site name only when it fits, as the collection's label is (a long site name leaves room for fewer
characters). The accent shows on the text card only: a photo card draws none, so there it changes the URL and not the picture. They reach
`overrides` as `overrides?.label` and `overrides?.accent` (`#rrggbb`, lowercase; a stored value that is not a hex
colour is left out), so a target of your own wires them the way it wires the headline. The admin refuses an `accent`
that is not a hex colour and saves a `#rgb` one as `#rrggbb`. An accent that contrasts less than 3:1 with the
preset's ground is drawn in the preset's ink, the rule a logo that would vanish on the ground already follows. Both
are part of the version, and a draft value is drawn only in an editor's preview, like every other `og` field.

**Migration.** The new fields are columns. After enabling `fields` (or placing `ogFields()`), each site runs
`payload migrate:create` and ships the migration with the plugin bump; the plugin does not migrate for you. A site
that already has the group runs it again when it takes the version that adds `label` and `accent`: two new text columns.
Postgres limits an enum name to 63 characters; the select's is `enum_<collection>_og_mode`, so for a long collection
slug set `dbName` on the `mode` field of the group you place (or shorten the slug).

## Live preview in the admin

The `og` group ends with a "Card preview": a picture of the card for the document as it is being edited, redrawn 800 ms
after the last change, with warnings in plain words (a character no font draws, mode Off, a custom image that cannot be
shared or is under 600x315, a card over 300 KB). It is a UI field: no column, no migration.

After adding the plugin (or upgrading), run `payload generate:importmap` so the admin finds the component
(`payload-og-image/client#OgPreviewField`). The component needs `@payloadcms/ui`, an optional peer at the version of your
`payload`.

The preview asks `POST /api/payload-og-image/preview` (added whenever a target collection carries the `og` group,
whether by the `fields` option or by hand). Its rules:

- a signed-in user of an editor collection (the admin user collection, or `editors`), else 401 or 403;
- the collection must be one of your targets, else 404: the endpoint cannot draw any other;
- with an `id`, the document must be readable by that user as a draft (`overrideAccess: false`), else 403; without an
  `id`, the collection's `access.create` must pass;
- only then is the editor's unsaved form merged over the saved draft. Anything in the form that looks like an upload
  (it has a `filename`, or a `url` with a `mimeType`, or a `url` and an `id` with a size or date field) is reduced to its plain id or dropped; the known upload fields are
  read again with the user's own access, never taken from the request. The body is capped at 256 KB even without a length;
- the card is drawn through the render gate and returned as a PNG (a JPEG or WebP for such a card) with `Cache-Control: no-store`. It never touches the
  memo or the store. A full gate answers 503 with `Retry-After`.

The picture is always the card `generated` would draw, whatever the mode, so an editor sees what Off or Custom would fall
back to. The warnings travel in the `x-og-warnings` header (ASCII JSON).

### Force new image

The group holds a hidden number `og.nonce` (default 0), changed by the preview's "Force new image" button, which adds 1.
It is part of the card's version, so a new value is a new card URL: LinkedIn, Facebook and Telegram fetch the card again.
A nonce of 0 (or none) is exactly the 0.1 version, so no existing URL changes. The field is a column: run
`payload migrate:create` after upgrading, as for the rest of the group.

The button is disabled where a new nonce cannot change the page's card URL, with a one-line reason: mode Off (no card at
all), and a page that shares an image (the editor's, or one the target offers) instead of a generated card. The nonce is
saved with the document, so the new address reaches the public page only when the document is published.

A new card URL is seen only when a platform reads the page again. Anything already shared keeps the old card until the
platform re-fetches it: paste the page URL into the LinkedIn Post Inspector or the Facebook Sharing Debugger to make it
scrape again (see [crawlers](crawlers.md)).

## Endpoints

The plugin adds up to two endpoints to your Payload config, after your own, and none when `disabled` is true:

- `GET /api/payload-og-image/stats`: always.
- `POST /api/payload-og-image/preview`: only when a target collection carries the top-level `og` group, whether by the
  `fields` option or by hand.

It adds no collection, job or hook other than the `afterChange` hook on `siteGlobals`.

## Stats

`GET /api/payload-og-image/stats` (always registered, unless `disabled`) tells an admin how the plugin is running:
`{ counters, gate: { active, waiting }, memo: { size, bytes }, store: { kind, enabled, dir? } }`. `counters` has one number
per event name (`render`, `hit_memo`, `shed`, ...), counted in this process since it started; `dir` is the disk store's
folder and is given only for a disk store. Only a user of the admin user collection whose collection's `access.admin`
passes gets an answer; anyone else, an anonymous request included, gets 403. `access.admin` must return exactly `true`: a
truthy value or an error is a refusal. A collection with no `access.admin` at all (the stock `users` on Payload 3) lets in every user of the admin collection, as Payload's own admin check does. For a disk store, `dir` (an absolute path on your server) is shown
to every admin who may read the answer. The answer is `no-store` and holds nothing else
(no config value, key or file name).

## Related documents

The plugin reads your document at depth 0, whatever `defaultPopulate` or `select` say: a relation arrives as its bare
id, so a draft-only related document can never leak into a published card. Two things are loaded for you, each by id and
with the visitor's access: the hero upload and the upload fields the document carries. Anything else a card draws comes
through `related(collection, id)` in `props`:

```ts
props: async ({ doc, site, related }) => {
  const author = await related('authors', doc.author)
  return { title: doc.title, byline: author?.name ?? '', site: site.name }
},
```

`related` is published-only and access-respecting (it is `null` for a missing, unpublished or forbidden document, and it rejects when the read fails: let that rejection propagate, see [templates](templates.md#related-documents-in-props)); an
editor previewing a draft also gets the draft of a related document. `Target.depth` is gone: there is nothing to tune.
Say which upload collection a hero lives in with `heroCollection` on the target; a hero file is read only inside that
collection's folder. A transparent hero keeps its transparency, so the card shows through it exactly as it would through a direct `<img>`; set
`heroBackground` (`#rgb` or `#rrggbb`; names and alpha forms are refused at start-up) to flatten it onto that colour. It is part of the version of a card with a hero, so changing it gives new URLs. Before 0.5.0 a transparent hero was always flattened, onto white by default; a card whose hero has a see-through pixel and whose site sets no `heroBackground` gets a new URL once. The card's URL needs to know whether the hero has a see-through pixel, so the first request in a process reads the hero file once (by its bytes, whatever its stored mimeType says) and remembers the answer per upload. With `palette.hero: false` the pixels of a hero match a direct `<img>` when the template's `heroBox` is the image's own size (the default palette re-encodes the hero and moves pixels by a level); at any other size the image is scaled twice (once to the box, once when drawn), and the edge pixels differ by a few levels. Remote heroes (`allowedImageHosts`) are fetched over https on the default port with a dedicated
agent (never an environment proxy), from a vetted public address only (IANA special-purpose ranges are refused), with no
redirect.

### A hero that is a bare id

A single upload field is read for you, so `hero: ({ doc }) => doc.heroImage` receives the upload. A `hasMany` upload field is
not populated (the document is read at depth 0), so `doc.photos` is a list of bare ids. Whatever the resolver returns, only its
id counts: the card's hero is always read again by that id with the visitor's access (published only; the editor's draft view in
a preview) from `heroCollection`, or from the site's only upload collection, exactly as a named image is. An upload object
from a custom field, or one a resolver built by hand, is therefore never drawn as it is, and an upload the public may not read
(draft-only, private, deleted) is no hero. `hero: ({ doc }) => doc.photos?.[0]` draws the first photo. With more than one upload
collection and no `heroCollection`, the id cannot be placed, and the card has no hero: name the collection. The one exception is the
upload object the plugin itself filled in from a single upload field: it is read again from the collection of that field. A remote
hero (a resolver returning an absolute URL on an `allowedImageHosts` host) is drawn only when its id names an upload record the public may
read: a hero with no readable record is not drawn. Before 0.10.0 such an object was drawn as given; give it a backing upload record (the
cloud-storage plugins do) or return the id.

The upload fields of a document are filled in with the same published-only, access-respecting read (`related()`'s), so a draft-only
upload never reaches `hero`, `share` or the editor's share-image selection. A preset collection reads only the upload fields its
card draws: a collection set to `preset: 'text'` reads no hero record at all.

Every upload a card draws is read through one reader per request: the document's upload fields, the hero and the named images are
verified together, in one `id in` find per upload collection, and an upload named twice (the hero, and the field it sits in) is read
once. A hand-written target can list the upload fields it draws in `uploadFields` (dotted paths; the collection of each comes from its
`relationTo`): only those are read, and every other upload field arrives in `doc` as its bare id. Without it, every single-valued
upload field is read, as before. An upload object that was filled in from a field keeps the collection of that field, so returning it
from `hero` or `images` needs no `heroCollection`.

Upgrade effect (0.8.0): a resolver that returned a bare id from a `hasMany` field used to draw no hero, and now draws it when the
id resolves, so those cards get a new `v` once (the hero is part of the version). `Target.hero` may return an `ImageRef`
(an id, or `{ id }`) as well as an upload. `heroCollection` and every `imageCollections` value must be an upload collection
of the config, or the plugin refuses to start, naming it.

## Zero-config presets

The plugin serves every public page on its own. It expands the preset side of its options into ordinary targets before anything validates (as `variants` do), so resolve, the
handler and the store know nothing about presets. With presets, `site`, `fonts`, `stacks`, `templates`, `targets` and `store` are optional, and what you give is used as it is: a `site`, your own `fonts` and `stacks`, a `store`, a target of the same name or a template with a preset's id is never replaced by a default. `targets` without `collections` turns discovery off. With no `store` the cards live in memory and are drawn again after every restart: set `store: { dir }` in production.

**Discovery.** With neither `collections` nor `targets`, every collection is covered that is not an upload or an auth collection, whose `access.read` answers an anonymous
request (called with `{ req: { user: null } }` when the config is built) with `true` or a `Where`, and that has a title field the public may read. A collection with no `access.read`
(Payload's default needs a login), one whose function throws, returns a Promise or `false`, or has no usable title, is skipped; one start-up line names every skipped collection and the reason.
The per-request reads (published only, the visitor's access) stay the exposure guard. `exclude` opts collections out (an unknown name is a start-up error); `collections` as an object of options by slug
customises (and adds) entries on top of discovery; `collections` as a list is exactly those collections; a target of the same name wins (precedence on overlaps: an explicit target, then `exclude`, then `collections`; none of them is an error). A skip line tells apart a function that cannot be evaluated when the config is built (it threw with a stub request, or is async) from one that denies an anonymous request.

| Option of a collection | Default                                                                                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preset`               | `auto`: photo for a document with a hero of at least 800 x 420 (a raster upload with a file), text otherwise; or `text`/`photo`                     |
| `title`                | `admin.useAsTitle`, then `title`, then `name`: a scalar text field the public may read                                                              |
| `hero`                 | the first single upload field named `hero`, `heroImage`, `image`, `cover`, `coverImage`, `featuredImage`; else `meta.image`; `false`: never a photo |
| `label`                | `labels.plural`, else the capitalised slug                                                                                                          |
| `subtitle`             | none; a text or textarea field path. Drawn whole or not at all                                                                                      |
| `byline`               | none; a text field path drawn before the domain in the foot of the text card (`author · domain`)                                                    |
| `path`                 | `/og/:kind/:slug/card.:ext` (`:id` when there is no readable `slug` field); must end in `.:ext`                                                     |

**What may be drawn.** A detected field must be a scalar the public may read: not `hidden`, `admin.hidden` or `admin.disabled`, not under such a group, not named `_...`, no `hasMany`, and an
`access.read` on it (checked with an anonymous request when the config is built) must answer `true`. An explicit path that fails the rule is a start-up error naming why.

With no `serverURL` anywhere, a preset install boots with `http://localhost:3000` as the card origin and one start-up line (the origin is never read from a request). A classic install still needs it. The preset templates' revision is `2`: a design change is a revision bump.

Plugin options on this path: `siteName` (default the `serverURL` host without `www.`), `logoCollection` (the upload collection `site().logo`, `site().partnerLogo` and `site().brandArt` are read from; default the only upload collection),
`artOpacity` (0 to 1; the logo on the right of the text card, default 0.35). A collection with `meta.image` (plugin-seo) makes that target honour it as the editor's share image (unless the plugin's own `seoImage` is set, which it then follows); the editor's
image is never inferred for any other target, and is never the hero itself. `og.mode` works as before: `off` gives no card, `custom` and `inherit` prefer the editor's image, `generated` always draws a preset.

**One route, two formats.** `:ext` is the extension of the card's format: the target's `format`, else the template's (`Template.format`: the photo preset is `jpeg`, the text preset `png`), else the plugin's. The route
serves a card only under its own file name, read from the request **pathname** (never a route param, which a static `card.png` route does not have). On a route with a parameter other than `kind`,
`slug` and `id` (the `[file]` catch-all), that holds for every card, a classic PNG included: `card.jpg` for it is a 404. A fixed route keeps its behaviour. A `path` is validated once for every target (a preset's, a
hand-written one, a static card): `:ext` only as the end of the file name, and a fixed path only when every encoding its template can choose is the one it names.

**Versions.** Both presets are templates (`payload-og-image:photo`, `payload-og-image:text`, revision `2`, written `@2`): their spec lives in `src/presets/spec.ts` and enters the version through the template id and revision, so a design change is a revision bump
that moves only preset cards. Prepared images (the contained logo, its tint) are derived from the upload's bytes and the template's shape, so the upload's identity and the revision cover them. A site that does not opt in hashes exactly as before
(`test/compat/golden.spec.ts`). A slot over its limit is normalised away (`Template.normalize`) before the version is taken.

**Fonts.** Inter 400 and 700, each in latin, latin-ext and cyrillic (families `Inter`, `Inter Ext`, `Inter Cyrillic`, stack `default`), are registered only when
the site gives neither `fonts` nor `stacks`. The licence is `fonts/OFL.txt`. The faces are read from an embedded copy of `fonts/*.woff`
(`scripts/fetch-fonts.mjs` writes both from a pinned `@fontsource/inter`), never from a file path, because a bundled `import.meta.url` is not a file URL inside Next.
A site with fonts of its own draws the presets with its own `default` stack. Text is measured with the weight and the family selection it is drawn with: given a weight, the face is the one satori picks (CSS Fonts 4 weight matching: the weight itself; 400 and 500 each other next; below 400 lighter first, above 500 heavier first), and a family must draw the whole run in that face to be chosen. A site whose faces of one family differ in the characters they draw, or whose weights match differently from "nearest", has the rule's version (`FONT_MATCH_RULE`) in its fonts digest, so its card URLs moved once with this rule; other sites' URLs did not.

**Safe zone.** Text, a logo and a pill stay inside the `ZONE` of `src/presets/spec.ts`; the numbers, the crops they answer to and the reasons are in [share-image-spec](share-image-spec.md#2-safe-zones).
Only the photo, the scrims, the logo on the right, the brand art and the accent strip bleed. `textLayout` and `photoLayout` are pure functions of the props and `ctx`, so the zone is tested without pixels.

**Logos.** `site().logo` is trimmed of its transparent (or uniform) margin and contained, never cropped: at most 220 x 44 in the head of the text card, 150 x 36 at the end of the photo card's fact row. A logo wider than 1.5:1 stands alone (no site name beside it, no logo on the right).
`partnerLogo` follows after a 16 px gap (at most 160 x 44, or 120 x 36). A logo whose opaque pixels mostly contrast under 3:1 with the dark ground (a black wordmark) is drawn in the ink (white on the photo card). `ImageShape` (`Template.imageShapes`) is the generic
form of this: `fit`, `trim`, `contrast`, `aspect`. An SVG logo is read: the file is parsed as XML (namespace-aware, no DTD or entity beyond the five predefined) and a new document is
written from an allowlist of elements and attributes a logo needs (shapes, paths, groups, gradients, clip paths, masks, `use`); `<style>` and
`style=` are reduced to presentation properties, every reference must be a `#id` that exists, and text, filters, patterns, markers and
images are not drawn. A file that tries to leave the document (a link, a `url()`, an `<image>`, an entity), loops or multiplies itself
(a `use` cycle, an expansion past 50,000 elements), or exceeds a bound (1 MiB, depth 32, 256 stops, numbers past 1,000,000, more than 8
nested groups with opacity below 1, a mask or a clip path) is refused. The rebuilt document is drawn by resvg (WebAssembly: no file system, no network, no fonts) in a worker thread with a 3 s timeout,
one at a time (a render that would wait more than 2 s behind another gives up), at most 1 million pixels in both dimensions together and an
aspect of at most 32:1. A worker's limits do not cap WebAssembly memory, and resvg sizes its layers to the drawn content, so the hard bound is
at the source: the module's memory section is rewritten with a maximum of 2048 pages (128 MiB) before it is compiled, and a drawing that needs
more fails in milliseconds (a few kilobytes of nested `svg` or `symbol` reached over 1 GiB without it). The parser and the renderer load the
first time an SVG is seen; one raster per upload version (16 entries) serves every card and the see-through probe, however many ask at once.
A refused or failed SVG draws the no-logo card, never a failed card and never a fetch, and says why in a `svg_rejected` event (`detail.reason`:
`refused`, `busy`, `timeout`, `memory` or `worker-error`). A refusal and a memory limit are properties of the file and are remembered; a timeout is remembered for 10 minutes, so a slow or hostile logo cannot hold the single render slot on every request, and the card drawn without it that time is served for five minutes and never stored; `busy` and `worker-error` are not remembered (`src/render/svg.ts`, `src/render/hero.ts`).

**The text card** (dark ground `#121416`, ink `#EEF0F2`, muted `#A3A9B0`, accent `#8FB4FF`): the left column holds the head lockup (logo, partner, site name, a hairline, the label), the title, the sub line and the foot (`author · domain`, where the author is the `byline` prop, and the domain has no `www.`);
the right holds the uploaded `brandArt`, else the site's logo, whole, trimmed and contained in 400 x 400 at (736, 115), at `artOpacity`; it is faint and sits behind the title, so the title column stays 900 px and a short title keeps its large rungs (84 px on two lines for a 42-character title). Uploaded `brandArt` is opaque: it takes the right of the card (464 px) and the column narrows to 640. With neither, or when the logo is no mark (a trimmed aspect outside 0.67 to 1.5), the right side is empty.
The title ladder beside art (96 px down to 48 px, four lines) has no ellipsis: a title that does not fit whole drops the art and is fitted on the plain ladder (down to 44 px, six lines), where the ellipsis is the last resort. An 8 px accent strip at 0.55 opacity runs along the bottom.
**The photo card** covers the hero (truecolour: a palette PNG shows as a cross-hatch on a smooth sky) at its focal point, with a bottom scrim over the title (0 at 140 px above the title's top, 0.55 at the title, 0.82 at the bottom edge), a white bottom-anchored title and a fact row ending in one brand lockup (logo, partner logo, name; the name drops first, the logo never).
A photograph that cannot be prepared draws the text layout in the same template, as any downgrade.

## Several images per card

`Target.images` names lists of uploads besides the hero, for a template that draws a stack of photos, a logo or a row of
thumbnails:

```ts
const target = defineTarget({
  path: '/og/:kind/:slug/card.png',
  template: 'gallery',
  props: ({ doc }) => ({ title: doc.title }),
  images: ({ doc }) => ({ stack: doc.photos, logo: doc.brandLogo }), // a list, one upload, or nothing, per name
  imageCollections: { logo: 'logos' }, // optional: the upload collection of a name; default heroCollection, else the only upload collection
})
const gallery = defineTemplate({
  id: 'gallery',
  revision: '1',
  imageBoxes: { stack: { width: 220, height: 140 }, logo: { width: 120, height: 48 } }, // every name the target gives
  render: (p, ctx) => /* ctx.images.stack: a readonly string[] of data URLs, in the order given, or undefined; ctx.images.logo likewise */,
})
```

- Each entry is reduced to an id (`7`, `'7'` or `{ id: 7 }`) and read again with the visitor's access, so an object the
  document carries is never trusted and an upload the public may not read is left out of a public card. An editor
  previewing a draft reads with their own access. A file is read only from its collection's own folder.
- Each image is cut to its box in `imageBoxes` around its focal point and handed over as a data URL in `ctx.images[name]`,
  in the order given. A name the template does not declare, a name that is not a plain word (`[A-Za-z][A-Za-z0-9_-]*`, at
  most 32 characters), or a name with no collection to read from (several upload collections, none named) is a site bug and
  throws when the card is resolved. A missing or forbidden upload is not: it is left out.
- A size variant shares its target's `images`, so the variant's template declares the same names in `imageBoxes`.
- `ctx.images` is typed `ImageLists`: every key is a `readonly string[]` or `undefined`, including names such as `constructor`.
  Code that builds a `TemplateContext` itself (a test, a custom renderer) must supply `images` (`{}` when there are none).
- At most 8 images in all, across every name, in the order given; the rest are left out.
- They are never flattened: a transparent logo stays transparent whatever `heroBackground` is. `palette.hero` applies to
  them as it does to the hero.
- Version: the uploads that resolved (collection, id and `updatedAt`, by name) are part of the card's version, so replacing
  a file through Payload or an editor's choice gives a new URL. Overwriting a file's bytes in place without changing
  `updatedAt` (outside Payload) is not seen by the version, as for the hero.
- `ctx.images` has its names in one canonical order (sorted), the order the version uses, whatever order the target listed
  them in; a list with nothing left is absent (`ctx.images.stack ?? []`). The budget of 8 is spent in the order the target
  listed them. A name is read from the collection you configure; an object whose origin is another collection contributes only its id. A card with no named image hashes exactly as before this option existed.
- An upload that resolved but whose file cannot be prepared is left out of its list, and the card is served for five minutes
  and never stored, like a card whose hero failed.

## Card and hero encoding

By default the renderer keeps the smaller of the truecolour PNG and a palette re-encoding of it (`palette.card`), and a hero is
cut to a palette PNG before it is drawn (`palette.hero`). A palette PNG is a fraction of the size for flat cards, but it
moves pixels: a flat field can shift by a level, and photographs and gradients in a hero band. A site that must keep its pixels, or
migrates cards that were drawn without a palette, turns either off:

```ts
ogImagePlugin({
  // ...
  palette: { card: false, hero: false }, // truecolour for both; each is `false` or a colour count from 2 to 256
})
```

Unset keeps today's behaviour exactly for PNG cards: no existing card URL or bytes change. A JPEG or WebP card is re-encoded lossy anyway, so
there an unset `palette.hero` means truecolour (a 256-colour cut would only add banding); set `hero` to a number to cut it anyway. Cards
of those formats moved to new URLs once when this default changed. A value other than the default is part of
the card version (`card` for every card, `hero` for a card with a hero), so flipping it gives new URLs and never serves
a stored card of the other encoding. A number is a ceiling: the encoder rounds it up to 2, 4, 16 or 256 colours, so
17 to 256 all give the 256-colour palette (the default `card` of 128 and a `hero` of 256 are the same bytes at the sizes below).
The test kit draws with the same setting, so `sizeBudget` measures what you serve.

Size, measured with sharp 0.35.5 on 1200x630 cards (Inter 72px text on a dark ground; the hero is a 460x630 noisy photographic
gradient). Your numbers depend on the artwork; measure a real card with `ogKit(rt).sizeBudget`.

| Card              | `card` / `hero`      |   Bytes |
| ----------------- | -------------------- | ------: |
| Flat, no hero     | `false`              |  34,741 |
| Flat, no hero     | default              |  11,768 |
| Flat, no hero     | `card: 16`           |   8,630 |
| Photographic hero | `false` / `false`    | 657,266 |
| Photographic hero | `false` / default    | 196,629 |
| Photographic hero | default / `false`    | 157,810 |
| Photographic hero | default / default    | 141,182 |
| Photographic hero | `card: 16` / default |  62,960 |

A flat card is about three times larger without the palette, and a card with a photographic hero about 4.7 times larger with both off.

## JPEG and WebP cards

A photo-first card (a full-bleed photograph with a title on a scrim) is the wrong job for PNG: with the default palette the photo and
the scrim posterise and band, and with `palette: { card: false, hero: false }` the truecolour PNG is over a megabyte. Switch the
encoding instead, for every card or for one target (the target wins):

```ts
ogImagePlugin({
  // ...
  format: 'jpeg', // 'png' (default) | 'jpeg' | 'webp'
  jpeg: { quality: 82, chromaSubsampling: '4:2:0' }, // quality 1 to 100, mozjpeg; chroma '4:2:0' or '4:4:4'; the defaults
  webp: { quality: 80 }, // 1 to 100, libwebp; the default
  targets: {
    places: defineTarget({ path: '/og/:kind/:slug/card.jpg', format: 'jpeg', template: 'place', props, hero }),
    posts: defineTarget({ path: '/og/:kind/:slug/card.png', format: 'png', template: 'post', props }), // stays PNG
  },
})
```

Unset keeps today's behaviour exactly: PNG, and no existing card URL or byte changes (the version tests pin it). The format, its quality,
the flatten ground and a `'4:4:4'` chroma are part of the card version (the version's `variant` slot), so switching gives new URLs and never serves a
stored card of the other encoding; settings of a format a card does not use change nothing about it. The same value drives the
`content-type`, `og:image:type`, the store's file name (`<page>-<v>.png`, `.jpg` or `.webp`) and its validation, the memo, the 304 and
HEAD answers, the fallback and downgraded cards, the admin preview, the MCP `og_card` and `og_preview` tools (`mimeType`), the kit and
`og-parity`.

- **Choose JPEG for photo cards; WebP is opt-in.** Every crawler we could check reads JPEG. WebP is documented for X and Discord only; Facebook and
  LinkedIn publish no list of formats and Telegram is reported to drop a WebP preview ([crawlers](crawlers.md#image-formats)). WebP is
  16 to 20 percent smaller at the defaults, on the sample photograph below, which is not worth a missing preview on one platform.
- **Chroma subsampling.** `jpeg: { chromaSubsampling: '4:4:4' }` keeps the colour at full resolution; the default `'4:2:0'` halves it both ways, which
  puts a halo round coloured text (a pill label, a coloured logo face) at chat-preview sizes. It applies to cards (the plugin's `jpeg`, or a target's own), works
  with mozjpeg (a test decodes the output and reads the sampling back), and enters the card version only when it is `'4:4:4'`: a card that does not
  ask for it keeps its URL and its bytes. The [photo set](#photo-set-for-structured-data-and-discover) is always 4:2:0. Measured at quality 86, 1200x630, sharp 0.35.5: a text card
  (white ground, red pill, red logo tile, dark title) is 26,634 bytes at 4:2:0 and 37,621 at 4:4:4 (+41 percent); a photo card (a smooth
  full-bleed colour-gradient raster with a scrim, a pill and the title) is 44,839 and 62,613 (+40 percent). A noisier photograph is larger in both: measure a real card with `ogKit(rt).sizeBudget`.
- **No alpha.** JPEG cannot hold it, and a WebP card is flattened too, because crawlers composite a see-through card onto whatever they like. A pixel the
  template leaves see-through is flattened onto the card's ground: the target's or template's `heroBackground`, else the plugin's, else white.
  A transparent hero is drawn over the template's own background as always, so it shows that background through its see-through pixels, and
  only what the template leaves unpainted becomes the ground. Paint the template's ground explicitly for a JPEG or WebP card.
- **The path should name the format.** A target's `path` is the site's. A card path ending in `.png` with a JPEG or WebP card (or `.jpg` with a PNG) is
  **refused**: `defineTarget` throws for a target that sets `format`, and `ogImagePlugin` throws at start-up for the effective format, naming the path.
  A path with no image extension (`/og/:kind/:slug/card`) is accepted: crawlers go by `content-type`. The route file's folder name follows the path
  (`card.jpg/route.ts`).
- **Stored files.** A JPEG or WebP has no checksum, so a stored one is checked twice: the container structure (JPEG: markers, tables, scan header, EOI as the last two
  bytes; WebP: the RIFF size equals the file, every chunk in bounds, the VP8 start code) and then a full decode that fails on any warning. A torn, truncated
  or foreign file is a miss and is deleted, as for a PNG. A bit flipped inside a scan that still decodes cleanly cannot be told from a different picture; the PNG's per-chunk
  CRC has no equivalent.
- `templatesRender` in the kit draws each template as a PNG whatever the target's format: it checks the drawing, not the encoding.

Size, measured with sharp 0.35.5 (mozjpeg, libwebp effort 4) on a 1200x630 full-bleed landscape photograph with a 72px Inter title on a
bottom scrim (a smooth aerial photograph; a noisier one costs more in every format), and on a flat card (the same title on a dark ground).
The photograph is drawn as a truecolour PNG hero except where noted. Your numbers depend on the artwork; measure a real card with `ogKit(rt).sizeBudget`.

| Card                                    |       Photograph |   Flat |
| --------------------------------------- | ---------------: | -----: |
| PNG, default card palette (128 colours) | 282,588 (banded) | 12,225 |
| PNG, truecolour (`card: false`)         |        1,264,782 | 36,456 |
| JPEG quality 70                         |           55,648 | 15,802 |
| JPEG quality 82 (default)               |           79,893 | 19,790 |
| JPEG quality 90                         |          116,338 | 27,268 |
| WebP quality 70                         |           47,108 |  9,814 |
| WebP quality 80 (default)               |           63,832 | 11,178 |
| WebP quality 90                         |          112,864 | 14,172 |

With the default 256-colour palette hero the photograph card is 314,353 bytes as a palette PNG, 541,422 as a truecolour PNG and 82,059 as a
JPEG at quality 82. The photographic card at the JPEG default is a quarter of the palette PNG and keeps the photo's colour; a flat card
stays smallest as a palette PNG, so keep flat templates on PNG. The extra encode time per card, on the first draw only: about 35 ms for JPEG
and 55 ms for WebP on photographs (the PNG draw is 50 to 210 ms). Quality 82 and 80 are the lowest levels at which the title's edges show no ringing and
no colour bleed in a 2x crop of this card, and both stay under 100 KB, far inside the few hundred KB crawlers tolerate.

## Where the cards live

`store: { dir }` must be an absolute path to a volume that only the app writes, with room for the cap
(default 2000 files, 100 MiB). In Docker, mount a named volume there and keep the folder out of the build
context (`.dockerignore`: the same path). Without a writable volume the store switches itself off with one
`store_disabled` event and cards stay in memory only. [operations](operations.md) has the runbook.

`store: { memory: true }` keeps cards in memory only (tests, serverless).

The plugin targets the Node.js runtime: it draws with `sharp` and `fontkit` and its disk store uses `node:fs`. The edge
runtime is not supported. A serverless platform (no volume that outlives an instance) needs `store: { memory: true }`, so
every cold instance draws its cards again; that setup is untested.

## Drawing off the main thread

One card is a single uninterrupted stretch of satori and resvg work, up to seconds for a card with several shadows. The
default renderer (`nextOgRenderer`) therefore draws in a worker thread, so the rest of the app keeps answering. The worker
starts at the first draw, is reused, draws one card at a time (others queue) and never keeps a process alive. A draw that
has not answered in 60 s, or whose worker dies, fails that card; the next one starts a new worker. The card bytes are the
same as an in-thread draw, so no card URL changes.

The template's function components are still called on the main thread; only their output is sent. The draw stays on the
main thread, with one `render_error` event per process saying why, when:

- the worker cannot start (no worker support, or the renderer cannot be found from the bundle or the working directory);
- the element holds something a worker cannot receive: a function in a prop, a `memo`, `lazy` or class component, or a
  class instance (a `Buffer` as an image `src`: pass a `data:` URL).

## Crawlers

Link-preview crawlers need an absolute https image URL, no redirect, a 1200x630 image, and `Allow` for the
card path in `robots.txt`. They send HEAD first, so the card route answers HEAD. See
[crawlers](crawlers.md).

```txt
# robots.txt: the card path is the `path` of your targets (`/og/:kind/:slug/card.png` in the examples)
User-agent: *
Allow: /og/
```

Do not `Disallow` it: the crawler fetches the image as its own URL, whatever the page allows.

## HEAD for Payload REST

Payload's REST router looks endpoints up by method, so a HEAD to `/api/media/file/...` answers 404 and
LinkedIn drops an editor-chosen image. In the generated `app/(payload)/api/[...slug]/route.ts`:

```ts
import { withHead } from 'payload-og-image/next'

export const HEAD = withHead(GET)
```

`withHead` is a stopgap: remove it when Payload REST answers HEAD for GET endpoints. Do not use it on the card
route, where `HEAD = GET` is enough. `ogKit(rt).restHeadParity({ module, url })` checks it: it calls your REST route
module with a GET and a HEAD for an upload that exists (`url`, absolute, under `/api` unless you pass `apiRoute`) and
fails when the HEAD answers another status or other headers than the GET. A module with no `HEAD` export is called as Next
calls it, with the GET and the request's method set to HEAD, which is the case Payload answers 404.

## Testing your site

`payload-og-image/testing` exports `installTestRuntime` and `ogKit`. The kit calls your real page, metadata and
route modules and checks the failures this plugin exists to prevent: a draft cached, a stale version served as
immutable, a client-chosen version stored, a HEAD that is not GET's twin, a card route whose path no config
declares, a template that draws something the URL does not cover. The test runtime runs the production draft logic over an in-memory drafts collection, so give `draftNeverCached` a
document that exists only as a draft (`draftOnly`): the public and a draft-mode visitor without an editor must get a 404,
and an editor's credential (a user of the first editor collection) the draft. `routesMatchPaths` reads your route files
and counts one only when the `GET` it exports is the one `createOgRoute()` returned, resolved through the file's own
declarations; a mention in a comment or a string, a name shadowed in a helper, a `GET` re-exported from another module or
built from a compound expression does not count. It parses with the TypeScript compiler API (syntax only, no type
checking), so `payload-og-image/testing` has an optional peer: `typescript` 5, 6 or 7, but TypeScript 7 has no in-process
API, so on it the compiler comes from `@typescript/typescript6`, which the plugin falls back to. The project's own
packages are looked up first (from the working directory the tests run in), then the plugin's, so a linked or
workspace-symlinked copy of the plugin still finds yours. Without a compiler it throws and says what to install; the other entries
never load the compiler. Limits of the reading: a name declared twice at the top level is never credited; a `GET` that is
`let` and reassigned later is not modelled (declare it `const`); `import * as og from 'payload-og-image/next'` with
`og.createOgRoute(...)` is understood, and `export * from` is not followed. `everyRouteHasOwnCard` requires an `https` image URL for every image in the `og:image` and
`twitter:image` lists, as the crawlers document it; pass `allowHttpImages: true` for a site that is only ever served on plain HTTP, such as a local dev server. See [`dev/tests/og.spec.ts`](https://github.com/anatolykoptev/payload-og-image/blob/main/dev/tests/og.spec.ts).

**Give a kit spec a timeout.** vitest stops a test after 5 s, and a kit call that renders many cards can outlast that on a
loaded runner: `queueSheds` sends the gate, the queue and three more cold requests (55 with the defaults) through your
real route and waits for all of them. The kit itself adds almost nothing (about 10 ms against the stub renderer); the time
is your site's cold requests, and a call that is still waiting after 10 s fails with a message naming what it waited for.
Set the limit on the `describe` that holds the kit calls, and copy this line:

```ts
describe('og kit', { timeout: 60_000 }, () => {
  // installTestRuntime(...) and the ogKit(rt) calls
})
```

`sizeBudget` and `templatesRender` also draw real cards, so the same limit applies to them.

`ogKit(rt).glyphCoverage({ samples })` checks every stack against every sample. A stack that is not meant to draw them all (a
Latin-only mono face against a Cyrillic sample) takes its own list: `glyphCoverage({ samples, stacks: { mono: ['Plain text'] } })`
checks `mono` against that list and the others against `samples`; a stack name that is not configured is an error, and with
every stack named `samples` can be left out.

`installTestRuntime(options, docs, { uploads })` models the site's upload collections by slug and id (`{ media: { 7: { ... } } }`; an entry with `_status: 'draft'` is a draft-only upload) for documents that hold bare ids, or uploads that differ by collection; without it the stand-in uploads inside the documents are used.

The test runtime's heroes are small stand-in images, always opaque. `installTestRuntime(options, docs, { heroDir })` prepares a
hero whose `filename` is a file in that folder with the production loader (the same cut, `heroBackground` and `palette.hero`),
so a real icon is drawn, and tested, as it will be; and `{ transparentHero: (hero) => boolean }` declares stand-ins
transparent, to see the URL a transparent hero gets.

`ogKit(rt).templatesRender({ props })` draws every registered template once with the real renderer, from the props
you give for its id (`{ [templateId]: props }`), and fails naming a template that cannot be drawn or does not give a PNG (whatever the target's `format`)
of its size: a `div` with several children and no `display: flex` is caught in CI, not by the first crawler. The plugin
checks at start-up that the fonts parse and draw the required sample and that the store opens (an error outside production, a
`render_error` event in production). It draws no card then and loads neither `sharp` nor `next/og`: the renderer is first used by
the first real render, and a renderer that cannot draw is reported there as a `render_error` and served as the degraded fallback.

### Specs that boot Payload

- **The plugin boots under jsdom; drawing needs Node.** The start-up check draws nothing, so `onInit` runs in a `jsdom` environment.
  `next/og` and `sharp` accept bytes only from the Node realm (jsdom replaces the global `Uint8Array`), so a spec that draws a card
  belongs in a Node environment (`// @vitest-environment node`, or `environment: 'node'` in a vitest project for them). jsdom also replaces
  the global `URL`, so `new URL('...', import.meta.url)` resolves to `http://localhost/...` and a font loader built on it tries to
  fetch: read fonts from a path (below).
- **Inline the plugin when you mock `next/headers.js`.** `vi.mock('next/headers.js', ...)` only reaches modules that vite
  processes, and vitest leaves a dependency in `node_modules` to Node. Inline the package so the mock applies to it:
  `test: { server: { deps: { inline: ['payload-og-image'] } } }`.
- **Do not build font paths with `new URL('...', import.meta.url)`.** Under vite and Next (and any jsdom or other web
  transform) that URL is rewritten to an asset URL or a path, not a `file:` URL, and `readFile` on it fails. Read from a folder
  relative to the project root instead, which is `process.cwd()` under vitest, `next dev` and `next build`:

  ```ts
  import { readFile } from 'node:fs/promises'
  import path from 'node:path'

  // fonts live in ./assets/fonts in the repository
  export const fontFile = (name: string) => () => readFile(path.join(process.cwd(), 'assets/fonts', name))
  // fonts: [{ family: 'Inter', weight: 800, data: fontFile('inter-800.woff') }]
  ```

  A standalone build (`output: 'standalone'`) runs from `.next/standalone`, which holds only the files Next traced: list the
  folder in `next.config` (`outputFileTracingIncludes: { '/**': ['./assets/fonts/**'] }`) so the fonts are copied. The dev app
  in this repository reads its fonts this way (`dev/src/og/options.ts`) and `scripts/probe-dev-server.mjs` serves it with `next start`.

`og-parity --old <dir> --new <dir>` compares two directories of rendered cards (`<card>.png`, `.jpg` or `.webp`, plus
`<card>.layout.json`) pixel for pixel, for a migration that must not change a card. Both formats are decoded; a JPEG or WebP is compared on its decoded pixels (exact for the same encoder and quality), and a card that is one format on one side and another on the other is reported (`format png vs jpeg`), not compared.

## MCP tools

A site that already runs `@payloadcms/plugin-mcp` can let an agent look at its cards. `payload-og-image/mcp` returns tool
definitions in the plugin's own custom-tool shape; it builds no server and imports nothing from the plugin. One line of wiring,
by the plugin's major (the two have different custom-tool APIs):

```ts
// @payloadcms/plugin-mcp 3 (Payload 3): an array under `mcp.tools`; this entry imports zod
import { ogImageMcpTools } from 'payload-og-image/mcp/v3'
mcpPlugin({ /* collections, globals... */ mcp: { tools: [...ogImageMcpTools({ describedBy: 'meta.description' })] } })

// @payloadcms/plugin-mcp 4 (Payload 4): a map under the top-level `tools`; this entry needs no zod
import { ogImageMcpToolMap } from 'payload-og-image/mcp'
mcpPlugin({ /* collections, globals... */ tools: { ...ogImageMcpToolMap({ describedBy: 'meta.description' }) } })
```

The same implementation serves both. `payload-og-image/mcp/v3` imports `zod` (`^3.25.50`, the version plugin 3 uses) statically, so a
bundler and Next's file tracer (`output: 'standalone'`) include it; it is an optional peer, so add it to your own dependencies. `payload-og-image/mcp` (the Payload 4 map, JSON Schema
inputs) imports no zod at all. On Payload 4 the tools are available to a signed-in MCP user, as the plugin's own
default is; pass `access: ({ req }) => ...` to narrow it. On Payload 3 each tool is enabled per API key in the admin.

They change nothing in your content, and read what the card
route reads: published documents only, as the public, never a draft and never an editor, whatever the key's user may see. The one
write is `og_preview` storing a card the route would have stored, under its versioned key. Calls share a small queue of their own
(two at a time, two waiting); a busier moment answers `busy`, and any failure answers a fixed sentence while the detail goes to the server's log.

- `og_card`: for a page, the card URL with its version, which target or static card, whether it is stored (a store lookup, nothing
  is drawn) and its size, the hero (whether it is transparent, the ground it is flattened onto, whether its file can be read), and
  why there is no card or why it is not stored. Give `target` with `id` or `slug`, a `static` key, or a `path`: a card route path or
  URL, or a page path when the site maps pages with the `locate` option (`(pathname) => ({ target, slug })`); the plugin knows its
  own card paths only.
- `og_audit`: with no `scope`, the scopes (each target and `static`) and their document counts; with one, a page of at most 100
  rows with the card URL, stored or not, its size, and, when `describedBy` names a field path, whether the document has a meta
  description (the gap that leaves a share without text). No card is drawn and no stored card is read, only stat'ed; a row's version is
  built from the document, so a hero file is read once per upload (`checkHeroes` also reads every hero to find cards that would be
  drawn without it).
- `og_preview`: the card as an image (`mimeType` is the card's). Its info line keeps `status: 'png'`, which means "an image" (kept for compatibility); `type` carries the media type. A stored card is read from the store; otherwise it is drawn through the route's own admission
  gate and render queue (a full queue answers `shed`, retry later), memoised and stored under its versioned key, exactly as a crawler's
  request would. A card over `maxPreviewBytes` (1.5 MiB) is described, not sent.

`stored` means a file exists under the exact version in the store (a stat; the card is not re-validated).

## Size variants

A target can declare other sizes of the same card. For the schema.org `image` and Discover use the [photo set](#photo-set-for-structured-data-and-discover) instead: Google asks for Article images in three
ratios (16:9, 4:3 and 1:1) **without** a logo or text, and the card has both. The `og:image` stays one wide image.

```ts
posts: defineTarget({
  path: '/og/:kind/:slug/card.png',
  template: 'post', // 1200x630
  props: ({ doc }) => ({ title: doc.title }),
  variants: {
    square: { path: '/og/:kind/:slug/square.png', template: 'post-square' }, // a template with size 1080x1080
    '4x3': { path: '/og/:kind/:slug/4x3.png', template: 'post-4x3' },
  },
})
```

A variant has its own route `path` and `template` (the template sets the size). It shares the target's collection, `props()`, hero,
format and slug field, and is served as a hidden target `posts~square` of kind `posts-square`: the same route, store, version and etag
as any card, and its own URL. Add the route file for its path like the target's own (a route pinned with `createOgRoute({ config, target: 'posts~square' })` serves the hidden target by its name and takes no `:kind`). Names are `[a-z0-9-]+`; a variant whose kind
or target name is already taken is refused at start-up, as is a bad path or an unknown template. `og_audit` and the test kit see the
hidden targets as targets of their own.

A variant always draws its template: an editor's own share image (`seoImage`, `share`, mode `custom`) has one size and is never used for
a variant. It follows the wide image only in `og.mode: off`, which hides every size. The page's wide image is unchanged: it may still be the
editor's image.

`ogImages` from `payload-og-image/next` lists the sizes of a page, the wide image first (`variant: null`; the editor's own image when
there is one), then the variants in declaration order or in the order of `variants: ['square']`:

```ts
const images = await ogImages({ config, target: 'posts', doc }) // [{ url, width, height, variant }, ...]
```

The document is read once for all sizes. A size that would be blank is left out; a size that fails to resolve is left out and, in production, an event (in development and test it throws); a name the target does not declare throws (in production: an event and `[]`). The test kit sees variants as targets, so `routesMatchPaths` wants a route file for each variant path.

## Photo set for structured data and Discover

Google asks for no logo and no text in the schema.org `image` or the Discover image, in three ratios (16:9, 4:3 and 1:1), and wants Discover's large preview at least 1200 px wide.
The branded card is the wrong image for that, so the plugin makes a second, separate set for every page that has a hero: **clean crops of the hero photograph**, and nothing drawn on them (no text, logo,
scrim, border or fill). `og:image` stays the one branded card for messengers, and `ogMetadata` never lists a photo. The rules for the platforms are in the [share image specification](share-image-spec.md#4-what-goes-where).

| Image | Largest size | File             |
| ----- | ------------ | ---------------- |
| 16:9  | 1200×675     | `photo-16x9.jpg` |
| 4:3   | 1200×900     | `photo-4x3.jpg`  |
| 1:1   | 1200×1200    | `photo-1x1.jpg`  |

The sizes, the 1200 px cap and the 600 px floor are one object, `PHOTO_SET` in `src/internal/photo.ts`; the width and height a page advertises come from the function that crops. **Nothing is ever enlarged:** a source narrower than the cap
gives a smaller crop (a 900×600 photograph gives 900×506, 800×600 and 600×600), and a size that would come out under 600 px wide does not exist (no URL, not in the list). A source under 1200 px wide still gives valid Search images but no 16:9 image
for Discover's large preview. No hero, or nothing reaching 600 px, means no set at all: never the card or the logo as a stand-in.

**The crop.** The largest window of the ratio inside the photograph, centred on the upload's Payload focal point (`focalX`, `focalY`; the centre when unset) and clamped to the image, from the upright image (EXIF rotation applied). A portrait photograph
gives a band around the focal point. It is the window the card's own hero uses (`cropWindow` in `src/internal/crop.ts`, one function for both); the photo set only differs in never scaling up. The file is JPEG at the plugin's `jpeg.quality` (mozjpeg, progressive, always 4:2:0: `jpeg.chromaSubsampling` is for cards), in sRGB,
with no metadata: no EXIF, GPS or profile ships. A see-through pixel is flattened onto `heroBackground` (white without one).

**Big originals.** A window that has to shrink is cut by scaling the whole image so the window lands at its output size and then extracting it, so the decoder can shrink while it loads: a phone original costs a fraction of a full decode. The photo set therefore has its own limits, separate from the card hero's (15 MiB, 40 MP, unchanged): **50 MiB, and 120 MP for JPEG, 48 MP for WebP and PNG** (these two decode in full: a 120 MP WebP measured 685 MB and 6.8 s for the three sizes); every other format (GIF, AVIF) keeps the card's limits, because nothing was measured for it. The loader applies the limits from the upload's record when a page lists the set (`canPhoto`) and again, from the file itself, when it cuts, so a page never lists a photo whose URL could only fail: an upload over them has no set, and `og_audit` says so. Measured with sharp 0.35.5 on one Mac, peak resident memory of the whole Node process and time for the three sizes one after another: a 48 MP 22 MB JPEG 170 MB and 0.5 s, a 108 MP JPEG 138 MB and 0.2 s, a 48 MP WebP 345 MB and 0.3 s, a flat 108 MP PNG 210 MB and 0.3 s (a baseline Node process is about 50 MB; the render gate admits two at a time). Your numbers depend on the photograph.

**Which upload.** The hero upload field, read whether or not the card draws it: a 680×470 hero is too small for the photo card and still gives 680×383 and 627×470. It is read like a hero: by id through the request's upload reader, with the visitor's access, so a draft-only upload gives no
set to the public, and an editor previewing sees the draft (never cached, never stored). It must be a raster image (JPEG, PNG, WebP, GIF or AVIF) with a size on record, within the limits above; an SVG never counts, whatever its record says. It is **never the editor's share image**
(`seoImage`, `meta.image`): a collection whose `hero` is `meta.image` (detected or named) gets no set, and neither does one whose `hero` is the same field as the share image. Name the upload yourself with the target's `photo` resolver (default: `hero`;
`photo: false` gives a target no set), or name a different `hero` field on the collection. The set does not depend on the document's `og.mode`, and not on the card (a page that shares an editor's own image as `og:image` still has its photo set).

**Zero config, same route.** Every preset collection with a hero has the set; a hand-written target has it when it names a `hero` (or `photo`). The images are served by the card route beside the card (`/og/posts/a/photo-16x9.jpg?v=...`): the zero-config `[file]` route
answers them with no new route file, through the same memo, store, gate, etag and cache headers as a card (`immutable` for the current version, `no-store` in a preview), and no satori. **A target whose card path is a fixed file (`card.png`) has no set**, because its route would answer 404:
end its path in `card.:ext` and use the `[file]` route. The last segment must be a plain file name with `:ext` (`card.:ext`, `card-v2.:ext`): `/og/:kind/:slug.:ext` has none, because the photo path replaces the whole segment. A page never lists a URL the route cannot serve (one rule, `photosEnabled`, decides both), on the assumption that a `.:ext` path is answered by a route that takes any file name in its folder: a site that serves such a path from fixed route files must add the three `photo-*.jpg` routes or use `[file]`. An upload whose file cannot be read right now (deleted from the disk) is still listed, and its URLs answer 503 until the file is back, never a card in its place.

**Versions.** The URL's `v` is made from the crop spec (ratios, cap, floor, revision), the size, the upload's collection, id and `updatedAt`, its recorded size, its **focal point**, the JPEG quality and the ground. Moving the focal point, replacing the file or changing the quality gives new URLs;
retitling the page changes nothing. If the upload's record disagrees with its file (a stale record, or an EXIF quarter-turn upload whose recorded size is the stored, unrotated one: Payload's `getImageSize` reads the stored size, and whether a rotated copy is written depends on its upload options), the pixels produced differ from the size the page advertised: that image is served
briefly (`max-age=300`, no etag, never stored, a `downgraded` event) rather than immutable. The three sizes are stored under a page id each, so they do not evict one another; they count against the store's file and byte caps with the cards (three JPEGs of at most 1200 px per page, sized by the photograph: check your store's headroom).

### JSON-LD and robots

```tsx
import { ogMetadata, ogPhotoImages, ogPrimaryImageOfPage, withLargeImagePreview } from 'payload-og-image/next'

// generateMetadata: og:image stays the one card; robots keeps the page's own rules and adds max-image-preview:large
return { ...(await ogMetadata({ config, target: 'posts', doc })), robots: withLargeImagePreview(robotsOf(doc)) }

// the page: the photographs only, never the card
const photos = await ogPhotoImages({ config, target: 'posts', doc }) // [{ url, width, height, ratio: '16x9' | '4x3' | '1x1' }], [] with no photograph
const primary = ogPrimaryImageOfPage(photos) // the 16:9 as an ImageObject, or undefined
const jsonLd = {
  '@context': 'https://schema.org',
  '@graph': [
    { '@type': 'WebPage', '@id': `${url}#webpage`, url, ...(primary ? { primaryImageOfPage: primary } : {}) },
    { '@type': 'Article', mainEntityOfPage: { '@id': `${url}#webpage` }, headline: doc.title, ...(photos.length ? { image: photos.map((i) => i.url) } : {}) },
  ],
}
// <script type="application/ld+json">{JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>
```

A page with no photograph carries no `image` from this feature. `image` may also be a list of `ImageObject` with `width` and `height`. Google may still pick the card from `og:image`; that is the cost of keeping the branded card for messengers. The helpers read like `ogMetadata`: the document is read again by id, an editor in draft mode sees the draft, and
a failure is an event and `[]` in production and a throw in development and test.

**`max-image-preview:large`.** In Next a page's `robots` metadata **replaces** the layout's whole `robots` object, so a page that sets only the preview size would drop a site's `noindex`. The plugin emits no `robots` tag; `withLargeImagePreview(robots)` takes the robots a page would have
(an object, a string such as `'noindex, nofollow'`, or none) and returns it with `max-image-preview:large` added and every other rule untouched: `index: false`, `follow`, `nosnippet`, `googleBot` and a `max-image-preview` the site chose itself all stay. Share one robots object between the layout and the pages that
override it and pass it through the helper; an `X-Robots-Tag: max-image-preview:large` header does the same for every page at once. A `noindex` page is out of Discover whatever the image says.

**`og_audit`** (MCP) adds a `discover` object to each row, with the photo set (ratios and sizes, or why there is none), whether its 16:9 image is at least 1200 px wide (`large`), a summary count, and a `discoverNote`: `max-image-preview` is a tag of the page, which the plugin cannot see, so check it on the page.
The test kit has a photo set only for a hero with a real file (`installTestRuntime(..., { heroDir })`): the stand-in heroes have none, so a page with one lists none.

The card `variants` above stay for a surface that wants the card at another size. They are not for structured data: Google advises against a logo or text there.

## Not implemented

Pre-warming, locales, AVIF output, local emoji, another renderer, object-storage stores.
The version and URL formats already reserve the slots, so adding them later changes no existing URL.

## Threat model

The card store directory (`store: { dir }`) must be private to the application user and live on a volume only
the application writes. Anyone who can write that directory can already change the application, so the store
defends against corrupt or foreign files appearing in it (torn writes, symlinks, odd file types), not against a
local attacker racing it with directory swaps after boot.
