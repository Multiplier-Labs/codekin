import { describe, expect, it } from 'vitest'
import { compile } from 'vega-lite'
import { parse } from 'vega'
import { fixDatumAxisTitles, hoistLayerSelections, prepareChartSpec } from './chartSpec'

const values = [
  { x: 1, y: 2, status: 'a' },
  { x: 3, y: 4, status: 'b' },
]

/** A layered chart with a legend-bound point selection at the top level. */
const layered = {
  data: { values },
  params: [{ name: 'pick', select: { type: 'point', fields: ['status'] }, bind: 'legend' }],
  layer: [
    { mark: 'rule', encoding: { y: { datum: 3 } } },
    { mark: 'tick', encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'y', type: 'quantitative' } } },
    {
      mark: 'point',
      encoding: {
        x: { field: 'x', type: 'quantitative' },
        y: { field: 'y', type: 'quantitative' },
        color: { field: 'status', type: 'nominal' },
        opacity: { condition: { param: 'pick', value: 1 }, value: 0.2 },
      },
    },
  ],
}

const renders = (spec: unknown) => parse(compile(spec as never).spec)

describe('hoistLayerSelections', () => {
  it('fixes the duplicate signal error of a top-level selection in a layer chart', () => {
    expect(() => renders(layered)).toThrow(/Duplicate signal name/)
    expect(() => renders(hoistLayerSelections(layered))).not.toThrow()
  })

  it('moves the selection into the layer that encodes its fields', () => {
    const out = hoistLayerSelections(layered) as typeof layered & { layer: Array<{ params?: unknown[] }> }
    expect(out.params).toBeUndefined()
    expect(out.layer.map(l => l.params?.length ?? 0)).toEqual([0, 0, 1])
  })

  it('prefers the layer with the selected encoding channel', () => {
    const spec = {
      ...layered,
      params: [{ name: 'pick', select: { type: 'interval', encodings: ['x'] } }],
    }
    const out = hoistLayerSelections(spec) as { layer: Array<{ params?: unknown[] }> }
    expect(out.layer.map(l => l.params?.length ?? 0)).toEqual([0, 1, 0])
    expect(() => renders(out)).not.toThrow()
  })

  it('keeps variable params and selections scoped with views at the top level', () => {
    const spec = {
      ...layered,
      params: [{ name: 'k', value: 2 }, { name: 'pick', select: 'point', views: ['v'] }],
    }
    expect(hoistLayerSelections(spec)).toEqual(spec)
  })

  it('handles layers nested in concats and leaves non-layer specs alone', () => {
    const unit = { data: { values }, params: [{ name: 's', select: 'point' }], mark: 'point' }
    expect(hoistLayerSelections(unit)).toBe(unit)
    const out = hoistLayerSelections({ hconcat: [layered, unit] }) as { hconcat: Array<{ params?: unknown }> }
    expect(out.hconcat[0].params).toBeUndefined()
    expect(out.hconcat[1]).toBe(unit)
  })
})

const datumRule = { mark: 'rule', encoding: { y: { datum: 3, type: 'quantitative' } } }
const point = (yAxis?: null) => ({
  mark: 'point',
  encoding: {
    x: { field: 'x', type: 'quantitative' },
    y: { field: 'y', type: 'quantitative', ...(yAxis === null ? { axis: null } : {}) },
  },
})
const leftAxes = (spec: unknown) =>
  ((compile(spec as never).spec.axes ?? []) as Array<{ orient?: string; title?: unknown }>).filter(a => a.orient === 'left')

describe('fixDatumAxisTitles', () => {
  it('fixes the crash of a datum layer followed by a field layer with axis: null', () => {
    const spec = { data: { values }, layer: [datumRule, point(null)] }
    expect(() => renders(spec)).toThrow(/forEach/)
    expect(() => renders(fixDatumAxisTitles(spec))).not.toThrow()
    // Same result as the layer order Vega-Lite handles: the axis is hidden.
    expect(leftAxes(fixDatumAxisTitles(spec))).toEqual(leftAxes({ data: { values }, layer: [point(null), datumRule] }))
  })

  it('leaves charts without a hidden axis alone, keeping the field title', () => {
    const spec = { data: { values }, layer: [datumRule, point()] }
    expect(fixDatumAxisTitles(spec)).toBe(spec)
    expect(leftAxes(spec)[0].title).toBe('y')
  })

  it('keeps an explicit datum title and reaches nested layers', () => {
    const titled = { mark: 'rule', encoding: { y: { datum: 3, type: 'quantitative', title: 'T' } } }
    const spec = { vconcat: [{ data: { values }, layer: [{ layer: [titled, datumRule] }, point(null)] }] }
    const out = fixDatumAxisTitles(spec) as { vconcat: Array<{ layer: Array<{ layer: Array<{ encoding: { y: unknown } }> }> }> }
    const [a, b] = out.vconcat[0].layer[0].layer
    expect(a.encoding.y).toEqual(titled.encoding.y)
    expect(b.encoding.y).toEqual({ datum: 3, type: 'quantitative', axis: { title: null } })
  })

  it('is part of prepareChartSpec', () => {
    const spec = { data: { values }, params: layered.params, layer: [datumRule, { ...layered.layer[2], encoding: { ...layered.layer[2].encoding, y: { field: 'y', type: 'quantitative', axis: null } } }] }
    expect(() => renders(prepareChartSpec(spec))).not.toThrow()
  })
})
