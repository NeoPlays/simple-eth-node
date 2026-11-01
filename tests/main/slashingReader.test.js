import { describe, it, expect } from 'vitest'
import { createSlashingReader, reduceInterchange, filterInterchange, mergeReduced, reduceBlob } from '@shared/slashingReader'

const A = '0x' + 'a'.repeat(96)
const B = '0x' + 'b'.repeat(96)
const ROOT = '0x' + '1'.repeat(64)
const file = (data, metadata = { interchange_format_version: '5', genesis_validators_root: ROOT }) => JSON.stringify({ metadata, data })
const FULL = file([
    { pubkey: A, signed_blocks: [{ slot: '10', signing_root: '0x01' }, { slot: '99999999999999999999' }], signed_attestations: [
        { source_epoch: '5', target_epoch: '6' }, { source_epoch: '7', target_epoch: '8', signing_root: '0x02' },
    ] },
    { pubkey: B.toUpperCase().replace('0X', '0x'), signed_blocks: [], signed_attestations: [] },
])

describe('reduceInterchange', () => {
    it('keeps only the highest values per key, exactly, as strings', () => {
        const { interchange, stats } = reduceInterchange(FULL)
        expect(interchange.metadata).toEqual({ interchange_format_version: '5', genesis_validators_root: ROOT })
        expect(interchange.data[0]).toEqual({
            pubkey: A,
            signed_blocks: [{ slot: '99999999999999999999' }],
            signed_attestations: [{ source_epoch: '7', target_epoch: '8' }],
        })
        expect(interchange.data[1]).toEqual({ pubkey: B, signed_blocks: [], signed_attestations: [] })
        expect(stats).toEqual({ validators: 2, blocks: 2, attestations: 2, maxSlot: '99999999999999999999', maxTarget: '8' })
    })

    it('reads a bare-number format version and a pubkey written after its messages', () => {
        const text = `{"metadata":{"interchange_format_version":5,"genesis_validators_root":"${ROOT}"},"data":[{"signed_blocks":[{"slot":"3"}],"pubkey":"${A}"}]}`
        const { interchange } = reduceInterchange(text)
        expect(interchange.metadata.interchange_format_version).toBe('5')
        expect(interchange.data[0].signed_blocks).toEqual([{ slot: '3' }])
    })

    it('refuses slot or epoch numbers unless allowed, and keeps them exact when allowed', () => {
        const numeric = `{"metadata":{"genesis_validators_root":"${ROOT}"},"data":[{"pubkey":"${A}","signed_blocks":[{"slot":12345678901234567890}]}]}`
        expect(() => reduceInterchange(numeric)).toThrow(/JSON numbers instead of strings/)
        expect(reduceInterchange(numeric, { allowNumbers: true }).interchange.data[0].signed_blocks).toEqual([{ slot: '12345678901234567890' }])
    })

    it('refuses what is not an interchange file', () => {
        expect(() => reduceInterchange('[1,2]')).toThrow(/not a JSON object/)
        expect(() => reduceInterchange('{"metadata":{"x":"1"}')).toThrow(/ends early/)
        expect(() => reduceInterchange('{"keystore":"x"}')).toThrow(/no metadata or data/)
        expect(() => reduceInterchange(file([{ signed_blocks: [] }]))).toThrow(/entry without pubkey/)
        expect(() => reduceInterchange(file([{ pubkey: A, signed_blocks: [{ slot: 'abc' }] }]))).toThrow(/invalid block slot/)
    })

    it('gives the same result whatever the pieces are cut at', () => {
        const whole = reduceInterchange(FULL)
        for (const size of [1, 3, 7, 64]) {
            const reader = createSlashingReader()
            for (let i = 0; i < FULL.length; i += size) reader.write(FULL.slice(i, i + size))
            expect(reader.finish()).toEqual(whole)
        }
    })
})

describe('filter and merge', () => {
    it('filters to the given keys, case-insensitively', () => {
        const { interchange } = reduceInterchange(FULL)
        expect(filterInterchange(interchange, [B.toUpperCase().replace('0X', '0x')]).data.map((d) => d.pubkey)).toEqual([B])
    })

    it('merges reduced parts: higher values win, counts add up', () => {
        const one = reduceInterchange(file([{ pubkey: A, signed_blocks: [{ slot: '5' }], signed_attestations: [] }]))
        const two = reduceInterchange(file([{ pubkey: A, signed_blocks: [{ slot: '9' }], signed_attestations: [] }, { pubkey: B, signed_blocks: [], signed_attestations: [] }]))
        const merged = mergeReduced([one, two])
        expect(merged.interchange.data.map((d) => d.pubkey)).toEqual([A, B])
        expect(merged.interchange.data[0].signed_blocks).toEqual([{ slot: '9' }])
        expect(merged.stats).toMatchObject({ validators: 2, blocks: 2 })
    })

    it('refuses to merge two chains', () => {
        const other = reduceInterchange(file([], { genesis_validators_root: '0x' + '2'.repeat(64) }))
        expect(() => mergeReduced([reduceInterchange(FULL), other])).toThrow(/two different chains/)
    })
})

describe('reduceBlob', () => {
    it('streams a Blob, reporting progress', async () => {
        const progress = []
        const r = await reduceBlob(new Blob([FULL]), { onProgress: (f) => progress.push(f) })
        expect(r).toEqual(reduceInterchange(FULL))
        expect(progress[progress.length - 1]).toBe(1)
    })
})
