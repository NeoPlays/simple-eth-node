/**
 * Read an EIP-3076 file from disk without holding its text: streamed through the shared reader and
 * reduced to minimal form, so only ~200 bytes per key ever reach a string, IPC, or a request.
 */
import { createReadStream } from 'fs'
import { basename } from 'path'
import { createSlashingReader } from '@shared/slashingReader'

/** @returns {Promise<{ name, content, stats, bytes }>} content = the minimal interchange as JSON text */
export function readSlashingProtectionFile(filePath) {
    return new Promise((resolve, reject) => {
        const reader = createSlashingReader()
        let bytes = 0
        // utf8 encoding decodes across chunk boundaries, so a multi-byte char is never split.
        const stream = createReadStream(filePath, { encoding: 'utf8', highWaterMark: 1 << 20 })
        stream.on('data', (text) => {
            bytes += Buffer.byteLength(text, 'utf8')
            try { reader.write(text) } catch (err) { stream.destroy(); reject(err) }
        })
        stream.on('error', reject)
        stream.on('end', () => {
            try {
                const { interchange, stats } = reader.finish()
                resolve({ name: basename(filePath), content: JSON.stringify(interchange), stats, bytes })
            } catch (err) { reject(err) }
        })
    })
}
