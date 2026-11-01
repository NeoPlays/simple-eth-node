import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('@main/ssh/SSHService', () => {
    class SSHParams {
        constructor(host, port, username, password, privateKey, passphrase) {
            this.name = ''
            this.host = host
            this.port = port
            this.username = username
            this.password = password
            this.privateKey = privateKey
            this.passphrase = passphrase
        }
        getConnectionParams() {
            return { name: this.name, host: this.host, port: this.port, username: this.username, password: this.password, privateKey: this.privateKey, passphrase: this.passphrase }
        }
        setHostName(name) { this.name = name }
    }
    class SSHService {
        constructor(params, onStateChange) {
            this.SSHParams = params
            this.connections = []
            this.onStateChange = onStateChange // expose for test inspection
            this.exec = vi.fn()
            this.execStream = vi.fn(async () => ({ abort: vi.fn() }))
            this.disconnect = vi.fn(() => { this.connections = [] })
            this.connect = vi.fn()
            this.reconnect = vi.fn(async () => true)
        }
    }
    return { SSHService, SSHParams }
})

vi.mock('electron-log', () => ({ default: { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))

import { Node, importTimeoutMs } from '@main/nodes/Node'
import { taskContext } from '@main/tasks/TaskManager'

const creds = { host: '1.2.3.4', port: 22, username: 'root', password: 'p', privateKey: '/fake/key', passphrase: '' }

function ok(stdout = '', stderr = '') { return { rc: 0, stdout, stderr } }
function fail(stderr = 'boom') { return { rc: 1, stdout: '', stderr } }

describe('Node', () => {
    let node
    beforeEach(() => {
        node = new Node(creds)
    })

    describe('constructor', () => {
        it('generates a UUID id', () => {
            expect(node.id).toMatch(/^[0-9a-f-]{36}$/)
        })
        it('creates distinct ids per instance', () => {
            const a = new Node(creds), b = new Node(creds)
            expect(a.id).not.toBe(b.id)
        })
        it('initializes settings null and services empty', () => {
            expect(node.settings).toBeNull()
            expect(node.services).toEqual([])
        })
        it('initializes status as "disconnected"', () => {
            expect(node.status).toBe('disconnected')
        })
        it('wires SSHService with credentials', () => {
            expect(node.sshService.SSHParams.host).toBe('1.2.3.4')
            expect(node.sshService.SSHParams.privateKey).toBe('/fake/key')
        })
        it('passes an onStateChange callback to SSHService that updates node.status', () => {
            expect(typeof node.sshService.onStateChange).toBe('function')
            node.sshService.onStateChange('connected')
            expect(node.status).toBe('connected')
            node.sshService.onStateChange('reconnecting')
            expect(node.status).toBe('reconnecting')
        })
    })

    describe('onStatusChange', () => {
        it('notifies all registered listeners on status change', () => {
            const a = vi.fn(), b = vi.fn()
            node.onStatusChange(a)
            node.onStatusChange(b)
            node._setStatus('connected')
            expect(a).toHaveBeenCalledWith('connected')
            expect(b).toHaveBeenCalledWith('connected')
        })

        it('deduplicates no-op transitions', () => {
            const cb = vi.fn()
            node.onStatusChange(cb)
            node._setStatus('disconnected') // already 'disconnected'
            expect(cb).not.toHaveBeenCalled()
        })

        it('returns an unsubscribe function', () => {
            const cb = vi.fn()
            const off = node.onStatusChange(cb)
            off()
            node._setStatus('connected')
            expect(cb).not.toHaveBeenCalled()
        })

        it('does not let one listener throwing stop others', () => {
            const bad = vi.fn(() => { throw new Error('x') })
            const good = vi.fn()
            node.onStatusChange(bad)
            node.onStatusChange(good)
            expect(() => node._setStatus('connected')).not.toThrow()
            expect(good).toHaveBeenCalled()
        })
    })

    describe('toListDTO', () => {
        it('returns lightweight DTO with connected=false when no connections', () => {
            node.sshService.SSHParams.name = 'mynode'
            expect(node.toListDTO()).toMatchObject({ id: node.id, name: 'mynode', host: '1.2.3.4', connected: false })
        })
        it('reports connected=true when connections exist', () => {
            node.sshService.connections = [{}]
            expect(node.toListDTO().connected).toBe(true)
        })
        it('includes the current status', () => {
            node._setStatus('reconnecting')
            expect(node.toListDTO().status).toBe('reconnecting')
        })
    })

    describe('fetchSettings', () => {
        it('parses YAML from stereum.yaml', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('stereum_settings:\n  settings:\n    controls_install_path: /opt/stereum\n'))
            const s = await node.fetchSettings()
            expect(s.stereum_settings.settings.controls_install_path).toBe('/opt/stereum')
            expect(node.sshService.exec).toHaveBeenCalledWith('cat /etc/stereum/stereum.yaml')
        })
        it('caches result; does not re-exec on subsequent calls', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('a: 1'))
            await node.fetchSettings()
            await node.fetchSettings()
            expect(node.sshService.exec).toHaveBeenCalledTimes(1)
        })
        it('refreshes when refresh=true', async () => {
            node.sshService.exec.mockResolvedValue(ok('a: 1'))
            await node.fetchSettings()
            await node.fetchSettings(true)
            expect(node.sshService.exec).toHaveBeenCalledTimes(2)
        })
        it('throws on non-zero rc with stderr', async () => {
            node.sshService.exec.mockResolvedValueOnce(fail('no perms'))
            await expect(node.fetchSettings()).rejects.toThrow('no perms')
        })
    })

    describe('fetchServices', () => {
        it('parses service IDs, stripping .yaml + whitespace + blanks', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('aaa.yaml\nbbb.yaml\n\n  ccc.yaml  \n'))
            const services = await node.fetchServices()
            expect(services).toEqual([{ id: 'aaa' }, { id: 'bbb' }, { id: 'ccc' }])
        })
        it('caches; refresh=true re-execs', async () => {
            node.sshService.exec.mockResolvedValue(ok('aaa.yaml'))
            await node.fetchServices()
            await node.fetchServices()
            expect(node.sshService.exec).toHaveBeenCalledTimes(1)
            await node.fetchServices(true)
            expect(node.sshService.exec).toHaveBeenCalledTimes(2)
        })
        it('throws on rc != 0', async () => {
            node.sshService.exec.mockResolvedValueOnce(fail('denied'))
            await expect(node.fetchServices()).rejects.toThrow('denied')
        })
    })

    describe('fetchContainerStatuses', () => {
        it('maps stereum-<uuid> container names to status objects', async () => {
            const uuid = 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa'
            const line = JSON.stringify({ Names: `stereum-${uuid}`, State: 'running', Status: 'Up 5m', Image: 'geth:1.17' })
            node.sshService.exec.mockResolvedValueOnce(ok(line))
            const statuses = await node.fetchContainerStatuses()
            expect(statuses[uuid]).toEqual({ state: 'running', status: 'Up 5m', image: 'geth:1.17' })
        })
        it('ignores containers without stereum-UUID name', async () => {
            const line = JSON.stringify({ Names: 'random-container', State: 'running', Status: 'Up', Image: 'x' })
            node.sshService.exec.mockResolvedValueOnce(ok(line))
            const statuses = await node.fetchContainerStatuses()
            expect(statuses).toEqual({})
        })
        it('skips malformed JSON lines without throwing', async () => {
            const good = JSON.stringify({ Names: 'stereum-aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa', State: 's', Status: 'st', Image: 'i' })
            node.sshService.exec.mockResolvedValueOnce(ok('not json\n' + good + '\n}{broken{'))
            const statuses = await node.fetchContainerStatuses()
            expect(Object.keys(statuses)).toHaveLength(1)
        })
        it('throws on rc != 0', async () => {
            node.sshService.exec.mockResolvedValueOnce(fail('docker dead'))
            await expect(node.fetchContainerStatuses()).rejects.toThrow('docker dead')
        })
    })

    describe('fetchRawServiceConfig', () => {
        it('returns raw stdout for the YAML file', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('id: abc'))
            const raw = await node.fetchRawServiceConfig('abc')
            expect(raw).toBe('id: abc')
            expect(node.sshService.exec).toHaveBeenCalledWith('cat /etc/stereum/services/abc.yaml')
        })
        it('throws on failure', async () => {
            node.sshService.exec.mockResolvedValueOnce(fail('nope'))
            await expect(node.fetchRawServiceConfig('abc')).rejects.toThrow('nope')
        })
    })

    describe('writeServiceConfig', () => {
        const GOOD = 'id: abc\nservice: GethService\n'

        it('backs up the current file, then writes the new one over stdin', async () => {
            node.sshService.exec.mockResolvedValue(ok())
            await node.writeServiceConfig('abc', GOOD)
            const [backup, write] = node.sshService.exec.mock.calls
            expect(backup[0]).toContain('cp -p /etc/stereum/services/abc.yaml /etc/stereum-lite/config-backups/abc.yaml')
            expect(write[0]).toBe('tee /etc/stereum/services/abc.yaml > /dev/null')
            expect(write[2].input).toBe(GOOD)
        })

        it('writes nothing when the backup fails', async () => {
            node.sshService.exec.mockResolvedValueOnce(fail('no such file'))
            await expect(node.writeServiceConfig('abc', GOOD)).rejects.toThrow(/nothing was written/)
            expect(node.sshService.exec).toHaveBeenCalledTimes(1)
        })

        it('refuses broken YAML, a changed id, or a bad service id before touching the node', async () => {
            await expect(node.writeServiceConfig('abc', 'service: [unclosed')).rejects.toThrow(/Not valid YAML/)
            await expect(node.writeServiceConfig('abc', 'id: other\nservice: GethService\n')).rejects.toThrow(/must stay abc/)
            await expect(node.writeServiceConfig('../x', GOOD)).rejects.toThrow(/Invalid service id/)
            expect(node.sshService.exec).not.toHaveBeenCalled()
        })

        it('throws on a failed write', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok()).mockResolvedValueOnce(fail('readonly fs'))
            await expect(node.writeServiceConfig('abc', GOOD)).rejects.toThrow('readonly fs')
        })
    })

    describe('fetchServiceConfigBackup', () => {
        it('returns the previous version with its time', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('1700000000\nid: abc\nservice: GethService\n'))
            expect(await node.fetchServiceConfigBackup('abc')).toEqual({
                exists: true, savedAt: 1700000000, content: 'id: abc\nservice: GethService\n',
            })
        })

        it('reports no backup when there is none', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok(''))
            expect(await node.fetchServiceConfigBackup('abc')).toEqual({ exists: false })
        })
    })

    describe('update settings', () => {
        const FILE = 'stereum_settings:\n  settings:\n    controls_install_path: /opt/stereum\n    arch: x86_64\n    updates:\n      lane: stable\n      unattended:\n        install: true\n        interval_days: 1\n        hour: 0\n        min: 26\n'
        const CRON = '#Ansible: stereum auto unattended update\n26 0 */1 * * cd x && ./unattended-update.sh\n'
        const stateOut = (file = FILE, cron = CRON) =>
            ['===UPD_YAML===', file, '===UPD_CRON===', cron, '===UPD_TIME===', '1759672800 +0200', '===UPD_TZ===', 'Europe/Vienna'].join('\n')

        it('getUpdateSettings reads everything in one sudo exec and refreshes the settings cache', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok(stateOut()))
            const s = await node.getUpdateSettings()
            expect(node.sshService.exec).toHaveBeenCalledTimes(1)
            expect(node.sshService.exec.mock.calls[0][0]).toMatch(/^sh -c '/)
            expect(node.sshService.exec.mock.calls[0][1]).toBe(true)
            expect(s.drift).toBe('ok')
            expect(s.updates.unattended.min).toBe(26)
            expect(s).not.toHaveProperty('settings') // the raw file stays in the main process
            expect(node.settings.stereum_settings.settings.controls_install_path).toBe('/opt/stereum')
        })

        it('setUpdateSettings re-reads, writes atomically, then runs configure-updates', async () => {
            const calls = []
            node.sshService.exec.mockImplementation((cmd) => {
                calls.push(cmd)
                if (cmd === 'cat /etc/stereum/stereum.yaml') return Promise.resolve(ok(FILE))
                if (cmd.includes('===UPD_YAML===')) return Promise.resolve(ok(stateOut()))
                return Promise.resolve(ok(''))
            })
            await node.setUpdateSettings({ unattended: { interval_days: 7, hour: 3, min: 0 } })

            expect(calls[0]).toBe('cat /etc/stereum/stereum.yaml')
            const write = calls[1]
            expect(write).toContain('base64 -d > /etc/stereum/stereum.yaml.tmp')
            expect(write).toContain('mv /etc/stereum/stereum.yaml.tmp /etc/stereum/stereum.yaml')
            const b64 = write.match(/^echo '([^']+)'/)[1]
            const written = Buffer.from(b64, 'base64').toString()
            expect(written).toContain('controls_install_path: /opt/stereum')
            expect(written).toContain('interval_days: 7')
            expect(written).toContain('lane: stable')
            expect(calls[2]).toContain('"stereum_role":"configure-updates"')
            expect(calls.at(-1)).toContain('===UPD_YAML===')
        })

        it('setUpdateSettings rejects an invalid patch before touching the node', async () => {
            await expect(node.setUpdateSettings({ unattended: { hour: 25 } })).rejects.toThrow(/hour/)
            expect(node.sshService.exec).not.toHaveBeenCalled()
        })

        it('setUpdateSettings refuses to rewrite a file without controls_install_path', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('stereum_settings:\n  settings: {}\n'))
            await expect(node.setUpdateSettings({ lane: 'dev' })).rejects.toThrow(/refusing/)
            expect(node.sshService.exec).toHaveBeenCalledTimes(1)
        })

        it('writeStereumSettings throws when the write fails', async () => {
            node.sshService.exec.mockResolvedValueOnce(fail('read-only file system'))
            await expect(node.writeStereumSettings({ a: 1 })).rejects.toThrow('read-only file system')
        })
    })

    describe('fetchServiceConfigs', () => {
        it('populates config on each service in parallel', async () => {
            node.services = [{ id: 'a' }, { id: 'b' }]
            node.sshService.exec.mockImplementation((cmd) => {
                if (cmd.includes('a.yaml')) return Promise.resolve(ok('id: a'))
                if (cmd.includes('b.yaml')) return Promise.resolve(ok('id: b'))
                return Promise.resolve(fail())
            })
            await node.fetchServiceConfigs()
            expect(node.services[0].config).toEqual({ id: 'a' })
            expect(node.services[1].config).toEqual({ id: 'b' })
        })
        it('fetches services first when empty', async () => {
            node.sshService.exec
                .mockResolvedValueOnce(ok('a.yaml')) // fetchServices
                .mockResolvedValueOnce(ok('id: a')) // config for a
            await node.fetchServiceConfigs()
            expect(node.services).toEqual([{ id: 'a', config: { id: 'a' } }])
        })
        it('rejects if any config fetch fails', async () => {
            node.services = [{ id: 'a' }]
            node.sshService.exec.mockResolvedValueOnce(fail('gone'))
            await expect(node.fetchServiceConfigs()).rejects.toThrow('gone')
        })
    })

    describe('fetchSetups', () => {
        beforeEach(() => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
        })
        it('parses multisetup.yaml into an array of setups', async () => {
            const yaml = [
                'setup-eth:',
                '  name: ethSetup1',
                '  network: hoodi',
                '  color: default',
                '  type: ETH',
                '  services:',
                '    - svc-a',
                '    - svc-b',
                'setup-common:',
                '  name: commonServices',
                '  network: default',
                '  type: common',
                '  services:',
                '    - svc-c',
            ].join('\n')
            node.sshService.exec.mockResolvedValueOnce(ok(yaml))
            const setups = await node.fetchSetups()
            expect(node.sshService.exec.mock.calls[0][0]).toContain('/etc/stereum/multisetup.yaml')
            expect(setups).toHaveLength(2)
            expect(setups[0]).toMatchObject({ id: 'setup-eth', name: 'ethSetup1', network: 'hoodi', type: 'ETH', services: ['svc-a', 'svc-b'] })
            expect(setups[1]).toMatchObject({ id: 'setup-common', type: 'common', services: ['svc-c'] })
        })
        it('returns [] when multisetup.yaml is absent (cat rc 1)', async () => {
            node.sshService.exec.mockResolvedValueOnce(fail('No such file'))
            expect(await node.fetchSetups()).toEqual([])
        })
        it('returns [] on empty output', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('   '))
            expect(await node.fetchSetups()).toEqual([])
        })
        it('caches; refresh=true re-reads', async () => {
            node.sshService.exec.mockResolvedValue(ok('x:\n  name: s\n  services: []'))
            await node.fetchSetups()
            await node.fetchSetups()
            expect(node.sshService.exec).toHaveBeenCalledTimes(1)
            await node.fetchSetups(true)
            expect(node.sshService.exec).toHaveBeenCalledTimes(2)
        })
    })

    describe('toDTO', () => {
        it('returns full DTO including container state merged into services', async () => {
            node.sshService.SSHParams.name = 'host1'
            const svcId = 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa'
            node.sshService.exec.mockImplementation((cmd) => {
                if (cmd.includes('stereum.yaml')) return Promise.resolve(ok('stereum_settings:\n  settings:\n    controls_install_path: /opt/stereum'))
                if (cmd.startsWith('ls /etc/stereum/services')) return Promise.resolve(ok(`${svcId}.yaml`))
                if (cmd.includes(`${svcId}.yaml`)) return Promise.resolve(ok(`id: ${svcId}\nservice: GethService`))
                if (cmd.startsWith('docker ps')) {
                    return Promise.resolve(ok(JSON.stringify({ Names: `stereum-${svcId}`, State: 'running', Status: 'Up', Image: 'geth' })))
                }
                return Promise.resolve(fail('unexpected: ' + cmd))
            })
            const dto = await node.toDTO()
            expect(dto.id).toBe(node.id)
            expect(dto.name).toBe('host1')
            expect(dto.settings.stereum_settings.settings.controls_install_path).toBe('/opt/stereum')
            expect(dto.services).toHaveLength(1)
            expect(dto.services[0].container).toEqual({ state: 'running', status: 'Up', image: 'geth' })
        })
        it('sets container=null for services with no matching docker entry', async () => {
            node.sshService.exec.mockImplementation((cmd) => {
                if (cmd.includes('stereum.yaml')) return Promise.resolve(ok('a: 1'))
                if (cmd.startsWith('ls')) return Promise.resolve(ok('xxxx.yaml'))
                if (cmd.includes('xxxx.yaml')) return Promise.resolve(ok('id: xxxx'))
                if (cmd.startsWith('docker')) return Promise.resolve(ok(''))
                return Promise.resolve(fail())
            })
            const dto = await node.toDTO()
            expect(dto.services[0].container).toBeNull()
        })
        it('annotates each service with its setup and includes setups[]', async () => {
            const svcId = 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa'
            node.sshService.exec.mockImplementation((cmd) => {
                if (cmd.includes('multisetup.yaml')) return Promise.resolve(ok(`s1:\n  name: ethSetup1\n  network: hoodi\n  type: ETH\n  services:\n    - ${svcId}`))
                if (cmd.includes('stereum.yaml')) return Promise.resolve(ok('stereum_settings:\n  settings:\n    controls_install_path: /opt/stereum'))
                if (cmd.startsWith('ls /etc/stereum/services')) return Promise.resolve(ok(`${svcId}.yaml`))
                if (cmd.includes(`${svcId}.yaml`)) return Promise.resolve(ok(`id: ${svcId}\nservice: GethService`))
                if (cmd.startsWith('docker ps')) return Promise.resolve(ok(''))
                return Promise.resolve(fail('unexpected: ' + cmd))
            })
            const dto = await node.toDTO()
            expect(dto.setups).toHaveLength(1)
            expect(dto.services[0].setup).toMatchObject({ id: 's1', name: 'ethSetup1', network: 'hoodi', type: 'ETH' })
        })
    })

    describe('start/stop/restart Service', () => {
        beforeEach(() => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec.mockResolvedValue(ok('ok'))
        })
        it('startService passes state=started', async () => {
            await node.startService('svc-1')
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('"state":"started"')
            expect(cmd).toContain('"id":"svc-1"')
            expect(cmd).toContain('stereum_role')
            expect(cmd).toContain('manage-service')
        })
        it('stopService passes state=stopped', async () => {
            await node.stopService('svc-1')
            expect(node.sshService.exec.mock.calls[0][0]).toContain('"state":"stopped"')
        })
        it('restartService passes state=restarted', async () => {
            await node.restartService('svc-1')
            expect(node.sshService.exec.mock.calls[0][0]).toContain('"state":"restarted"')
        })
    })

    describe('resyncService', () => {
        const ID = 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa'
        // Find the sshService.exec call that performed the data-dir wipe.
        const wipeCall = () => node.sshService.exec.mock.calls.find((c) => c[0].includes('rm -rf'))

        beforeEach(() => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
        })

        function mockConfig(yaml) {
            node.sshService.exec.mockImplementation((cmd) => {
                if (cmd.includes(`cat /etc/stereum/services/${ID}.yaml`)) return Promise.resolve(ok(yaml))
                return Promise.resolve(ok())
            })
        }

        it('CL: stops, wipes the beacon dir, rewrites the checkpoint flag, then starts - in order', async () => {
            mockConfig([
                `id: ${ID}`,
                'service: LighthouseBeaconService',
                'command:',
                '  - --datadir=/opt/app/beacon',
                'volumes:',
                `  - /opt/stereum/lighthouse-${ID}/engine.jwt:/engine.jwt`,
                `  - /opt/stereum/lighthouse-${ID}/beacon:/opt/app/beacon`,
            ].join('\n'))
            const stop = vi.spyOn(node, 'stopService').mockResolvedValue()
            const start = vi.spyOn(node, 'startService').mockResolvedValue()
            const write = vi.spyOn(node, 'writeServiceConfig').mockResolvedValue()

            await node.resyncService(ID, 'https://checkpoint.example')

            const wipe = wipeCall()
            expect(wipe[0]).toBe(`sh -c 'rm -rf '/opt/stereum/lighthouse-${ID}/beacon'/*'`)
            expect(wipe[1]).toBe(true) // sudo
            // Order: stop -> (reversible) config write -> (irreversible) wipe -> start.
            const wipeOrder = node.sshService.exec.mock.invocationCallOrder[node.sshService.exec.mock.calls.indexOf(wipe)]
            expect(stop.mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[0])
            expect(write.mock.invocationCallOrder[0]).toBeLessThan(wipeOrder)
            expect(wipeOrder).toBeLessThan(start.mock.invocationCallOrder[0])

            const writtenYaml = write.mock.calls[0][1]
            expect(writtenYaml).toContain('--checkpoint-sync-url=https://checkpoint.example')
        })

        it('CL genesis (no url): adds the insecure-genesis flag', async () => {
            mockConfig([
                `id: ${ID}`,
                'service: LighthouseBeaconService',
                'command:',
                '  - --datadir=/opt/app/beacon',
                'volumes:',
                `  - /opt/stereum/lighthouse-${ID}/beacon:/opt/app/beacon`,
            ].join('\n'))
            vi.spyOn(node, 'stopService').mockResolvedValue()
            vi.spyOn(node, 'startService').mockResolvedValue()
            const write = vi.spyOn(node, 'writeServiceConfig').mockResolvedValue()

            await node.resyncService(ID, null)
            expect(write.mock.calls[0][1]).toContain('--allow-insecure-genesis-sync')
        })

        it('EL: wipes and restarts but never writes config', async () => {
            mockConfig([
                `id: ${ID}`,
                'service: GethService',
                'command:',
                '  - --datadir=/opt/data/geth',
                'volumes:',
                `  - /opt/stereum/geth-${ID}/data:/opt/data/geth`,
            ].join('\n'))
            vi.spyOn(node, 'stopService').mockResolvedValue()
            vi.spyOn(node, 'startService').mockResolvedValue()
            const write = vi.spyOn(node, 'writeServiceConfig').mockResolvedValue()

            await node.resyncService(ID, null)
            expect(wipeCall()[0]).toBe(`sh -c 'rm -rf '/opt/stereum/geth-${ID}/data'/*'`)
            expect(write).not.toHaveBeenCalled()
        })

        it('aborts before any stop/wipe when the data dir is unsafe/unresolved', async () => {
            // Volume maps to "/" as host - resolveDataDir returns it, isSafeDataDir must reject.
            mockConfig([
                `id: ${ID}`,
                'service: GethService',
                'volumes:',
                '  - /:/opt/data/geth',
            ].join('\n'))
            const stop = vi.spyOn(node, 'stopService').mockResolvedValue()

            await expect(node.resyncService(ID, null)).rejects.toThrow(/unsafe or unresolved/)
            expect(stop).not.toHaveBeenCalled()
            expect(wipeCall()).toBeUndefined()
        })

        it('aborts for a non-resyncable service type', async () => {
            mockConfig([`id: ${ID}`, 'service: FlashbotsMevBoostService'].join('\n'))
            const stop = vi.spyOn(node, 'stopService').mockResolvedValue()
            await expect(node.resyncService(ID, null)).rejects.toThrow(/not resyncable/)
            expect(stop).not.toHaveBeenCalled()
        })
    })

    describe('runPlaybook', () => {
        it('throws when controls_install_path missing', async () => {
            node.settings = { stereum_settings: { settings: {} } }
            await expect(node.runPlaybook('manage-service')).rejects.toThrow(/controls_install_path/)
        })
        it('fetches settings if not loaded', async () => {
            node.sshService.exec
                .mockResolvedValueOnce(ok('stereum_settings:\n  settings:\n    controls_install_path: /opt/stereum'))
                .mockResolvedValueOnce(ok('done')) // playbook
                .mockResolvedValueOnce(ok('')) // structured-log read
            await node.runPlaybook('update-services')
            // fetchSettings + playbook + log read
            expect(node.sshService.exec).toHaveBeenCalledTimes(3)
        })
        it('builds an ansible-playbook command with extra-vars and the controls path', async () => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec.mockResolvedValueOnce(ok('done'))
            await node.runPlaybook('update-services', { foo: 'bar' })
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('ansible-playbook')
            expect(cmd).toContain('/opt/stereum/ansible/controls/genericPlaybook.yaml')
            expect(cmd).toContain('--extra-vars')
            expect(cmd).toContain('"stereum_role":"update-services"')
            expect(cmd).toContain('"foo":"bar"')
        })
        it('escapes single quotes in extra-vars', async () => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec.mockResolvedValueOnce(ok('done'))
            await node.runPlaybook('manage-service', { x: "it's broken" })
            const cmd = node.sshService.exec.mock.calls[0][0]
            // Single quotes inside the JSON must be escaped using the '"'"' trick
            expect(cmd).toContain(`'"'"'`)
        })
        it('uses sudo (useSudo=true) for the exec call', async () => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec.mockResolvedValueOnce(ok('done'))
            await node.runPlaybook('manage-service')
            expect(node.sshService.exec.mock.calls[0][1]).toBe(true)
        })
        it('treats rc=null as success (e.g. signal termination ignored)', async () => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec.mockResolvedValueOnce({ rc: null, stdout: 'fine', stderr: '' })
            await expect(node.runPlaybook('manage-service')).resolves.toBeDefined()
        })
        it('throws on rc != 0', async () => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec.mockResolvedValueOnce({ rc: 2, stdout: '', stderr: 'fail' })
            await expect(node.runPlaybook('manage-service')).rejects.toThrow('fail')
        })
        it('sets a per-run ANSIBLE_LOG_FOLDER and reads the structured log into response.log', async () => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec
                .mockResolvedValueOnce(ok('PLAY RECAP (no structured blocks on stdout)')) // playbook
                .mockResolvedValueOnce(ok('TASK: Start\nACTION: docker_container\nCATEGORY: OK')) // log read
            const res = await node.runPlaybook('manage-service')

            const cmd = node.sshService.exec.mock.calls[0][0]
            const folder = cmd.match(/ANSIBLE_LOG_FOLDER=(\S+)/)[1]
            expect(folder).toMatch(/^\/tmp\/stereum-lite-/)
            // log read + cleanup run in one sudo sh -c
            const readCmd = node.sshService.exec.mock.calls[1][0]
            expect(readCmd).toContain(`cat ${folder}/*`)
            expect(readCmd).toContain(`rm -rf ${folder}`)
            expect(res.log).toContain('CATEGORY: OK')
        })
        it('attaches the structured log to the error on failure', async () => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec
                .mockResolvedValueOnce({ rc: 2, stdout: '', stderr: 'boom' }) // playbook
                .mockResolvedValueOnce(ok('TASK: Bad\nACTION: x\nCATEGORY: FAILED')) // log read
            let caught
            try { await node.runPlaybook('manage-service') } catch (e) { caught = e }
            expect(caught.message).toBe('boom')
            expect(caught.log).toContain('CATEGORY: FAILED')
        })
        it('swallows a failed log read (response.log = "")', async () => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec
                .mockResolvedValueOnce(ok('done')) // playbook
                .mockRejectedValueOnce(new Error('cat failed')) // log read throws
            const res = await node.runPlaybook('manage-service')
            expect(res.log).toBe('')
        })
        it('reports parsed sub-tasks to the task-context reporter on completion', async () => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec
                .mockResolvedValueOnce(ok('PLAY RECAP')) // playbook
                .mockResolvedValueOnce(ok('TASK: Final\nACTION: a\nCATEGORY: OK')) // final log read
            const reports = []
            const reporter = { begin: () => 0, report: (seg, subs) => reports.push(subs) }
            await taskContext.run(reporter, () => node.runPlaybook('manage-service'))
            expect(reports.at(-1)).toEqual([expect.objectContaining({ name: 'Final', status: 'OK' })])
        })
        it('claims a reporter segment only when inside a task context', async () => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec.mockResolvedValue(ok('done'))
            // No context: must not throw and must not poll (just playbook + final read).
            await node.runPlaybook('manage-service')
            expect(node.sshService.exec).toHaveBeenCalledTimes(2)
        })
    })

    describe('disconnect', () => {
        it('delegates to sshService.disconnect', () => {
            node.disconnect()
            expect(node.sshService.disconnect).toHaveBeenCalledTimes(1)
        })
    })

    describe('reconnect', () => {
        it('delegates to sshService.reconnect and returns its result', async () => {
            node.sshService.reconnect.mockResolvedValueOnce(true)
            const r = await node.reconnect()
            expect(r).toBe(true)
            expect(node.sshService.reconnect).toHaveBeenCalledTimes(1)
        })
    })

    describe('fetchControlsCommit', () => {
        beforeEach(() => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
        })
        it('runs git rev-parse HEAD against <controls>/ansible and returns the trimmed commit', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('  deadbeef0123456789abcdef0123456789abcdef\n'))
            const c = await node.fetchControlsCommit()
            expect(c).toBe('deadbeef0123456789abcdef0123456789abcdef')
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('/opt/stereum/ansible')
            expect(cmd).toContain('rev-parse HEAD')
            // Fallback to bare controls path is part of the same command
            expect(cmd).toContain('/opt/stereum')
        })
        it('lazy-loads settings when not yet fetched', async () => {
            node.settings = null
            node.sshService.exec
                .mockResolvedValueOnce(ok('stereum_settings:\n  settings:\n    controls_install_path: /opt/stereum'))
                .mockResolvedValueOnce(ok('abc123'))
            const c = await node.fetchControlsCommit()
            expect(c).toBe('abc123')
            expect(node.sshService.exec).toHaveBeenCalledTimes(2)
        })
        it('throws when controls_install_path is missing', async () => {
            node.settings = { stereum_settings: { settings: {} } }
            await expect(node.fetchControlsCommit()).rejects.toThrow(/controls_install_path/)
        })
        it('throws when the repo cannot be read (empty stdout)', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok(''))
            await expect(node.fetchControlsCommit()).rejects.toThrow(/not a git checkout/)
        })
        it('throws on non-zero rc with stderr', async () => {
            node.sshService.exec.mockResolvedValueOnce(fail('not a repo'))
            await expect(node.fetchControlsCommit()).rejects.toThrow('not a repo')
        })
        it('treats rc=null with non-empty stdout as success (signal-terminated child still produced output)', async () => {
            node.sshService.exec.mockResolvedValueOnce({ rc: null, stdout: 'abc\n', stderr: '' })
            await expect(node.fetchControlsCommit()).resolves.toBe('abc')
        })
    })

    describe('fetchUpgradablePackages', () => {
        it('parses apt list --upgradable output into structured objects', async () => {
            const stdout = [
                'curl/jammy-updates 7.81.0-1ubuntu1.20 amd64 [upgradable from: 7.81.0-1ubuntu1.10]',
                'libssl3/jammy-security 3.0.2-0ubuntu1.18 amd64 [upgradable from: 3.0.2-0ubuntu1.15]',
            ].join('\n')
            node.sshService.exec.mockResolvedValueOnce(ok(stdout))
            const pkgs = await node.fetchUpgradablePackages()
            expect(pkgs).toEqual([
                { name: 'curl', newVersion: '7.81.0-1ubuntu1.20', currentVersion: '7.81.0-1ubuntu1.10' },
                { name: 'libssl3', newVersion: '3.0.2-0ubuntu1.18', currentVersion: '3.0.2-0ubuntu1.15' },
            ])
        })
        it('returns an empty array when nothing is upgradable', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok(''))
            await expect(node.fetchUpgradablePackages()).resolves.toEqual([])
        })
        it('ignores lines that do not match the apt format (e.g. "Listing..." headers)', async () => {
            const stdout = [
                'Listing...',
                'random noise',
                'curl/jammy 1.0 amd64 [upgradable from: 0.9]',
            ].join('\n')
            node.sshService.exec.mockResolvedValueOnce(ok(stdout))
            const pkgs = await node.fetchUpgradablePackages()
            expect(pkgs).toEqual([{ name: 'curl', newVersion: '1.0', currentVersion: '0.9' }])
        })
        it('uses the apt list command via SSH (tail trims the Listing… header)', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok(''))
            await node.fetchUpgradablePackages()
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('apt list --upgradable')
        })
        it('treats rc=null as success (apt sometimes signals exit on shutdown)', async () => {
            node.sshService.exec.mockResolvedValueOnce({ rc: null, stdout: '', stderr: '' })
            await expect(node.fetchUpgradablePackages()).resolves.toEqual([])
        })
        it('throws on non-zero rc with stderr', async () => {
            node.sshService.exec.mockResolvedValueOnce(fail('apt locked'))
            await expect(node.fetchUpgradablePackages()).rejects.toThrow('apt locked')
        })
    })

    describe('fetchOsInfo', () => {
        it('returns the trimmed PRETTY_NAME and reads /etc/os-release without sudo', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('Ubuntu 22.04.3 LTS\n'))
            const os = await node.fetchOsInfo()
            expect(os).toBe('Ubuntu 22.04.3 LTS')
            const [cmd, useSudo] = node.sshService.exec.mock.calls[0]
            expect(cmd).toContain('/etc/os-release')
            // sudo can't run the `.` builtin - must be called with useSudo=false.
            expect(useSudo).toBe(false)
        })
        it('throws when os-release yields nothing', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('   \n'))
            await expect(node.fetchOsInfo()).rejects.toThrow(/OS info not found/)
        })
        it('throws on non-zero rc with stderr', async () => {
            node.sshService.exec.mockResolvedValueOnce(fail('nope'))
            await expect(node.fetchOsInfo()).rejects.toThrow('nope')
        })
    })

    describe('fetchSystemMetrics', () => {
        it('runs the metrics command WITHOUT a sh -c wrapper and without sudo', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('#cores\n4\n'))
            await node.fetchSystemMetrics()
            const [cmd, useSudo] = node.sshService.exec.mock.calls[0]
            // sh -c wrapping breaks - the command contains literal single quotes.
            expect(cmd.startsWith('sh -c')).toBe(false)
            expect(cmd).toContain('/proc/stat')
            expect(cmd).toContain('/proc/meminfo')
            expect(useSudo).toBe(false)
        })
        it('parses into a metrics DTO', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok('#cores\n8\n#load\n1.5 1 1\n'))
            const m = await node.fetchSystemMetrics()
            expect(m.cpu.cores).toBe(8)
            expect(m.cpu.load1).toBe(1.5)
        })
        it('throws on non-zero rc', async () => {
            node.sshService.exec.mockResolvedValueOnce(fail('no /proc'))
            await expect(node.fetchSystemMetrics()).rejects.toThrow('no /proc')
        })
    })

    describe('fetchClientMetrics', () => {
        const gethId = 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa'
        beforeEach(() => {
            node.services = [{ id: gethId, config: { service: 'GethService' } }]
        })
        it('probes running clients via a docker curl sidecar on the stereum network (with sudo)', async () => {
            node.sshService.exec
                .mockResolvedValueOnce(ok(`{"Names":"stereum-${gethId}","State":"running","Status":"Up","Image":"geth"}`)) // fetchContainerStatuses
                .mockResolvedValueOnce(ok(`===${gethId}===\n{"id":1,"result":false}\n\n{"id":2,"result":"0x2a"}\n`)) // docker run probe
            const r = await node.fetchClientMetrics()
            const [cmd, useSudo] = node.sshService.exec.mock.calls[1]
            expect(cmd).toContain('docker run --rm --network stereum')
            expect(cmd).toContain('curlimages/curl')
            expect(useSudo).toBe(true)
            expect(r[gethId]).toMatchObject({ role: 'execution', syncing: false, peers: 42 })
        })
        it('returns {} without a docker run when no client is running', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok(`{"Names":"stereum-${gethId}","State":"exited","Status":"Exited","Image":"geth"}`))
            const r = await node.fetchClientMetrics()
            expect(r).toEqual({})
            expect(node.sshService.exec).toHaveBeenCalledTimes(1) // only the container-status read
        })

        it('queries Prometheus for beacon sync when a running PrometheusService is present', async () => {
            const lhId = 'cccccccc-0000-0000-0000-cccccccccccc'
            const promId = 'dddddddd-0000-0000-0000-dddddddddddd'
            node.services = [
                { id: lhId, config: { service: 'LighthouseBeaconService' } },
                { id: promId, config: { service: 'PrometheusService' } },
            ]
            node.sshService.exec
                .mockResolvedValueOnce(ok(`{"Names":"stereum-${lhId}","State":"running","Status":"Up","Image":"lh"}\n{"Names":"stereum-${promId}","State":"running","Status":"Up","Image":"prom"}`))
                .mockResolvedValueOnce(ok(''))
            await node.fetchClientMetrics()
            const cmd = node.sshService.exec.mock.calls[1][0]
            expect(cmd).toContain(`http://stereum-${promId}:9090/api/v1/query`)
        })
    })

    describe('fetchDiskBreakdown', () => {
        const gethId = 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa'
        beforeEach(() => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.services = [{ id: gethId, config: { service: 'GethService', volumes: [`/opt/stereum/geth-${gethId}/data:/d`] } }]
        })
        it('runs du + df over the controls path with a long idle timeout (sudo)', async () => {
            node.sshService.exec.mockResolvedValueOnce(ok(`600\t/opt/stereum/geth-${gethId}/data\n#df\n/opt/stereum 1000 800`))
            const r = await node.fetchDiskBreakdown()
            const [cmd, useSudo, opts] = node.sshService.exec.mock.calls[0]
            expect(cmd).toContain('du -sb')
            expect(cmd).toContain("df -B1 --output=target,size,used '/opt/stereum'")
            expect(useSudo).toBe(true)
            expect(opts.timeoutMs).toBeGreaterThanOrEqual(60_000)
            expect(r.services[0]).toMatchObject({ id: gethId, bytes: 600 })
            expect(r.totalBytes).toBe(1000)
        })
        it('falls back to / when no controls path is set', async () => {
            node.settings = { stereum_settings: { settings: {} } }
            node.sshService.exec.mockResolvedValueOnce(ok('#df\n/ 1000 400'))
            await node.fetchDiskBreakdown()
            expect(node.sshService.exec.mock.calls[0][0]).toContain("df -B1 --output=target,size,used '/'")
        })
    })

    describe('streamServiceLogs', () => {
        it('runs docker logs -f against the stereum-<uuid> container and forwards callbacks', async () => {
            const onLine = vi.fn(), onClose = vi.fn()
            const handle = { abort: vi.fn() }
            node.sshService.execStream.mockResolvedValueOnce(handle)
            const r = await node.streamServiceLogs('svc-1', { tail: 50, onLine, onClose })
            expect(r).toBe(handle)
            const [cmd, opts] = node.sshService.execStream.mock.calls[0]
            expect(cmd).toBe('docker logs -f --tail 50 stereum-svc-1')
            expect(opts.onLine).toBe(onLine)
            expect(opts.onClose).toBe(onClose)
        })

        it('defaults tail to 200', async () => {
            await node.streamServiceLogs('svc-1', { onLine: () => {} })
            expect(node.sshService.execStream.mock.calls[0][0]).toContain('--tail 200')
        })

        it('coerces invalid tail values to the default', async () => {
            await node.streamServiceLogs('svc-1', { tail: -5, onLine: () => {} })
            expect(node.sshService.execStream.mock.calls[0][0]).toContain('--tail 200')

            await node.streamServiceLogs('svc-1', { tail: 'lots', onLine: () => {} })
            expect(node.sshService.execStream.mock.calls[1][0]).toContain('--tail 200')

            await node.streamServiceLogs('svc-1', { tail: 1.7, onLine: () => {} })
            expect(node.sshService.execStream.mock.calls[2][0]).toContain('--tail 1 ')
        })
    })

    describe('update playbook wrappers', () => {
        beforeEach(() => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
            node.sshService.exec.mockResolvedValue(ok('done'))
        })

        it('updateOS runs update-os with no extra vars', async () => {
            await node.updateOS()
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('"stereum_role":"update-os"')
            expect(cmd).not.toContain('"stereum":')
        })

        it('updateStereum runs update-stereum with no extra vars', async () => {
            await node.updateStereum()
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('"stereum_role":"update-stereum"')
            expect(cmd).not.toContain('"stereum":')
        })

        it('updatePackage passes stereum.update_package.name', async () => {
            await node.updatePackage('curl')
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('"stereum_role":"update-package"')
            expect(cmd).toContain('"update_package":{"name":"curl"}')
        })

        it('updateServices with no ids omits services_to_update entirely', async () => {
            await node._runServicesUpdate()
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('"stereum_role":"update-services"')
            expect(cmd).not.toContain('services_to_update')
        })

        it('updateServices with empty array also omits services_to_update', async () => {
            await node._runServicesUpdate([])
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).not.toContain('services_to_update')
        })

        it('updateServices with a single id forwards it as a top-level string', async () => {
            await node._runServicesUpdate(['svc-a'])
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('"services_to_update":"svc-a"')
            expect(cmd).not.toContain('stereum_args')
        })

        it('updateServices with multiple ids forwards them as a top-level array', async () => {
            await node._runServicesUpdate(['svc-a', 'svc-b'])
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('"services_to_update":["svc-a","svc-b"]')
            expect(cmd).not.toContain('stereum_args')
        })

        it('updateServices restarts services changed during its window plus a 10s buffer', async () => {
            vi.spyOn(node, '_timestamp').mockReturnValueOnce(3000).mockReturnValueOnce(3015)
            const coreSpy = vi.spyOn(node, '_runServicesUpdate').mockResolvedValue()
            const restartSpy = vi.spyOn(node, 'restartChangedServices').mockResolvedValue([{ serviceId: 'svc-a', ok: true }])
            const restarted = await node.updateServices(['svc-a'])
            expect(coreSpy).toHaveBeenCalledWith(['svc-a'])
            expect(restartSpy).toHaveBeenCalledWith(25, { prune: true })
            expect(restarted).toEqual([{ serviceId: 'svc-a', ok: true }])
        })

        it('updateStereum runs both update-stereum and update-changes', async () => {
            vi.spyOn(node, 'restartChangedServices').mockResolvedValue([])
            await node.updateStereum()
            const cmds = node.sshService.exec.mock.calls.map(c => c[0])
            expect(cmds.some(c => c.includes('"stereum_role":"update-stereum"'))).toBe(true)
            expect(cmds.some(c => c.includes('"stereum_role":"update-changes"'))).toBe(true)
        })

        it('updateStereum with a commit pins override_gitcommit', async () => {
            vi.spyOn(node, 'restartChangedServices').mockResolvedValue([])
            await node.updateStereum('abc123')
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('"stereum_role":"update-stereum"')
            expect(cmd).toContain('"override_gitcommit":"abc123"')
        })

        it('updateStereum without a commit omits override_gitcommit', async () => {
            vi.spyOn(node, 'restartChangedServices').mockResolvedValue([])
            await node.updateStereum()
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).not.toContain('override_gitcommit')
        })

        it('updateStereum restarts services changed during its window plus a 10s buffer', async () => {
            vi.spyOn(node, '_timestamp').mockReturnValueOnce(2000).mockReturnValueOnce(2020)
            vi.spyOn(node, '_runStereumUpdate').mockResolvedValue()
            const restartSpy = vi.spyOn(node, 'restartChangedServices').mockResolvedValue([{ serviceId: 'svc', ok: true }])
            const restarted = await node.updateStereum('c1')
            expect(node._runStereumUpdate).toHaveBeenCalledWith('c1')
            expect(restartSpy).toHaveBeenCalledWith(30, { prune: true })
            expect(restarted).toEqual([{ serviceId: 'svc', ok: true }])
        })

        it('runAllUpdates updates stereum then services and returns elapsed seconds', async () => {
            vi.spyOn(node, '_timestamp').mockReturnValueOnce(1000).mockReturnValueOnce(1042)
            const stereumSpy = vi.spyOn(node, '_runStereumUpdate')
            const servicesSpy = vi.spyOn(node, '_runServicesUpdate')
            const elapsed = await node.runAllUpdates('c1')
            expect(stereumSpy).toHaveBeenCalledWith('c1')
            expect(servicesSpy).toHaveBeenCalled()
            expect(elapsed).toBe(42)
        })

        it('runAllUpdates does not restart mid-sequence (single restart left to runFullUpdate)', async () => {
            vi.spyOn(node, '_runStereumUpdate').mockResolvedValue()
            vi.spyOn(node, '_runServicesUpdate').mockResolvedValue()
            const restartSpy = vi.spyOn(node, 'restartChangedServices')
            await node.runAllUpdates()
            expect(restartSpy).not.toHaveBeenCalled()
        })

        it('runFullUpdate restarts services changed during the window plus a 10s buffer', async () => {
            vi.spyOn(node, '_timestamp').mockReturnValueOnce(1000).mockReturnValueOnce(1030)
            vi.spyOn(node, '_runStereumUpdate').mockResolvedValue()
            vi.spyOn(node, '_runServicesUpdate').mockResolvedValue()
            const restartSpy = vi.spyOn(node, 'restartChangedServices').mockResolvedValue([{ serviceId: 'x', ok: true }])
            const result = await node.runFullUpdate('c1')
            expect(restartSpy).toHaveBeenCalledWith(40, { prune: true })
            expect(result).toEqual({ elapsed: 30, restarted: [{ serviceId: 'x', ok: true }] })
        })
    })

    describe('restartChangedServices', () => {
        beforeEach(() => {
            node.settings = { stereum_settings: { settings: { controls_install_path: '/opt/stereum' } } }
        })

        it('findChangedServiceIds scopes the find to the timeframe and parses filenames to ids', async () => {
            node.sshService.exec.mockResolvedValue(ok('aaa.yaml\nbbb.yaml\n'))
            const ids = await node.findChangedServiceIds(30)
            const cmd = node.sshService.exec.mock.calls[0][0]
            expect(cmd).toContain('find /etc/stereum/services')
            expect(cmd).toContain('-newermt "30 seconds ago"')
            expect(ids).toEqual(['aaa', 'bbb'])
        })

        it('rejects a non-positive or non-numeric timeframe', async () => {
            await expect(node.findChangedServiceIds(0)).rejects.toThrow(/positive/)
            await expect(node.findChangedServiceIds(-5)).rejects.toThrow(/positive/)
            await expect(node.findChangedServiceIds('abc')).rejects.toThrow(/positive/)
        })

        it('restarts every changed service and prunes by default', async () => {
            node.sshService.exec.mockImplementation(async (cmd) => {
                if (cmd.includes('find /etc/stereum/services')) return ok('svc-a.yaml\nsvc-b.yaml\n')
                return ok('done')
            })
            const restartSpy = vi.spyOn(node, 'restartService')
            const pruneSpy = vi.spyOn(node, 'pruneDocker')
            const results = await node.restartChangedServices(60)
            expect(restartSpy).toHaveBeenCalledTimes(2)
            expect(restartSpy).toHaveBeenCalledWith('svc-a')
            expect(restartSpy).toHaveBeenCalledWith('svc-b')
            expect(pruneSpy).toHaveBeenCalledTimes(1)
            expect(results).toEqual([
                { serviceId: 'svc-a', ok: true },
                { serviceId: 'svc-b', ok: true },
            ])
        })

        it('prune removes unused images and volumes (mirrors the role)', async () => {
            node.sshService.exec.mockImplementation(async (cmd) => {
                if (cmd.includes('find /etc/stereum/services')) return ok('svc-a.yaml\n')
                return ok('done')
            })
            await node.restartChangedServices(60)
            const pruneCall = node.sshService.exec.mock.calls.find(c => c[0].includes('docker system prune'))
            expect(pruneCall[0]).toContain('docker system prune -af --volumes')
        })

        it('skips restarts and prune when nothing changed', async () => {
            node.sshService.exec.mockResolvedValue(ok('\n'))
            const pruneSpy = vi.spyOn(node, 'pruneDocker')
            const results = await node.restartChangedServices(60)
            expect(results).toEqual([])
            expect(pruneSpy).not.toHaveBeenCalled()
        })

        it('can skip the prune step', async () => {
            node.sshService.exec.mockImplementation(async (cmd) => {
                if (cmd.includes('find /etc/stereum/services')) return ok('svc-a.yaml\n')
                return ok('done')
            })
            const pruneSpy = vi.spyOn(node, 'pruneDocker')
            await node.restartChangedServices(60, { prune: false })
            expect(pruneSpy).not.toHaveBeenCalled()
        })

        it('captures a failed restart without aborting the others', async () => {
            node.sshService.exec.mockImplementation(async (cmd) => {
                if (cmd.includes('find /etc/stereum/services')) return ok('good.yaml\nbad.yaml\n')
                return ok('done')
            })
            vi.spyOn(node, 'restartService').mockImplementation(async (id) => {
                if (id === 'bad') throw new Error('restart blew up')
                return ok('done')
            })
            const results = await node.restartChangedServices(60)
            expect(results).toContainEqual({ serviceId: 'good', ok: true })
            expect(results).toContainEqual({ serviceId: 'bad', ok: false, error: 'restart blew up' })
        })
    })

    describe('DVT behind a validator client', () => {
        const LH = (beacon) => `service: LighthouseValidatorService\ncommand:\n  - --http\n  - --beacon-nodes=${beacon}\n`
        const PK = '0x' + 'a'.repeat(96)
        const SHARE = '0x' + 'c'.repeat(96)
        const DV = '0x' + 'd'.repeat(96)
        const setupNode = (beacon) => {
            node.setups = []
            node.services = [{ id: 'vc', config: YAML_PARSE(LH(beacon)) }]
        }
        // Minimal YAML for the configs above (the module under test parses real YAML elsewhere).
        const YAML_PARSE = (text) => ({
            service: 'LighthouseValidatorService',
            command: text.split('\n').filter((l) => l.startsWith('  - ')).map((l) => l.slice(4)),
        })
        const probeOut = (base, version, code = 200) =>
            `===DVT_PROBE===${base}\n{"data":{"version":"${version}"}}\n===DVT_HTTP===${code}\n`

        it('detects a remote Charon from its node version and caches the result', async () => {
            setupNode('http://10.0.0.5:3600')
            node.sshService.exec.mockImplementation(async (cmd) => {
                if (cmd.startsWith('docker ps')) return ok('')
                return ok(probeOut('http://10.0.0.5:3600', 'obolnetwork/charon/v1.5.0-abc/amd64-linux'))
            })
            const r = await node.detectDvtBackends()
            expect(r.vc).toMatchObject({ client: 'charon', endpoint: 'http://10.0.0.5:3600', detectedBy: 'version' })
            const calls = node.sshService.exec.mock.calls.length
            await node.detectDvtBackends()
            expect(node.sshService.exec.mock.calls.length).toBe(calls)
        })

        it('leaves a solo client alone when its endpoint is a real beacon', async () => {
            setupNode('http://10.0.0.6:5052')
            node.sshService.exec.mockImplementation(async (cmd) => {
                if (cmd.startsWith('docker ps')) return ok('')
                return ok(probeOut('http://10.0.0.6:5052', 'Lighthouse/v7.1.0'))
            })
            const r = await node.detectDvtBackends()
            expect(r.vc.client).toBeNull()
            expect(r.vc.beacons).toEqual(['http://10.0.0.6:5052'])
        })

        it('refuses every write for a client behind a remote Charon', async () => {
            setupNode('http://10.0.0.5:3600')
            node.sshService.exec.mockImplementation(async (cmd) => {
                if (cmd.startsWith('cat /etc/stereum/services/vc.yaml')) return ok(LH('http://10.0.0.5:3600'))
                if (cmd.startsWith('docker ps')) return ok('')
                return ok(probeOut('http://10.0.0.5:3600', 'obolnetwork/charon/v1.5.0-abc/amd64-linux'))
            })
            const r = await node.setFeeRecipient('vc', [PK], '0x' + '1'.repeat(40))
            expect(r.ok).toBe(false)
            expect(r.error).toMatch(/Charon at http:\/\/10\.0\.0\.5:3600/)
            const exit = await node.submitVoluntaryExit('vc', [PK])
            expect(exit.ok).toBe(false)
        })

        it('refuses writes for a client sharing its setup with a local Charon', async () => {
            node.setups = [{ id: 's1', services: ['vc', 'ch'] }]
            node.services = [{ id: 'vc', config: { service: 'LighthouseValidatorService', command: [] } }, { id: 'ch', config: { service: 'CharonService' } }]
            await expect(node._dvtBehind('vc')).resolves.toMatch(/CharonService in the same setup/)
        })

        it('maps shares to distributed validators: stats via Charon, pubkeys by index on a real beacon', async () => {
            node._dvtBackends = { vc: { client: 'charon', endpoint: 'http://10.0.0.5:3600', version: 'x', detectedBy: 'version', beacons: [] } }
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://stereum-cl:5052', source: 'node' })
            const viaCharon = JSON.stringify({ data: [{ index: '42', status: 'active_ongoing', balance: '32000000000', validator: { pubkey: SHARE } }] })
            const viaBeacon = JSON.stringify({ data: [{ index: '42', status: 'active_ongoing', balance: '32000000000', validator: { pubkey: DV } }] })
            node.sshService.exec.mockImplementation(async (cmd) => {
                if (cmd.includes('10.0.0.5:3600')) return ok(`${viaCharon}\n===VSTATE_HTTP===200\n===VSTATE_CHUNK===\n`)
                return ok(`${viaBeacon}\n===VSTATE_HTTP===200\n===VSTATE_CHUNK===\n`)
            })
            const r = await node.getDvtValidatorStates('vc', [SHARE])
            expect(r.ok).toBe(true)
            expect(r.states[SHARE]).toMatchObject({ index: 42, status: 'Active' })
            expect(r.dvByShare).toEqual({ [SHARE]: DV })
            expect(r.source).toBe('node')
            // the index lookup went to the real beacon, asking by index
            const lookup = node.sshService.exec.mock.calls.map((c) => c[0]).find((c) => c.includes('stereum-cl'))
            expect(lookup).toContain('"ids":["42"]')
        })

        it('without a real beacon, reads the DV pubkeys through Charon via validator_identities', async () => {
            node._dvtBackends = { vc: { client: 'charon', endpoint: 'http://10.0.0.5:3600', version: 'x', detectedBy: 'version', beacons: [] } }
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://10.0.0.5:3600', source: 'validator-config' })
            const viaCharon = JSON.stringify({ data: [{ index: '42', status: 'active_ongoing', validator: { pubkey: SHARE } }] })
            const identities = JSON.stringify({ data: [{ index: '42', pubkey: DV, activation_epoch: '0' }] })
            node.sshService.exec.mockImplementation(async (cmd) => {
                if (cmd.includes('validator_identities')) return ok(`${identities}\n===VSTATE_HTTP===200\n===VID_CHUNK===\n`)
                return ok(`${viaCharon}\n===VSTATE_HTTP===200\n===VSTATE_CHUNK===\n`)
            })
            const r = await node.getDvtValidatorStates('vc', [SHARE])
            expect(r.ok).toBe(true)
            expect(r.dvByShare).toEqual({ [SHARE]: DV })
            expect(r.source).toBe('dvt-passthrough')
            expect(r.base).toBe('http://10.0.0.5:3600')
            const call = node.sshService.exec.mock.calls.map((c) => c[0]).find((c) => c.includes('validator_identities'))
            expect(call).toContain('["42"]') // the sidecar wrapper escapes the surrounding quotes
        })

        it('keeps the Charon stats and reports why when no route can resolve the pubkeys', async () => {
            node._dvtBackends = { vc: { client: 'charon', endpoint: 'http://10.0.0.5:3600', version: 'x', detectedBy: 'version', beacons: [] } }
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://10.0.0.5:3600', source: 'validator-config' })
            const viaCharon = JSON.stringify({ data: [{ index: '42', status: 'active_ongoing', validator: { pubkey: SHARE } }] })
            node.sshService.exec.mockImplementation(async (cmd) => {
                if (cmd.includes('validator_identities')) return ok(`{"code":404}\n===VSTATE_HTTP===404\n===VID_CHUNK===\n`)
                return ok(`${viaCharon}\n===VSTATE_HTTP===200\n===VSTATE_CHUNK===\n`)
            })
            const r = await node.getDvtValidatorStates('vc', [SHARE])
            expect(r.ok).toBe(true)
            expect(r.states[SHARE]).toMatchObject({ index: 42, status: 'Active' })
            expect(r.dvByShare).toEqual({})
            expect(r.lookupError).toMatch(/validator_identities/)
        })
    })

    describe('validator settings (fee recipient / graffiti)', () => {
        // A solo client: the DVT gate (tested on its own below) says "not behind a DVT client".
        beforeEach(() => { vi.spyOn(node, '_dvtBehind').mockResolvedValue(null) })
        const VC_YAML = 'service: LighthouseValidatorService\ncommand:\n  - --http\n'
        // Real-shaped BLS pubkeys: 0x + 96 hex. The code validates this before building a URL
        // path from them, so short stand-ins would not exercise the real path.
        const PK_A = '0x' + 'a'.repeat(96)
        const PK_B = '0x' + 'b'.repeat(96)

        it('sends the bearer token over stdin, never on the command line', async () => {
            const calls = []
            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                calls.push({ cmd, input: opts?.input })
                if (calls.length === 1) return ok(VC_YAML)
                if (calls.length === 2) return ok('SUPERSECRET\n')
                return ok(`===KM_RESP:${PK_A}:202===\n`)
            })
            await node.setFeeRecipient('svc', [PK_A], '0x' + '1'.repeat(40))
            const sidecar = calls[calls.length - 1]
            expect(sidecar.cmd).not.toContain('SUPERSECRET')
            expect(sidecar.input).toContain('SUPERSECRET')
        })

        it('rejects a malformed fee recipient before touching the node', async () => {
            node.sshService.exec = vi.fn(async () => ok(VC_YAML))
            const r = await node.setFeeRecipient('svc', [PK_A], '0xnope')
            expect(r.ok).toBe(false)
            expect(r.error).toContain('valid execution address')
        })

        it('rejects graffiti longer than 32 bytes, counting bytes not characters', async () => {
            node.sshService.exec = vi.fn(async () => ok(VC_YAML))
            const r = await node.setGraffiti('svc', [PK_A], '\u{1F680}'.repeat(9))
            expect(r.ok).toBe(false)
            expect(r.error).toContain('32 bytes')
        })

        it('reports per-key outcomes independently on a partial failure', async () => {
            let call = 0
            node.sshService.exec = vi.fn(async () => {
                const i = call++
                if (i === 0) return ok(VC_YAML)
                if (i === 1) return ok('TOKEN')
                return ok(`===KM_RESP:${PK_A}:202===\n{"message":"locked"}\n===KM_RESP:${PK_B}:403===\n`)
            })
            const r = await node.setFeeRecipient('svc', [PK_A, PK_B], '0x' + '1'.repeat(40))
            expect(r.ok).toBe(true)
            expect(r.results[PK_A]).toEqual({ ok: true })
            expect(r.results[PK_B].ok).toBe(false)
            expect(r.results[PK_B].error).toContain('locked')
        })

        it('accepts Prysm 200 where the spec says 202', async () => {
            let call = 0
            node.sshService.exec = vi.fn(async () => {
                const i = call++
                if (i === 0) return ok(VC_YAML)
                if (i === 1) return ok('TOKEN')
                return ok(`===KM_RESP:${PK_A}:200===\n`)
            })
            const r = await node.setGraffiti('svc', [PK_A], 'hi')
            expect(r.results[PK_A].ok).toBe(true)
        })

        it('treats 404 on a clear as success but as a failure on a set', async () => {
            const respond = (code) => async (cmd, sudo, opts) => {
                if (!opts?.input && !cmd.includes('docker run')) return ok(VC_YAML)
                if (cmd.startsWith('docker exec')) return ok('TOKEN')
                return ok(`===KM_RESP:${PK_A}:${code}===\n`)
            }
            node.sshService.exec = vi.fn(respond(404))
            const cleared = await node.setGraffiti('svc', [PK_A], null)
            expect(cleared.results[PK_A].ok).toBe(true)

            node.sshService.exec = vi.fn(respond(404))
            const set = await node.setGraffiti('svc', [PK_A], 'hi')
            expect(set.results[PK_A].ok).toBe(false)
        })

        it('flags a key the client never answered for rather than calling it a success', async () => {
            let call = 0
            node.sshService.exec = vi.fn(async () => {
                const i = call++
                if (i === 0) return ok(VC_YAML)
                if (i === 1) return ok('TOKEN')
                return ok(`===KM_RESP:${PK_A}:202===\n`)   // PK_B missing entirely
            })
            const r = await node.setFeeRecipient('svc', [PK_A, PK_B], '0x' + '1'.repeat(40))
            expect(r.results[PK_A].ok).toBe(true)
            expect(r.results[PK_B]).toEqual({ ok: false, error: 'No response from the client' })
        })

        it('never builds a request from a malformed pubkey', async () => {
            let call = 0
            const seen = []
            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                const i = call++
                if (i === 0) return ok(VC_YAML)
                if (i === 1) return ok('TOKEN')
                seen.push(opts?.input)
                return ok(`===KM_RESP:${PK_A}:202===\n`)
            })
            const r = await node.setFeeRecipient('svc', [PK_A, '0xnope/../evil'], '0x' + '1'.repeat(40))
            expect(seen[0]).not.toContain('evil')
            // The skipped key is reported as unwritten, never silently as a success.
            expect(r.results['0xnope/../evil']).toEqual({ ok: false, error: 'No response from the client' })
        })

        it('refuses to act on a service that is not a keymanager client', async () => {
            node.sshService.exec = vi.fn(async () => ok('service: GethService\n'))
            const r = await node.setFeeRecipient('svc', [PK_A], '0x' + '1'.repeat(40))
            expect(r.ok).toBe(false)
            expect(r.error).toContain('does not support')
        })

        it('reads settings and reports graffiti as unsupported on an older client', async () => {
            let call = 0
            node.sshService.exec = vi.fn(async () => {
                const i = call++
                if (i === 0) return ok(VC_YAML)
                if (i === 1) return ok('TOKEN')
                if (i === 2) return ok(`{"data":{"ethaddress":"0xfee"}}\n===KM_RESP:${PK_A}:200===\n`)
                if (i === 3) return ok('TOKEN')
                return ok(`\n===KM_RESP:${PK_A}:404===\n`)   // no graffiti route on this build
            })
            const r = await node.getValidatorSettings('svc', [PK_A])
            expect(r.ok).toBe(true)
            expect(r.settings[PK_A].feeRecipient).toBe('0xfee')
            expect(r.graffitiSupported).toBe(false)
        })

        it('reports a 202 whose body is an error as a failure', async () => {
            let call = 0
            node.sshService.exec = vi.fn(async () => {
                const i = call++
                if (i === 0) return ok(VC_YAML)
                if (i === 1) return ok('TOKEN')
                return ok(`{"code":400,"message":"BAD_REQUEST: refused"}\n===KM_RESP:${PK_A}:202===\n`)
            })
            const r = await node.setFeeRecipient('svc', [PK_A], '0x' + '1'.repeat(40))
            expect(r.results[PK_A].ok).toBe(false)
            expect(r.results[PK_A].error).toContain('refused')
        })

        describe('Lighthouse graffiti file', () => {
            const LH_YAML = [
                'service: LighthouseValidatorService',
                'command:',
                '  - --http',
                '  - --graffiti-file=/opt/app/graffitis/graffitis.yaml',
                'volumes:',
                '  - /opt/stereum/lh/graffitis:/opt/app/graffitis',
            ].join('\n') + '\n'
            const FILE = '/opt/stereum/lh/graffitis/graffitis.yaml'

            it('writes the file over stdin instead of calling the keymanager', async () => {
                const calls = []
                node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                    calls.push({ cmd, input: opts?.input })
                    if (calls.length === 1) return ok(LH_YAML)
                    if (cmd.startsWith('cat ')) return ok(`default: Stereum\n${PK_B}: theirs\n`)
                    return ok('')
                })
                const r = await node.setGraffiti('svc', [PK_A], "it's mine")
                expect(r.ok).toBe(true)
                expect(r.results[PK_A]).toEqual({ ok: true })
                expect(calls.some((c) => c.cmd.includes('docker'))).toBe(false)
                const write = calls.find((c) => c.cmd.startsWith('tee '))
                expect(write.cmd).toBe(`tee '${FILE}' > /dev/null`)
                expect(write.cmd).not.toContain('mine')
                expect(write.input).toBe(`default: Stereum\n${PK_B}: theirs\n${PK_A}: it's mine\n`)
            })

            it('removes the key line on a clear', async () => {
                const calls = []
                node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                    calls.push({ cmd, input: opts?.input })
                    if (calls.length === 1) return ok(LH_YAML)
                    if (cmd.startsWith('cat ')) return ok(`default: Stereum\n${PK_A}: mine\n`)
                    return ok('')
                })
                const r = await node.setGraffiti('svc', [PK_A], null)
                expect(r.results[PK_A].ok).toBe(true)
                expect(calls.find((c) => c.cmd.startsWith('tee ')).input).toBe('default: Stereum\n')
            })

            it('fails every key when the write fails', async () => {
                node.sshService.exec = vi.fn(async (cmd) => {
                    if (cmd.startsWith('cat ') && !cmd.includes(FILE)) return ok(LH_YAML)
                    if (cmd.startsWith('tee ')) return { rc: 1, stdout: '', stderr: 'read-only file system' }
                    if (cmd.startsWith('cat ')) return ok('')
                    return ok(LH_YAML)
                })
                const r = await node.setGraffiti('svc', [PK_A, PK_B], 'x')
                expect(r.results[PK_A].ok).toBe(false)
                expect(r.results[PK_B].error).toContain('read-only')
            })

            it('reads graffiti from the file and keeps graffiti supported', async () => {
                let call = 0
                node.sshService.exec = vi.fn(async (cmd) => {
                    const i = call++
                    if (i === 0) return ok(LH_YAML)
                    if (i === 1) return ok('TOKEN')
                    if (i === 2) return ok(`{"data":{"ethaddress":"0xfee"}}\n===KM_RESP:${PK_A}:200===\n{"data":{"ethaddress":"0xfee"}}\n===KM_RESP:${PK_B}:200===\n`)
                    if (cmd.startsWith('cat ')) return ok(`default: Stereum\n${PK_A}: mine\n`)
                    throw new Error('unexpected call: ' + cmd)
                })
                const r = await node.getValidatorSettings('svc', [PK_A, PK_B])
                expect(r.graffitiSupported).toBe(true)
                expect(r.settings[PK_A].graffiti).toBe('mine')
                expect(r.settings[PK_B].graffiti).toBe('Stereum')
            })
        })

        it('rejects a graffiti with a newline before touching the node', async () => {
            node.sshService.exec = vi.fn(async () => ok(VC_YAML))
            const r = await node.setGraffiti('svc', [PK_A], 'a\nb')
            expect(r.ok).toBe(false)
            expect(r.error).toContain('control characters')
            expect(node.sshService.exec).not.toHaveBeenCalled()
        })

        it('does not fire a request at all when no keys are selected', async () => {
            node.sshService.exec = vi.fn(async () => ok(VC_YAML))
            const r = await node.setFeeRecipient('svc', [], '0x' + '1'.repeat(40))
            expect(r.ok).toBe(false)
            expect(r.error).toContain('No keys selected')
        })
    })

    describe('deleteValidatorKeys', () => {
        // A solo client: the DVT gate (tested on its own below) says "not behind a DVT client".
        beforeEach(() => { vi.spyOn(node, '_dvtBehind').mockResolvedValue(null) })
        const VC_YAML = 'service: LighthouseValidatorService\ncommand:\n  - --http\n'
        const PK_A = '0x' + 'a'.repeat(96)
        const PK_B = '0x' + 'b'.repeat(96)
        const PROTECTION = JSON.stringify({ metadata: { interchange_format_version: '5' }, data: [{ pubkey: PK_A }] })

        function wireDelete(responseBody, httpCode = 200) {
            let call = 0
            node.sshService.exec = vi.fn(async () => {
                const i = call++
                if (i === 0) return ok(VC_YAML)
                if (i === 1) return ok('TOKEN')
                return ok(`${responseBody}\n${httpCode}`)
            })
        }

        it('returns the protection record alongside per-key statuses', async () => {
            wireDelete(JSON.stringify({ data: [{ status: 'deleted' }], slashing_protection: PROTECTION }))
            const r = await node.deleteValidatorKeys('svc', [PK_A])
            expect(r.ok).toBe(true)
            expect(r.results[0]).toMatchObject({ pubkey: PK_A, status: 'deleted' })
            // Reduced to EIP-3076 minimal form, same keys.
            expect(JSON.parse(r.slashingProtection).data.map((d) => d.pubkey)).toEqual([PK_A])
            expect(r.complete).toBe(true)
        })

        it('flags keys the client could not stop signing', async () => {
            wireDelete(JSON.stringify({
                data: [{ status: 'deleted' }, { status: 'error', message: 'busy' }],
                slashing_protection: PROTECTION,
            }))
            const r = await node.deleteValidatorKeys('svc', [PK_A, PK_B])
            expect(r.failed).toEqual([PK_B])
        })

        it('reports an incomplete record when a removed key has no history in it', async () => {
            wireDelete(JSON.stringify({
                data: [{ status: 'deleted' }, { status: 'deleted' }],
                slashing_protection: PROTECTION,   // only covers 0xaaa
            }))
            const r = await node.deleteValidatorKeys('svc', [PK_A, PK_B])
            expect(r.complete).toBe(false)
        })

        it('does not count a not_found key against protection completeness', async () => {
            wireDelete(JSON.stringify({
                data: [{ status: 'deleted' }, { status: 'not_found' }],
                slashing_protection: PROTECTION,
            }))
            const r = await node.deleteValidatorKeys('svc', [PK_A, PK_B])
            expect(r.notFound).toEqual([PK_B])
            expect(r.complete).toBe(true)
        })

        it('surfaces a non-200 verbatim instead of pretending keys were removed', async () => {
            wireDelete(JSON.stringify({ message: 'token invalid' }), 403)
            const r = await node.deleteValidatorKeys('svc', [PK_A])
            expect(r.ok).toBe(false)
            expect(r.error).toContain('token invalid')
        })

        it('sends the pubkeys in the request body, over stdin', async () => {
            const calls = []
            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                calls.push({ cmd, input: opts?.input })
                if (calls.length === 1) return ok(VC_YAML)
                if (calls.length === 2) return ok('TOKEN')
                return ok(JSON.stringify({ data: [{ status: 'deleted' }], slashing_protection: PROTECTION }) + '\n200')
            })
            await node.deleteValidatorKeys('svc', [PK_A])
            const sidecar = calls.find((c) => c.input?.includes('request = "DELETE"'))
            expect(sidecar).toBeTruthy()
            expect(sidecar.input).toContain(PK_A)
        })

        it('refuses without keys or on a non-keymanager service', async () => {
            node.sshService.exec = vi.fn(async () => ok(VC_YAML))
            expect((await node.deleteValidatorKeys('svc', [])).error).toContain('No keys selected')
            node.sshService.exec = vi.fn(async () => ok('service: GethService\n'))
            expect((await node.deleteValidatorKeys('svc', [PK_A])).error).toContain('does not support')
        })
    })

    describe('chunked removal and import', () => {
        const VC_YAML = 'service: LighthouseValidatorService\nnetwork: mainnet\ncommand:\n  - --http\n'
        const key = (i) => '0x' + i.toString(16).padStart(96, '0')
        const keystore = (pubkey) => JSON.stringify({ pubkey: pubkey.replace(/^0x/, ''), crypto: {} })
        const ROOT = '0x4b363db94e286120d76eb905340fdd4e54bfe9f06bf33ff6cf5ad27f511bfe95'
        const CTX = `{"data":{"genesis_validators_root":"${ROOT}"}}\n===BCTX===\n{"data":{"head_slot":"32000"}}`
        // The 0x pubkeys a keymanager request carried (keystores carry bare hex).
        const keysIn = (input) => [...input.matchAll(/0x[0-9a-f]{96}/g)].map((m) => m[0])

        function wire({ answer, ctx = CTX } = {}) {
            const requests = []
            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                if (cmd.includes('cat /etc/stereum/services/')) return ok(VC_YAML)
                if (cmd.startsWith('docker exec')) return ok('TOKEN')
                if (cmd.includes('beacon/genesis')) return ok(ctx)
                if (opts?.input?.includes('/eth/v1/keystores')) {
                    requests.push(opts.input)
                    return ok(answer(opts.input, requests.length))
                }
                return ok('')
            })
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://beacon:5052', source: 'node' })
            // Solo client, nothing signing elsewhere: those gates are tested on their own.
            vi.spyOn(node, '_dvtBehind').mockResolvedValue(null)
            vi.spyOn(node, 'checkKeysOnChain').mockResolvedValue({ ok: true, results: {}, counts: { unknown: 0 } })
            return requests
        }
        const protection = (keys) => JSON.stringify({
            metadata: { interchange_format_version: '5', genesis_validators_root: ROOT },
            data: keys.map((pubkey) => ({ pubkey, signed_blocks: [{ slot: '5' }, { slot: '9' }], signed_attestations: [] })),
        })
        const deleted = (input) => {
            const sent = keysIn(input)
            return JSON.stringify({ data: sent.map(() => ({ status: 'deleted' })), slashing_protection: protection(sent) }) + '\n200'
        }

        it('deletes in chunks of 20 and joins their protection records', async () => {
            const keys = Array.from({ length: 25 }, (_, i) => key(i + 1))
            const requests = wire({ answer: deleted })
            const r = await node.deleteValidatorKeys('svc', keys)
            expect(requests.map((i) => keysIn(i).length)).toEqual([20, 5])
            expect(r.ok).toBe(true)
            expect(r.results).toHaveLength(25)
            expect(JSON.parse(r.slashingProtection).data).toHaveLength(25)
            expect(r.complete).toBe(true)
        })

        it('reduces the record to minimal form and keeps a copy on the node', async () => {
            const keys = [key(1)]
            wire({ answer: deleted })
            const r = await node.deleteValidatorKeys('svc', keys)
            const record = JSON.parse(r.slashingProtection)
            expect(record.data[0].signed_blocks).toEqual([{ slot: '9' }])
            expect(r.protectionStats).toMatchObject({ validators: 1, blocks: 2, maxSlot: '9' })
            const copy = node.sshService.exec.mock.calls.find(([cmd]) => cmd.includes('/etc/stereum/slashing-protection'))
            expect(copy[0]).toMatch(/cat > \/etc\/stereum\/slashing-protection\/svc-\d+\.json\.tmp && mv -f/)
            expect(copy[2].input).toBe(r.slashingProtection)
            expect(r.savedOnNode).toMatch(/^\/etc\/stereum\/slashing-protection\/svc-\d+\.json$/)
        })

        it('keeps a record with JSON numbers, and the raw answer when it cannot be read', async () => {
            const keys = [key(1)]
            const numeric = JSON.stringify({ metadata: { interchange_format_version: '5', genesis_validators_root: ROOT }, data: [{ pubkey: keys[0], signed_blocks: [{ slot: 7 }], signed_attestations: [] }] })
            wire({ answer: () => JSON.stringify({ data: [{ status: 'deleted' }], slashing_protection: numeric }) + '\n200' })
            expect(JSON.parse((await node.deleteValidatorKeys('svc', keys)).slashingProtection).data[0].signed_blocks).toEqual([{ slot: '7' }])

            const odd = JSON.stringify({ metadata: { interchange_format_version: '5' }, data: [{ pubkey: keys[0], signed_blocks: [{ slot: 'x' }] }] })
            wire({ answer: () => JSON.stringify({ data: [{ status: 'deleted' }], slashing_protection: odd }) + '\n200' })
            expect((await node.deleteValidatorKeys('svc', keys)).slashingProtection).toBe(odd)
        })

        it('still returns the record when the copy on the node fails', async () => {
            const keys = [key(1)]
            wire({ answer: deleted })
            const exec = node.sshService.exec
            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => (cmd.includes('slashing-protection/') ? { rc: 1, stdout: '', stderr: 'read-only' } : exec(cmd, sudo, opts)))
            const r = await node.deleteValidatorKeys('svc', keys)
            expect(r.ok).toBe(true)
            expect(r.slashingProtection).toBeTruthy()
            expect(r.savedOnNode).toBeNull()
            expect(r.savedOnNodeError).toBe('read-only')
        })

        it('marks a later failed chunk as errors instead of dropping it', async () => {
            const keys = Array.from({ length: 25 }, (_, i) => key(i + 1))
            wire({ answer: (input, n) => (n === 2 ? '{"message":"out of memory"}\n500' : deleted(input)) })
            const r = await node.deleteValidatorKeys('svc', keys)
            expect(r.ok).toBe(true)
            expect(r.failed).toHaveLength(5)
            expect(r.results[24].message).toContain('out of memory')
        })

        it("imports in chunks with only each chunk's keys in minimal protection", async () => {
            const keys = Array.from({ length: 60 }, (_, i) => key(i + 1))
            const requests = wire({
                answer: (input) => JSON.stringify({ data: [...new Set(keysIn(input))].map(() => ({ status: 'imported' })) }) + '\n200',
            })
            const r = await node.importValidatorKeys('svc', keys.map(keystore), keys.map(() => 'pw'), protection(keys))
            expect(r.ok).toBe(true)
            expect(r.results).toHaveLength(60)
            expect(requests).toHaveLength(2)
            expect(keysIn(requests[1])).toEqual(keys.slice(50))
            // minimal form: only the highest slot survives (the config escapes the nested JSON)
            expect(requests[0]).toMatch(/slot[\\"]+:[\\"]+9[\\"]/)
            expect(requests[0]).not.toMatch(/slot[\\"]+:[\\"]+5[\\"]/)
        })

        it('checks against the known root when no beacon answers, and warns when there is none', async () => {
            const keys = [key(1)]
            const requests = wire({ ctx: 'nothing', answer: () => '{"data":[{"status":"imported"}]}\n200' })
            const r = await node.importValidatorKeys('svc', keys.map(keystore), ['pw'], protection(keys))
            expect(r.ok).toBe(true)
            expect(requests).toHaveLength(1)
            expect(r.warnings.join(' ')).toMatch(/known genesis root of mainnet/)

            // Wrong chain is still caught through the known root.
            const other = protection(keys).replace(ROOT, '0x' + 'd'.repeat(64))
            expect((await node.importValidatorKeys('svc', keys.map(keystore), ['pw'], other)).error).toMatch(/Wrong chain/)

            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                if (cmd.includes('cat /etc/stereum/services/')) return ok('service: LighthouseValidatorService\nnetwork: devnet\ncommand:\n  - --http\n')
                if (cmd.startsWith('docker exec')) return ok('TOKEN')
                if (opts?.input?.includes('/eth/v1/keystores')) return ok('{"data":[{"status":"imported"}]}\n200')
                return ok('nothing')
            })
            const unchecked = await node.importValidatorKeys('svc', keys.map(keystore), ['pw'], protection(keys))
            expect(unchecked.ok).toBe(true)
            expect(unchecked.warnings.join(' ')).toMatch(/no known genesis root/)
        })
    })

    describe('Prysm wallet bootstrap', () => {
        const PRYSM_YAML = [
            'service: PrysmValidatorService',
            'network: hoodi',
            'command:',
            '  - --http-host=0.0.0.0',
            '  - --http-port=7500',
            'volumes:',
            '  - /opt/stereum/p/data/wallets:/opt/app/data/wallets',
            '  - /opt/stereum/p/data/passwords:/opt/app/data/passwords',
        ].join('\n') + '\n'
        const keystore = JSON.stringify({ pubkey: 'a'.repeat(96), crypto: {} })

        function wire(walletState) {
            const calls = []
            let listed = 0
            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                calls.push({ cmd, input: opts?.input })
                if (cmd.includes('cat /etc/stereum/services/')) return ok(PRYSM_YAML)
                if (cmd.includes('WALLET_READY')) return ok(walletState)
                if (cmd.includes('auth-token')) return ok('header\nTOKEN')
                if (opts?.input?.includes('request = "GET"')) return ok(++listed > 1 ? '{"data":[]}\n200' : '\n000')
                if (opts?.input?.includes('/eth/v1/keystores')) return ok('{"data":[{"status":"imported"}]}\n200')
                return ok('')
            })
            node.restartService = vi.fn(async () => ({}))
            node._sleep = vi.fn(async () => {})
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://beacon:5052', source: 'node' })
            vi.spyOn(node, '_dvtBehind').mockResolvedValue(null)
            vi.spyOn(node, 'checkKeysOnChain').mockResolvedValue({ ok: true, results: {}, counts: { unknown: 0 } })
            return calls
        }
        const run = () => node.importValidatorKeys('svc', [keystore], ['pw'], null)

        it('creates the wallet, restarts Prysm and waits for its keymanager before importing', async () => {
            const calls = wire('WALLET_MISSING')
            const r = await run()
            expect(r.ok).toBe(true)
            const password = calls.find((c) => c.cmd.startsWith('tee '))
            expect(password.cmd).not.toMatch(/[0-9a-f]{48}/)
            expect(password.input).toMatch(/^[0-9a-f]{48}\n$/)
            expect(calls.some((c) => c.cmd.includes('wallet create') && c.cmd.includes('--hoodi'))).toBe(true)
            expect(node.restartService).toHaveBeenCalledWith('svc')
            expect(node._sleep).toHaveBeenCalledTimes(1)
            const createdAt = calls.findIndex((c) => c.cmd.includes('wallet create'))
            const importedAt = calls.findIndex((c) => c.input?.includes('request = "POST"'))
            expect(importedAt).toBeGreaterThan(createdAt)
        })

        it('leaves an existing wallet alone', async () => {
            const calls = wire('WALLET_READY')
            expect((await run()).ok).toBe(true)
            expect(calls.some((c) => c.cmd.includes('wallet create'))).toBe(false)
            expect(node.restartService).not.toHaveBeenCalled()
        })

        it('refuses a wallet whose password file is gone rather than overwrite it', async () => {
            const calls = wire('WALLET_ORPHAN')
            const r = await run()
            expect(r.ok).toBe(false)
            expect(r.error).toMatch(/password file is missing/)
            expect(calls.some((c) => c.cmd.startsWith('tee '))).toBe(false)
        })

        it('lists no keys instead of an error while Prysm has no wallet', async () => {
            node.sshService.exec = vi.fn(async (cmd) => {
                if (cmd.includes('cat /etc/stereum/services/')) return ok(PRYSM_YAML)
                if (cmd.includes('auth-token')) return ok('TOKEN')
                return ok('{"message":"Prysm Wallet not initialized. Please create a new wallet."}\n503')
            })
            const r = await node.listValidators('svc')
            expect(r).toEqual({ ok: true, keys: [], walletMissing: true })
        })
    })

    describe('importValidatorKeys', () => {
        // A solo client with keys that are not signing anywhere: the DVT gate and the on-chain
        // activity check (both tested on their own) pass.
        beforeEach(() => {
            vi.spyOn(node, '_dvtBehind').mockResolvedValue(null)
            vi.spyOn(node, 'checkKeysOnChain').mockResolvedValue({ ok: true, results: {}, counts: { active: 0, unknown: 0 } })
        })

        it('refuses keys that signed on chain in the checked epochs', async () => {
            wire()
            node.checkKeysOnChain.mockResolvedValueOnce({
                ok: true, counts: { active: 1, unknown: 0 },
                results: { [PK_A]: { verdict: 'active', index: 42, signedIn: [99], uncheckedEpochs: [] } },
            })
            const r = await node.importValidatorKeys('svc', [keystore(PK_A)], ['pw'], null)
            expect(r.ok).toBe(false)
            expect(r.error).toMatch(/signing on chain right now/)
            expect(r.error).toContain('validator 42, epoch 99')
            expect(node.sshService.exec.mock.calls.some((c) => c[2]?.input?.includes('/eth/v1/keystores'))).toBe(false)
        })

        it('imports when activity could not be checked, and says so in the result', async () => {
            wire({ keymanagerBody: '{"data":[{"status":"imported"}]}' })
            node.checkKeysOnChain.mockResolvedValue({ ok: false, error: 'Beacon node did not answer' })
            const r = await node.importValidatorKeys('svc', [keystore(PK_A)], ['pw'], null)
            expect(r.ok).toBe(true)
            expect(r.warnings.join(' ')).toContain('could not be checked (Beacon node did not answer)')
        })
        const VC_YAML = 'service: LighthouseValidatorService\ncommand:\n  - --http\n'
        const PK_A = '0x' + 'a'.repeat(96)
        const keystore = (pubkey) => JSON.stringify({ pubkey: pubkey.replace(/^0x/, ''), crypto: {} })
        const BEACON_CTX = '{"data":{"genesis_validators_root":"0xbeef"}}\n===BCTX===\n{"data":{"head_slot":"32000","is_syncing":false,"is_optimistic":false}}'

        // Dispatch on the command, not on call order: the real sequence includes service discovery,
        // and an index-based mock silently feeds the wrong payload to the wrong reader.
        function wire({ keymanagerBody = '', keymanagerCode = 200 } = {}) {
            const inputs = []
            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                if (opts?.input) inputs.push(opts.input)
                if (cmd.includes('cat /etc/stereum/services/')) return ok(VC_YAML)
                if (cmd.startsWith('docker exec') || cmd.includes(' docker exec')) return ok('TOKEN')
                if (opts?.input?.includes('/eth/v1/beacon/genesis') || cmd.includes('beacon/genesis')) return ok(BEACON_CTX)
                return ok(`${keymanagerBody}\n${keymanagerCode}`)
            })
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://beacon:5052', source: 'node' })
            return inputs
        }

        it('gives curl a time limit that grows with the batch, not a flat 20s', async () => {
            const inputs = wire({ keymanagerBody: '{"data":[{"status":"imported"},{"status":"imported"}]}' })
            await node.importValidatorKeys('svc', [keystore(PK_A), keystore('0x' + 'b'.repeat(96))], ['pw', 'pw'], null)
            const req = inputs.find((i) => i.includes('/eth/v1/keystores'))
            // 60s + 15s per keystore = 90s for the exec, curl 5s under it
            expect(req).toContain('max-time = "85"')
            expect(importTimeoutMs(2)).toBe(90_000)
            expect(importTimeoutMs(10_000)).toBe(30 * 60_000)
        })

        it('reports a curl timeout as "may still be importing", not as an unreachable client', async () => {
            wire()
            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                if (cmd.includes('cat /etc/stereum/services/')) return ok(VC_YAML)
                if (cmd.startsWith('docker exec') || cmd.includes(' docker exec')) return ok('TOKEN')
                if (opts?.input?.includes('/eth/v1/keystores')) return { rc: 28, stdout: '\n000', stderr: 'curl: (28) Operation timed out after 75001 milliseconds with 0 bytes received' }
                return ok('')
            })
            const r = await node.importValidatorKeys('svc', [keystore(PK_A)], ['pw'], null)
            expect(r.ok).toBe(false)
            expect(r.timedOut).toBe(true)
            expect(r.error).toContain('may still be running')
            expect(r.error).not.toContain('unreachable')
        })

        it('restores 0600 on a Prysm wallet before importing, and leaves other clients alone', async () => {
            const PRYSM_YAML = 'service: PrysmValidatorService\ncommand:\n  - --http-host=0.0.0.0\n  - --http-port=7500\nvolumes:\n  - /opt/stereum/prysm-x/data/wallets:/opt/app/data/wallets\n'
            const calls = []
            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                calls.push(opts?.input?.includes('/eth/v1/keystores') ? 'POST keystores' : cmd)
                if (cmd.includes('cat /etc/stereum/services/')) return ok(PRYSM_YAML)
                if (cmd.includes('auth-token')) return ok('header\nTOKEN\n')
                if (opts?.input?.includes('/eth/v1/keystores')) return ok('{"data":[{"status":"imported"}]}\n200')
                return ok('')
            })
            const r = await node.importValidatorKeys('svc', [keystore(PK_A)], ['pw'], null)
            expect(r.ok).toBe(true)
            const fix = calls.findIndex((c) => String(c).includes('chmod 600'))
            expect(fix).toBeGreaterThan(-1)
            expect(calls[fix]).toContain('/opt/stereum/prysm-x/data/wallets/direct/accounts')
            expect(fix).toBeLessThan(calls.indexOf('POST keystores'))

            const inputs = wire({ keymanagerBody: '{"data":[{"status":"imported"}]}' })
            await node.importValidatorKeys('svc', [keystore(PK_A)], ['pw'], null)
            expect(node.sshService.exec.mock.calls.some((c) => String(c[0]).includes('chmod 600'))).toBe(false)
            expect(inputs.length).toBeGreaterThan(0)
        })

        it('imports without a protection file, with a warning instead of a confirmation', async () => {
            wire({ keymanagerBody: '{"data":[{"status":"imported"}]}' })
            const r = await node.importValidatorKeys('svc', [keystore(PK_A)], ['pw'], null)
            expect(r.ok).toBe(true)
            expect(r.warnings.join(' ')).toContain('without a slashing protection file')
        })

        it('refuses when passwords and keystores do not line up', async () => {
            wire()
            const r = await node.importValidatorKeys('svc', [keystore(PK_A), keystore(PK_A)], ['pw'], null)
            expect(r.ok).toBe(false)
            expect(r.error).toContain('exactly one password')
        })

        it('blocks a protection file from another chain', async () => {
            const protection = JSON.stringify({
                metadata: { interchange_format_version: '5', genesis_validators_root: '0xdead' },
                data: [{ pubkey: PK_A, signed_blocks: [], signed_attestations: [] }],
            })
            const inputs = wire()
            const r = await node.importValidatorKeys('svc', [keystore(PK_A)], ['pw'], protection)
            expect(r.ok).toBe(false)
            expect(r.error).toContain('Wrong chain')
            // Refused before anything was sent to the client.
            expect(inputs.some((i) => i.includes('/eth/v1/keystores'))).toBe(false)
        })

        it('sends keystores and passwords over stdin and reports per-key status', async () => {
            const inputs = wire({ keymanagerBody: JSON.stringify({ data: [{ status: 'imported' }] }) })
            const r = await node.importValidatorKeys('svc', [keystore(PK_A)], ['hunter2'], null)
            expect(r.ok).toBe(true)
            expect(r.results[0]).toMatchObject({ pubkey: PK_A, status: 'imported' })
            const importCall = node.sshService.exec.mock.calls.find((c) => c[2]?.input?.includes('/eth/v1/keystores'))
            expect(importCall[0]).not.toContain('hunter2')
            expect(inputs.some((i) => i.includes('hunter2'))).toBe(true)
        })

        it('treats a status the client invented as an error, never a success', async () => {
            wire({ keymanagerBody: JSON.stringify({ data: [{ status: 'unknown' }] }) })
            const r = await node.importValidatorKeys('svc', [keystore(PK_A)], ['pw'], null)
            expect(r.results[0].status).toBe('error')
        })
    })

    describe('submitVoluntaryExit', () => {
        // A solo client: the DVT gate (tested on its own below) says "not behind a DVT client".
        beforeEach(() => { vi.spyOn(node, '_dvtBehind').mockResolvedValue(null) })
        const VC_YAML = 'service: LighthouseValidatorService\ncommand:\n  - --http\n'
        const PK_A = '0x' + 'a'.repeat(96)

        it('never signs or broadcasts for a validator that failed preflight', async () => {
            const inputs = []
            // Activated at epoch 999 with head slot 32000 (epoch 1000): only 1 epoch old, so the
            // 256-epoch activation period blocks it.
            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                if (opts?.input) inputs.push(opts.input)
                if (cmd.includes('cat /etc/stereum/services/')) return ok(VC_YAML)
                if (cmd.startsWith('docker exec')) return ok('TOKEN')
                if (opts?.input?.includes('beacon/genesis') || cmd.includes('beacon/genesis')) {
                    return ok('{"data":{"genesis_validators_root":"0xbeef"}}\n===BCTX===\n{"data":{"head_slot":"32000","is_syncing":false,"is_optimistic":false}}')
                }
                return ok(`{"data":[{"index":"1","status":"active_ongoing","balance":"32000000000","validator":{"pubkey":"${PK_A}","activation_epoch":"999","withdrawal_credentials":"0x0100"}}]}\n===VSTATE_HTTP===200\n===VSTATE_CHUNK===\n`)
            })
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://beacon:5052', source: 'node' })

            const r = await node.submitVoluntaryExit('svc', [PK_A])
            expect(r.ok).toBe(true)
            expect(r.results[PK_A].ok).toBe(false)
            expect(r.results[PK_A].error).toContain('activated too recently')
            // The irreversible part never ran.
            expect(inputs.some((i) => i.includes('voluntary_exit'))).toBe(false)
            expect(inputs.some((i) => i.includes('pool/voluntary_exits'))).toBe(false)
        })
    })

    describe('submitVoluntaryExit client and beacon guards', () => {
        const PK_A = '0x' + 'a'.repeat(96)
        const LH_YAML = 'service: LighthouseValidatorService\ncommand:\n  - --http\n'
        const PRYSM_YAML = [
            'service: PrysmValidatorService',
            'command:',
            '  - --http-host=0.0.0.0',
            '  - --http-port=7500',
            '  - --keymanager-token-file=/opt/app/data/wallets/auth-token',
            '  - --enable-beacon-rest-api',
            'volumes:',
            '  - /opt/stereum/prysm/wallets:/opt/app/data/wallets',
        ].join('\n') + '\n'
        const SPEC_MAINNET = '{"data":{"CAPELLA_FORK_EPOCH":"194048","DENEB_FORK_EPOCH":"269568"}}'
        const SPEC_HOODI = '{"data":{"CAPELLA_FORK_EPOCH":"0","DENEB_FORK_EPOCH":"0"}}'
        const syncing = (extra = '') => `{"data":{"head_slot":"32000000","is_syncing":false,"is_optimistic":false${extra}}}`
        const STATE = `{"data":[{"index":"7","status":"active_ongoing","balance":"32000000000","validator":{"pubkey":"${PK_A}","activation_epoch":"1","withdrawal_credentials":"0x0100"}}]}\n===VSTATE_HTTP===200\n===VSTATE_CHUNK===\n`
        const signed = (index) => `{"data":{"message":{"epoch":"1000000","validator_index":"${index}"},"signature":"0x${'cd'.repeat(96)}"}}\n200`

        // Wires a node answering by command content; returns the stdin configs it was sent.
        function wire({ yaml, spec = SPEC_MAINNET, syncingBody = syncing(), signedIndex = 7 }) {
            const inputs = []
            node.sshService.exec = vi.fn(async (cmd, sudo, opts) => {
                if (opts?.input) inputs.push(opts.input)
                if (cmd.includes('cat /etc/stereum/services/')) return ok(yaml)
                if (cmd.startsWith('docker exec') || cmd.includes('auth-token')) return ok('TOKEN')
                if (cmd.includes('beacon/genesis')) {
                    return ok(`{"data":{"genesis_validators_root":"0xbeef"}}\n===BCTX===\n${syncingBody}\n===BCTX===\n${spec}`)
                }
                if (opts?.input?.includes('pool/voluntary_exits')) return ok('\n200')
                if (opts?.input?.includes('voluntary_exit')) return ok(signed(signedIndex))
                return ok(STATE)
            })
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://beacon:5052', source: 'node' })
            // A solo client: the remote-Charon refusal is tested on its own.
            vi.spyOn(node, '_dvtBehind').mockResolvedValue(null)
            return inputs
        }
        const signInput = (inputs) => inputs.find((i) => i.includes('/voluntary_exit') && !i.includes('pool/'))
        const broadcast = (inputs) => inputs.some((i) => i.includes('pool/voluntary_exits'))

        it("asks Prysm to sign at Capella's epoch", async () => {
            const inputs = wire({ yaml: PRYSM_YAML })
            const r = await node.submitVoluntaryExit('svc', [PK_A])
            expect(r.results[PK_A].ok).toBe(true)
            expect(signInput(inputs)).toContain('voluntary_exit?epoch=194048')
        })

        it('leaves the epoch out for other clients', async () => {
            const inputs = wire({ yaml: LH_YAML })
            await node.submitVoluntaryExit('svc', [PK_A])
            expect(signInput(inputs)).toContain(`${PK_A}/voluntary_exit"`)
        })

        it('blocks Prysm where Deneb starts with Capella, before anything is signed', async () => {
            const inputs = wire({ yaml: PRYSM_YAML, spec: SPEC_HOODI })
            const r = await node.submitVoluntaryExit('svc', [PK_A])
            expect(r.results[PK_A].ok).toBe(false)
            expect(r.results[PK_A].error).toContain('cannot sign a valid exit')
            expect(signInput(inputs)).toBeUndefined()
        })

        it('blocks Prysm when the beacon does not report the fork epochs', async () => {
            const inputs = wire({ yaml: PRYSM_YAML, spec: 'not json' })
            const r = await node.submitVoluntaryExit('svc', [PK_A])
            expect(r.results[PK_A].ok).toBe(false)
            expect(signInput(inputs)).toBeUndefined()
        })

        it('blocks when the beacon head trails or its execution client is offline', async () => {
            let inputs = wire({ yaml: LH_YAML, syncingBody: syncing(',"sync_distance":"40"') })
            let r = await node.submitVoluntaryExit('svc', [PK_A])
            expect(r.results[PK_A].error).toMatch(/40 slots behind/)
            expect(signInput(inputs)).toBeUndefined()

            inputs = wire({ yaml: LH_YAML, syncingBody: syncing(',"el_offline":true') })
            r = await node.submitVoluntaryExit('svc', [PK_A])
            expect(r.results[PK_A].error).toMatch(/execution client offline/)
            expect(signInput(inputs)).toBeUndefined()
        })

        it('never broadcasts an exit signed for another validator', async () => {
            const inputs = wire({ yaml: LH_YAML, signedIndex: 8 })
            const r = await node.submitVoluntaryExit('svc', [PK_A])
            expect(r.results[PK_A].ok).toBe(false)
            expect(r.results[PK_A].error).toMatch(/index 8, expected 7/)
            expect(broadcast(inputs)).toBe(false)
        })
    })

    describe('_resolveBeaconBase', () => {
        const CL_ID = 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa'
        const VC_ID = 'bbbbbbbb-0000-0000-0000-bbbbbbbbbbbb'

        // Services + container states, without the fetch plumbing.
        function wire(services, containers) {
            node.services = services
            node.fetchContainerStatuses = vi.fn(async () => containers)
        }

        it('prefers a running consensus client on this node', () => {
            wire(
                [
                    { id: CL_ID, config: { service: 'LighthouseBeaconService' } },
                    { id: VC_ID, config: { service: 'LighthouseValidatorService', command: ['--beacon-nodes=http://remote:5052'] } },
                ],
                { [CL_ID]: { state: 'running' } },
            )
            return expect(node._resolveBeaconBase()).resolves.toEqual({ base: `http://stereum-${CL_ID}:5052`, source: 'node' })
        })

        it('falls back to the validator client config when the local CL is stopped', async () => {
            wire(
                [
                    { id: CL_ID, config: { service: 'LighthouseBeaconService' } },
                    {
                        id: VC_ID,
                        config: {
                            service: 'LighthouseValidatorService',
                            // Dead local CL listed first must not win over the remote one.
                            command: [`--beacon-nodes=http://stereum-${CL_ID}:5052,http://remote:5052`],
                        },
                    },
                ],
                { [CL_ID]: { state: 'exited' } },
            )
            const r = await node._resolveBeaconBase()
            expect(r).toEqual({ base: 'http://remote:5052', source: 'validator-config' })
        })

        it('falls back on a validator-only node with no consensus client at all', async () => {
            wire([{ id: VC_ID, config: { service: 'TekuValidatorService', command: ['--beacon-node-api-endpoint=https://beacon.example.com'] } }], {})
            const r = await node._resolveBeaconBase()
            expect(r).toEqual({ base: 'https://beacon.example.com', source: 'validator-config' })
        })

        it('resolves nothing when no service names a usable beacon', async () => {
            wire([{ id: VC_ID, config: { service: 'LighthouseValidatorService', command: ['--beacon-nodes=http://127.0.0.1:5052'] } }], {})
            expect(await node._resolveBeaconBase()).toEqual({ base: null, source: null })
        })
    })

    describe('getValidatorStates beacon source', () => {
        const PK_A = '0x' + 'a'.repeat(96)
        const RESPONSE = `{"data":[{"index":"7","status":"active_ongoing","balance":"32000000000","validator":{"pubkey":"${PK_A}","activation_epoch":"1","withdrawal_credentials":"0x0100"}}]}\n===VSTATE_HTTP===200\n===VSTATE_CHUNK===\n`

        it('reports the fallback source and the beacon it used', async () => {
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://remote:5052', source: 'validator-config' })
            node.sshService.exec = vi.fn(async () => ok(RESPONSE))
            const r = await node.getValidatorStates([PK_A])
            expect(r.ok).toBe(true)
            expect(r.states[PK_A].index).toBe(7)
            expect(r.source).toBe('validator-config')
            expect(r.base).toBe('http://remote:5052')
            expect(node.sshService.exec.mock.calls[0][0]).toContain('http://remote:5052')
        })

        it('an explicit override still wins over the fallback', async () => {
            const resolve = vi.spyOn(node, '_resolveBeaconBase')
            node.sshService.exec = vi.fn(async () => ok(RESPONSE))
            const r = await node.getValidatorStates([PK_A], { beaconUrl: 'http://chosen:5052' })
            expect(r.source).toBe('custom')
            expect(r.base).toBe('http://chosen:5052')
            expect(resolve).not.toHaveBeenCalled()
        })

        it('looks up keys the validators route does not know in the deposit queue', async () => {
            const PK_Q = '0x' + 'c'.repeat(96)
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://beacon:3500', source: 'node' })
            node.sshService.exec = vi.fn(async (cmd) => (cmd.includes('pending_deposits')
                ? ok(`===DQ_HTTP===200\nMATCH ${PK_Q} 913 32000000000 4110760 2058500000000\nTOTAL 942 3270500000000\n===DQ_SPEC===\n"MAX_PENDING_DEPOSITS_PER_EPOCH":"16"\n`)
                : ok(RESPONSE)))
            const r = await node.getValidatorStates([PK_A, PK_Q])
            expect(r.states[PK_A].index).toBe(7)
            expect(r.states[PK_Q]).toMatchObject({ index: null, rawStatus: 'deposit_queued', depositQueue: { position: 913, length: 942, etaEpochs: 58 } })
            expect(r.depositQueue).toEqual({ length: 942, totalEth: 3270.5 })
            // only the unknown key was looked up
            const dq = node.sshService.exec.mock.calls.map((c) => c[0]).find((c) => c.includes('pending_deposits'))
            expect(dq).toContain(PK_Q)
            expect(dq).not.toContain(PK_A)
        })

        it('skips the deposit queue when every key has a validator', async () => {
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://beacon:3500', source: 'node' })
            node.sshService.exec = vi.fn(async () => ok(RESPONSE))
            await node.getValidatorStates([PK_A])
            expect(node.sshService.exec).toHaveBeenCalledTimes(1)
        })

        it('errors naming all three sources when none resolves', async () => {
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: null, source: null })
            const r = await node.getValidatorStates([PK_A])
            expect(r.ok).toBe(false)
            expect(r.error).toMatch(/no running consensus client/i)
            expect(r.error).toMatch(/validator client/i)
            expect(r.error).toMatch(/stats beacon/i)
        })
    })

    describe('getBeaconContext', () => {
        it('reads the chain root and head epoch from the node beacon', async () => {
            node.sshService.exec = vi.fn(async () =>
                ok('{"data":{"genesis_validators_root":"0xbeef"}}\n===BCTX===\n{"data":{"head_slot":"640","is_syncing":false,"is_optimistic":false}}'))
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://beacon:5052', source: 'node' })
            const r = await node.getBeaconContext()
            expect(r.ok).toBe(true)
            expect(r.genesisValidatorsRoot).toBe('0xbeef')
            expect(r.currentEpoch).toBe(20)   // 640 / 32
            expect(r.syncing).toBe(false)
        })

        it('reports failure when the beacon answers nothing usable', async () => {
            node.sshService.exec = vi.fn(async () => ok('not json'))
            vi.spyOn(node, '_resolveBeaconBase').mockResolvedValue({ base: 'http://beacon:5052', source: 'node' })
            const r = await node.getBeaconContext()
            expect(r.ok).toBe(false)
        })
    })

    describe('toDTO status field', () => {
        it('includes the current status in the full DTO', async () => {
            node._setStatus('connected')
            node.sshService.exec.mockImplementation((cmd) => {
                if (cmd.includes('stereum.yaml')) return Promise.resolve({ rc: 0, stdout: 'a: 1', stderr: '' })
                if (cmd.startsWith('ls')) return Promise.resolve({ rc: 0, stdout: '', stderr: '' })
                if (cmd.startsWith('docker')) return Promise.resolve({ rc: 0, stdout: '', stderr: '' })
                return Promise.resolve({ rc: 0, stdout: '', stderr: '' })
            })
            const dto = await node.toDTO()
            expect(dto.status).toBe('connected')
        })
    })
})
