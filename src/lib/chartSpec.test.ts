import { describe, expect, it } from 'vitest'
import { compile } from 'vega-lite'
import { parse } from 'vega'
import { hoistLayerSelections } from './chartSpec'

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
