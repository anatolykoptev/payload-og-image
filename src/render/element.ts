/**
 * A template's element as plain data a worker thread can receive: a React element cannot be cloned as is (`$$typeof` symbols, function
 * components, fibres). The shape keeps what the renderer (satori) reads, so the worker draws what an in-thread draw would:
 *
 * - a host element is `{ type, props }`, a fragment `{ $symbol, props }`;
 * - a function or `forwardRef` component is called here, as satori calls it (`await type(props)`), and sent as `{ $component: result }`. The
 *   worker makes it a component again: replacing the element with its result would merge a returned string with its neighbours, and
 *   satori's "a div with more than one child needs display: flex" reads the unresolved children.
 *
 * Anything else (a function in a prop, a class or `memo` component, a class instance) throws: the caller draws in-thread instead.
 */
export async function plainElement(node: unknown, inSvg = false): Promise<unknown> {
  if (node === null || (typeof node !== 'object' && typeof node !== 'function' && typeof node !== 'symbol')) return node
  if (Array.isArray(node)) {
    const out: unknown[] = []
    for (const item of node) out.push(await plainElement(item, inSvg))
    return out
  }
  if (typeof node !== 'object') throw new Error(`a ${typeof node} in the element`)
  if ('type' in node && 'props' in node) {
    const { type, props } = node as { type: unknown; props: unknown }
    if (typeof type === 'string') return { type, props: await plainElement(props, inSvg || type === 'svg') }
    if (typeof type === 'symbol' && Symbol.keyFor(type) !== undefined)
      return { $symbol: Symbol.keyFor(type), props: await plainElement(props, inSvg) }
    const forwarded = (type as { $$typeof?: symbol } | null)?.$$typeof === Symbol.for('react.forward_ref')
    const call = forwarded ? (type as { render: unknown }).render : type
    // satori refuses a class component, and any component inside `<svg>`: the in-thread draw says so.
    if (inSvg || typeof call !== 'function' || /^class\s/.test(String(type))) throw new Error('a component the worker cannot stand in for')
    return { $component: await plainElement(await (call as (p: unknown) => unknown)(props), inSvg) }
  }
  // A plain object (of any realm): its prototype is Object.prototype or none.
  const proto = Object.getPrototypeOf(node)
  if (proto !== null && Object.getPrototypeOf(proto) !== null)
    throw new Error(`a ${proto.constructor?.name ?? 'class'} instance in the element`)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node)) out[k] = await plainElement(v, inSvg)
  return out
}
