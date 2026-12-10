/**
 * Vega-Lite spec fixes applied before a chart renders in the Canvas sandbox.
 * `prepareChartSpec` applies them all.
 *
 * Agents often put a selection parameter at the top level of a layered chart.
 * Vega-Lite copies a top-level selection into every unit view, and in a layer
 * those views share one scope, so each copy defines the same signal and the
 * chart fails with `Duplicate signal name: "<name>_tuple"`. Moving the
 * selection into a single layer gives the same behaviour (selections are
 * global by name, so sibling layers' conditions still see it).
 */

type Json = Record<string, unknown>

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Fields and channels a selection projects over, from `select.fields` / `select.encodings`. */
function projection(param: Json): { fields: string[]; channels: string[] } {
  const select = isObj(param.select) ? param.select : {}
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  return { fields: strs(select.fields), channels: strs(select.encodings) }
}

/** How well a layer suits a selection: 2 = encodes its fields/channels, 1 = encodes some field, 0 = neither. */
function fit(layer: unknown, param: Json): number {
  if (!isObj(layer)) return -1
  if (Array.isArray(layer.layer)) return Math.max(-1, ...(layer.layer as unknown[]).map(l => fit(l, param)))
  const enc = isObj(layer.encoding) ? layer.encoding : {}
  const defs = Object.entries(enc).filter(([, d]) => isObj(d) && typeof d.field === 'string') as Array<[string, Json]>
  const { fields, channels } = projection(param)
  if (fields.length && fields.every(f => defs.some(([, d]) => d.field === f))) return 2
  if (channels.length && channels.every(c => defs.some(([ch]) => ch === c))) return 2
  return defs.length ? 1 : 0
}

function addParam(layer: unknown, param: Json): unknown {
  if (!isObj(layer)) return layer
  if (Array.isArray(layer.layer)) {
    const layers = layer.layer as unknown[]
    const i = bestIndex(layers, param)
    return { ...layer, layer: layers.map((l, j) => (j === i ? addParam(l, param) : l)) }
  }
  const existing: unknown[] = Array.isArray(layer.params) ? (layer.params as unknown[]) : []
  return { ...layer, params: [...existing, param] }
}

function bestIndex(layers: unknown[], param: Json): number {
  let best = 0
  let score = -Infinity
  layers.forEach((l, i) => { const s = fit(l, param); if (s > score) { best = i; score = s } })
  return best
}

/** Move top-level selection params of layered specs (at any depth) into one layer each. */
export function hoistLayerSelections(spec: unknown): unknown {
  if (Array.isArray(spec)) return spec.map(hoistLayerSelections)
  if (!isObj(spec)) return spec
  let out: Json = spec
  for (const key of ['hconcat', 'vconcat', 'concat', 'spec']) {
    if (out[key] !== undefined) out = { ...out, [key]: hoistLayerSelections(out[key]) }
  }
  if (!Array.isArray(out.layer) || !out.layer.length) return out
  let layers = (out.layer as unknown[]).map(hoistLayerSelections)
  const params = Array.isArray(out.params) ? (out.params as unknown[]) : []
  const keep: unknown[] = []
  for (const p of params) {
    // `views` already scopes the selection to named views; leave it to Vega-Lite.
    if (isObj(p) && p.select !== undefined && typeof p.name === 'string' && p.views === undefined) {
      const i = bestIndex(layers, p)
      layers = layers.map((l, j) => (j === i ? addParam(l, p) : l))
    } else {
      keep.push(p)
    }
  }
  const next: Json = { ...out, layer: layers }
  if (keep.length) next.params = keep
  else delete next.params
  return next
}

const AXIS_CHANNELS = ['x', 'y'] as const

/** Unit specs of a layer group, including those in nested layers. */
function units(layers: unknown[]): Json[] {
  return layers.flatMap(l => (isObj(l) ? (Array.isArray(l.layer) ? units(l.layer as unknown[]) : [l]) : []))
}

function withDatumAxisTitles(layers: unknown[], channels: Set<string>): unknown[] {
  return layers.map(l => {
    if (!isObj(l)) return l
    if (Array.isArray(l.layer)) return { ...l, layer: withDatumAxisTitles(l.layer as unknown[], channels) }
    if (!isObj(l.encoding)) return l
    let enc: Json = l.encoding
    for (const ch of channels) {
      const def = enc[ch]
      if (!isObj(def) || !('datum' in def) || 'title' in def) continue
      if (def.axis === null || (def.axis !== undefined && (!isObj(def.axis) || 'title' in def.axis))) continue
      enc = { ...enc, [ch]: { ...def, axis: { ...(isObj(def.axis) ? def.axis : {}), title: null } } }
    }
    return enc === l.encoding ? l : { ...l, encoding: enc }
  })
}

/**
 * Work around a Vega-Lite 6 crash (`undefined is not an object (evaluating
 * 't.forEach')`): in a layer, a `datum` position (a reference rule or label)
 * followed by a field layer with `axis: null` on the same channel fails while
 * merging axis titles. Giving the datum channel an explicit null axis title
 * compiles to what Vega-Lite produces for the other layer order.
 */
export function fixDatumAxisTitles(spec: unknown): unknown {
  if (Array.isArray(spec)) return spec.map(fixDatumAxisTitles)
  if (!isObj(spec)) return spec
  let out: Json = spec
  for (const key of ['hconcat', 'vconcat', 'concat', 'spec']) {
    if (out[key] !== undefined) out = { ...out, [key]: fixDatumAxisTitles(out[key]) }
  }
  if (!Array.isArray(out.layer)) return out
  const all = units(out.layer as unknown[])
  const hidden = new Set<string>(AXIS_CHANNELS.filter(ch => all.some(u => {
    const def = isObj(u.encoding) ? u.encoding[ch] : undefined
    return isObj(def) && def.axis === null
  })))
  return hidden.size ? { ...out, layer: withDatumAxisTitles(out.layer as unknown[], hidden) } : out
}

/** Every fix above, in order. */
export function prepareChartSpec(spec: unknown): unknown {
  return fixDatumAxisTitles(hoistLayerSelections(spec))
}
