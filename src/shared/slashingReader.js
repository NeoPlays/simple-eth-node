/**
 * EIP-3076 slashing protection, read in pieces and reduced to the spec's MINIMAL form: per key only
 * the highest signed block slot and the highest attestation source and target epoch, which every
 * client takes as lower bounds. A full export holds every signed message (upstream stereum measured
 * ~120 KB per key after 4 days, ~10 MB after a year), so a large file must never be held, copied
 * over IPC, or JSON.parse'd whole - JavaScript strings stop at ~512 MB long before that.
 *
 * Shared by main (picked files, keymanager DELETE answers) and the renderer (dropped files), so both
 * go through one reader. Pure, no I/O. Ported from upstream stereum's createSlashingReader with two
 * changes:
 *   - every value stays its original TEXT and is compared as BigInt, never Number, so no uint64 is
 *     rounded on the way;
 *   - a slot or epoch written as a JSON number (not a string) is refused unless `allowNumbers`:
 *     a number means some earlier layer already parsed a uint64 into a float, so the value may be
 *     wrong before we ever saw it. Removal passes `allowNumbers`, because a client's answer to a
 *     DELETE that already happened must be kept whatever its shape.
 */

const NUMBER_ERROR = 'Slot or epoch values are JSON numbers instead of strings - EIP-3076 requires strings because numbers above 2^53 lose precision, so this file may already be corrupted'

const normalizeKey = (key) => {
    const hex = String(key ?? '').trim().toLowerCase()
    return hex.startsWith('0x') ? hex : `0x${hex}`
}

const toBig = (value, what) => {
    if (!/^\d+$/.test(String(value))) throw new Error(`not a slashing protection file: invalid ${what}: ${String(value).slice(0, 30)}`)
    return BigInt(String(value))
}

/** Highest values per key plus counts of what the full file held, fed entry by entry. */
function createAccumulator() {
    const metadata = {}
    const byKey = new Map()
    const stats = { blocks: 0, attestations: 0, maxSlot: null, maxTarget: null }
    const higher = (a, b) => (a === null || b > a ? b : a)
    const keyOf = (pubkey) => {
        const key = normalizeKey(pubkey)
        if (!byKey.has(key)) byKey.set(key, { slot: null, source: null, target: null })
        return byKey.get(key)
    }
    return {
        metadata,
        key: keyOf,
        block(pubkey, slot) {
            const value = toBig(slot, 'block slot')
            const acc = keyOf(pubkey)
            acc.slot = higher(acc.slot, value)
            stats.maxSlot = higher(stats.maxSlot, value)
            stats.blocks++
        },
        attestation(pubkey, source, target) {
            const t = toBig(target, 'target epoch')
            const acc = keyOf(pubkey)
            acc.source = higher(acc.source, toBig(source, 'source epoch'))
            acc.target = higher(acc.target, t)
            stats.maxTarget = higher(stats.maxTarget, t)
            stats.attestations++
        },
        result() {
            const data = [...byKey].map(([pubkey, acc]) => ({
                pubkey,
                signed_blocks: acc.slot !== null ? [{ slot: String(acc.slot) }] : [],
                signed_attestations: acc.target !== null
                    ? [{ source_epoch: String(acc.source), target_epoch: String(acc.target) }]
                    : [],
            }))
            return {
                interchange: { metadata, data },
                stats: {
                    validators: data.length,
                    blocks: stats.blocks,
                    attestations: stats.attestations,
                    maxSlot: stats.maxSlot === null ? null : String(stats.maxSlot),
                    maxTarget: stats.maxTarget === null ? null : String(stats.maxTarget),
                },
            }
        },
    }
}

/**
 * A streaming reader: `write(text)` any number of pieces, then `finish()` returns
 * `{ interchange, stats }` with `interchange` in minimal form. Only the per-key maxima are buffered,
 * never the file. Throws `not a slashing protection file: ...` on anything else.
 * @param {{ allowNumbers?: boolean }} options
 */
export function createSlashingReader({ allowNumbers = false } = {}) {
    const acc = createAccumulator()
    // containers from the root down: { object, key, expectKey } or { array }
    const stack = []
    let entryKey = null
    let pending = { blocks: [], attestations: [] }
    let item = {}
    let rootSeen = false
    let sawData = false
    // tokenizer state
    let inString = false
    let escape = false
    let unicode = null
    let buffer = ''
    let literal = ''

    const fail = (message) => { throw new Error(`not a slashing protection file: ${message}`) }
    const path = () => stack.map((c) => (c.object ? c.key : '[]'))

    const scalar = (value, numeric = false) => {
        const top = stack[stack.length - 1]
        if (!top) fail('no JSON object')
        if (top.object && top.expectKey) {
            if (typeof value !== 'string' || numeric) fail('object key is not a string')
            top.key = value
            top.expectKey = false
            return
        }
        const p = path()
        const isMessageValue = p.length === 5 && p[0] === 'data'
            && ((p[2] === 'signed_blocks' && p[4] === 'slot')
                || (p[2] === 'signed_attestations' && (p[4] === 'source_epoch' || p[4] === 'target_epoch')))
        if (isMessageValue && numeric && !allowNumbers) throw new Error(NUMBER_ERROR)
        if (p.length === 2 && p[0] === 'metadata') acc.metadata[p[1]] = value
        else if (p.length === 3 && p[0] === 'data' && p[2] === 'pubkey') entryKey = value
        else if (isMessageValue && p[2] === 'signed_blocks') item.slot = value
        else if (isMessageValue) {
            if (p[4] === 'source_epoch') item.source = value
            if (p[4] === 'target_epoch') item.target = value
        }
    }

    const open = (container) => {
        if (!rootSeen) {
            if (!container.object) fail('the file is not a JSON object')
            rootSeen = true
        } else {
            const top = stack[stack.length - 1]
            if (!top || (top.object && top.expectKey)) fail('unexpected bracket')
        }
        const p = path()
        if (container.array && p.length === 1 && p[0] === 'data') sawData = true
        // A data entry starts: its pubkey may come after its messages, so they wait for the closing brace.
        if (container.object && p.length === 2 && p[0] === 'data') {
            entryKey = null
            pending = { blocks: [], attestations: [] }
        }
        if (container.object && p.length === 4 && p[0] === 'data') item = {}
        stack.push(container)
    }

    const close = (array) => {
        const top = stack.pop()
        if (!top || Boolean(top.array) !== array) fail('brackets do not match')
        const p = path()
        if (!array && p.length === 4 && p[0] === 'data' && p[2] === 'signed_blocks') {
            if (item.slot === undefined) fail('block without slot')
            pending.blocks.push(item.slot)
        }
        if (!array && p.length === 4 && p[0] === 'data' && p[2] === 'signed_attestations') {
            if (item.source === undefined || item.target === undefined) fail('attestation without source or target')
            pending.attestations.push([item.source, item.target])
        }
        if (!array && p.length === 2 && p[0] === 'data') {
            if (!entryKey) fail('entry without pubkey')
            acc.key(entryKey)
            for (const slot of pending.blocks) acc.block(entryKey, slot)
            for (const [source, target] of pending.attestations) acc.attestation(entryKey, source, target)
        }
    }

    const flushLiteral = () => {
        if (!literal) return
        const text = literal
        literal = ''
        if (text === 'true' || text === 'false' || text === 'null') return scalar(text === 'null' ? null : text === 'true')
        if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(text)) fail(`unexpected ${text.slice(0, 20)}`)
        // Kept as text: Number() would round it.
        scalar(text, true)
    }

    return {
        write(text) {
            for (let i = 0; i < text.length; i++) {
                const c = text[i]
                if (inString) {
                    if (unicode !== null) {
                        unicode += c
                        if (unicode.length === 4) {
                            buffer += String.fromCharCode(parseInt(unicode, 16))
                            unicode = null
                        }
                    } else if (escape) {
                        escape = false
                        if (c === 'u') unicode = ''
                        else buffer += { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' }[c] ?? c
                    } else if (c === '\\') escape = true
                    else if (c === '"') {
                        inString = false
                        scalar(buffer)
                        buffer = ''
                    } else buffer += c
                    continue
                }
                if (c === '"') {
                    flushLiteral()
                    inString = true
                } else if (c === '{' || c === '[') {
                    flushLiteral()
                    open(c === '{' ? { object: true, key: null, expectKey: true } : { array: true })
                } else if (c === '}' || c === ']') {
                    flushLiteral()
                    close(c === ']')
                } else if (c === ',') {
                    flushLiteral()
                    const top = stack[stack.length - 1]
                    if (top?.object) top.expectKey = true
                } else if (c === ':' || c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '﻿') {
                    flushLiteral()
                } else literal += c
            }
        },
        finish() {
            flushLiteral()
            if (inString || stack.length) fail('the file ends early')
            if (!rootSeen || !sawData || !Object.keys(acc.metadata).length) fail('no metadata or data')
            return acc.result()
        },
    }
}

/** The whole text through the reader in one go: `{ interchange, stats }` in minimal form. */
export function reduceInterchange(text, options) {
    const reader = createSlashingReader(options)
    reader.write(String(text ?? ''))
    return reader.finish()
}

/** Only the given keys of a (minimal) interchange object, case-insensitively. */
export function filterInterchange(interchange, pubkeys) {
    const wanted = new Set(pubkeys.map(normalizeKey))
    return { metadata: interchange.metadata, data: interchange.data.filter((d) => wanted.has(normalizeKey(d.pubkey))) }
}

/**
 * Several reduced interchanges as one: data joined (a key in two keeps its higher values), stats
 * summed. All must be from the same chain.
 * @param {Array<{ interchange, stats }>} parts
 * @returns {{ interchange, stats }}
 */
export function mergeReduced(parts) {
    const list = parts.filter(Boolean)
    if (!list.length) return null
    const root = (x) => String(x.interchange.metadata?.genesis_validators_root ?? '').toLowerCase()
    if (list.some((x) => root(x) !== root(list[0]))) throw new Error('The client returned slashing protection data from two different chains')
    const acc = createAccumulator()
    Object.assign(acc.metadata, list[0].interchange.metadata)
    for (const { interchange } of list) {
        for (const d of interchange.data) {
            acc.key(d.pubkey)
            for (const b of d.signed_blocks) acc.block(d.pubkey, b.slot)
            for (const a of d.signed_attestations) acc.attestation(d.pubkey, a.source_epoch, a.target_epoch)
        }
    }
    const merged = acc.result()
    // Counts of the full files, not of their minimal forms.
    const sum = (k) => list.reduce((n, x) => n + (x.stats?.[k] ?? 0), 0)
    merged.stats.blocks = sum('blocks')
    merged.stats.attestations = sum('attestations')
    return merged
}

/**
 * Read a File/Blob (renderer) through the reader without ever holding its text.
 * @returns {Promise<{ interchange, stats }>}
 */
export async function reduceBlob(blob, { onProgress, ...options } = {}) {
    const reader = createSlashingReader(options)
    const decoder = new TextDecoder()
    const stream = blob.stream().getReader()
    let read = 0
    for (;;) {
        const { done, value } = await stream.read()
        if (done) break
        reader.write(decoder.decode(value, { stream: true }))
        read += value.length
        onProgress?.(blob.size ? read / blob.size : 1)
    }
    reader.write(decoder.decode())
    return reader.finish()
}
