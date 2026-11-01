import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { readSlashingProtectionFile } from '@main/nodes/slashingFile'

const ROOT = '0x' + '1'.repeat(64)
let dir

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'slashing-file-')) })
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('readSlashingProtectionFile', () => {
    it('streams a multi-MB history down to its minimal form', async () => {
        const pubkey = '0x' + 'a'.repeat(96)
        // ~40k attestations, a few MB: several 1 MB read chunks, so values straddle chunk edges.
        const attestations = Array.from({ length: 40000 }, (_, i) => ({ source_epoch: String(i), target_epoch: String(i + 1), signing_root: '0x' + 'f'.repeat(64) }))
        const path = join(dir, 'big.json')
        writeFileSync(path, JSON.stringify({ metadata: { interchange_format_version: '5', genesis_validators_root: ROOT }, data: [{ pubkey, signed_blocks: [], signed_attestations: attestations }] }))

        const r = await readSlashingProtectionFile(path)
        expect(r.name).toBe('big.json')
        expect(r.bytes).toBeGreaterThan(1 << 20)
        expect(r.stats).toMatchObject({ validators: 1, attestations: 40000, maxTarget: '40000' })
        expect(JSON.parse(r.content).data[0].signed_attestations).toEqual([{ source_epoch: '39999', target_epoch: '40000' }])
        expect(r.content.length).toBeLessThan(500)
    })

    it('rejects a file that is not an interchange file', async () => {
        const path = join(dir, 'keystore.json')
        writeFileSync(path, JSON.stringify({ crypto: {}, pubkey: 'ab' }))
        await expect(readSlashingProtectionFile(path)).rejects.toThrow(/not a slashing protection file/)
    })
})
