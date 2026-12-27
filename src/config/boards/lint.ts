// pattern-check: skip — one pure function: a device document in, plain-English diagnostics out.
//
// The shared hardware linter (boards plan §4.6, §5 item 8): the boards repo's
// `tools/check lint` and the Builder UI call it. It reads the device JSON and,
// when given, its controller and SoC from the catalog; it never reads a file.
//
//   - pin conflicts          one pin claimed twice (a side-gated part and the
//                            other half's part may share a pin)
//   - reserved pins          the controller's `reservedPins` (SWD, console…),
//                            unless `board.allowReservedPins` lists the pin
//   - USB endpoint budget    `board.usb.interfaces` against `soc.usb.endpoints`
//   - pointer interface      mouse/joystick personality needs one (F7); both
//                            USB checks run only when `board.usb.interfaces` is
//                            written, else the controller's defaults apply
//   - link transports        `communication` and a split's `link`
//
// shortcut: pins match as written (after the board's and the controller's
// label maps); "D2" and "&gpio0 4" are not known to be one pin unless a map
// says so. Upgrade when the catalog carries per-SoC pin tables.
import { type Diagnostic, type DiagnosticPath } from '../diagnostics'
import { nodeFunctions } from '../positions'
import type { ConfigKeymap } from '../types'
import type { ControllerEntry, SocEntry, SocFamily } from './types'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** Transports a link may name; `usart` falls back to `uart` where the chip has no USART. */
const LINK_TRANSPORTS = ['esb', 'usart', 'uart', 'ble', 'i2c', 'spi'] as const
/** Named in the plan, but no firmware behind them yet. */
const RESERVED_TRANSPORTS = ['ble', 'i2c', 'spi']
/** Transports that run over a named peripheral. */
const BUS_TRANSPORTS = ['usart', 'uart', 'i2c', 'spi']
const WIRELESS_PROTOCOLS = ['esb', 'ble']
const POINTER = /mouse|pointer|joystick|gamepad/i

export interface LintOptions {
    controller?: ControllerEntry
    soc?: SocEntry
    /** The SoC's family (`hasUsart`, `radio`). */
    family?: SocFamily
}

interface Claim {
    pin: string
    what: string
    path: DiagnosticPath
    /** The half it is on; undefined = every half. */
    side?: number
}

const sideNum = (v: unknown): number | undefined => (v === 'left' ? 0 : v === 'right' ? 1 : typeof v === 'number' ? v : undefined)

/** `&gpio0 4 GPIO_ACTIVE_LOW` → `&gpio0 4`; a label → what the maps say it is. */
function pinKey(raw: string, labels: Record<string, string>): string {
    const s = raw.trim()
    const r = labels[s] ?? s
    const m = /^&\s*([A-Za-z0-9_]+)\s+(\d+)/.exec(r)
    return m ? `&${m[1]} ${m[2]}` : r.toUpperCase()
}

/** Every pin a board block (the shared one, or one side's) claims. */
function claimsOf(board: Obj, base: DiagnosticPath, side: number | undefined, out: Claim[], config?: ConfigKeymap): void {
    const add = (raw: unknown, what: string, path: DiagnosticPath, own = side) => {
        const pin = str(raw)
        if (pin) out.push({ pin, what, path: [...base, ...path], side: own })
    }
    const matrix = isObj(board.matrix) ? board.matrix : {}
    // Where board-gen reads them when board.matrix has none (boardMatrix.ts).
    const ks = config?.keyboard?.hardware?.kscan
    const rows = matrix.rows ?? (ks?.type === 'matrix' ? ks.rowGpios : undefined) ?? config?.keyboard?.pins?.rows
    const cols = matrix.cols ?? (ks?.type === 'matrix' ? ks.colGpios : undefined) ?? config?.keyboard?.pins?.cols
    list(rows).forEach((p, i) => add(p, `matrix row ${i}`, ['matrix', 'rows', i]))
    list(cols).forEach((p, i) => add(p, `matrix column ${i}`, ['matrix', 'cols', i]))
    list(board.encoders).forEach((e, i) => {
        if (!isObj(e)) return
        const own = sideNum(e.side) ?? side
        add(e.a, `encoder ${i} phase A`, ['encoders', i, 'a'], own)
        add(e.b, `encoder ${i} phase B`, ['encoders', i, 'b'], own)
    })
    if (isObj(board.sensor)) {
        const own = sideNum(board.sensor.side) ?? side
        for (const k of ['cs', 'motion', 'reset'])
            add(board.sensor[k], `sensor ${k}`, ['sensor', k], own)
    }
    list(board.buttons).forEach((b, i) => isObj(b) && add(b.pin, `button ${i}`, ['buttons', i, 'pin']))
    list(board.statusLeds).forEach((l, i) => isObj(l) && add(l.pin, `status LED ${i}`, ['statusLeds', i, 'pin']))
    if (isObj(board.battery)) add(board.battery.charging, 'battery charging pin', ['battery', 'charging'])
    list(board.nodeBus).forEach((p, i) => {
        if (!isObj(p)) return
        add(p.detect, `node-bus port ${i} detect`, ['nodeBus', i, 'detect'])
        add(p.sideStrap, `node-bus port ${i} side strap`, ['nodeBus', i, 'sideStrap'])
    })
    if (isObj(board.radioLink))
        for (const k of ['cs', 'dataReady', 'reset'])
            add(board.radioLink[k], `radio link ${k}`, ['radioLink', k])
}

/** One `{label: "&gpio0 4"}` map or the other, the board's winning. */
function labelsOf(board: Obj, controller: ControllerEntry | undefined): Record<string, string> {
    const ctlPins = (controller as Obj | undefined)?.pins
    const fromCtl = isObj(ctlPins) && isObj(ctlPins.labels) ? ctlPins.labels : {}
    const out: Record<string, string> = {}
    for (const m of [fromCtl, isObj(board.pinMap) ? board.pinMap : {}])
        for (const [k, v] of Object.entries(m)) if (typeof v === 'string') out[k] = v
    return out
}

function lintPins(config: ConfigKeymap, opts: LintOptions, out: Diagnostic[]): void {
    const board: Obj = isObj(config.board) ? config.board : {}
    const labels = labelsOf(board, opts.controller)
    const claims: Claim[] = []
    claimsOf(board, ['board'], undefined, claims, config)
    list(board.sides).forEach((s, i) => {
        if (isObj(s)) claimsOf(s, ['board', 'sides', i], sideNum(s.side) ?? i, claims)
    })
    // The coprocessor's own link pins sit on this node's controller.
    const wireless = commOf(config).wireless
    if (isObj(wireless) && isObj(wireless.coproc))
        for (const k of ['cs', 'irq'])
            if (str(wireless.coproc[k])) claims.push({ pin: str(wireless.coproc[k])!, what: `coprocessor ${k}`, path: ['communication', 'wireless', 'coproc', k] })

    const seen: (Claim & { key: string })[] = []
    for (const c of claims) {
        const key = pinKey(c.pin, labels)
        const prev = seen.find((p) => p.key === key && (p.side === undefined || c.side === undefined || p.side === c.side))
        if (prev)
            out.push({
                level: 'error',
                message: `pin ${c.pin} is used twice: ${prev.what} and ${c.what}. One pin cannot do both; move one of them`,
                path: c.path,
            })
        seen.push({ ...c, key })
    }

    const allowed = new Set(list(board.allowReservedPins).map((p) => pinKey(String(p), labels)))
    const reserved = (opts.controller as Obj | undefined)?.reservedPins
    for (const r of list(reserved)) {
        if (!isObj(r) || !str(r.pin) || allowed.has(pinKey(String(r.pin), labels))) continue
        const key = pinKey(String(r.pin), labels)
        for (const c of seen.filter((s) => s.key === key))
            out.push({
                level: 'error',
                message:
                    `pin ${c.pin} (${c.what}) is reserved on this controller for ${String(r.use ?? 'the board itself')}. ` +
                    `Use another pin, or list it in board.allowReservedPins if you mean it`,
                path: c.path,
            })
    }
}

/** An interface as written: a name, or `{ name, enabled?, in?, out? }`. A HID interface takes one IN and one OUT endpoint. */
function interfacesOf(board: Obj): { name: string; in: number; out: number }[] | undefined {
    const usb = isObj(board.usb) ? board.usb : undefined
    if (!usb || !Array.isArray(usb.interfaces)) return undefined
    return usb.interfaces.flatMap((i) => {
        if (typeof i === 'string') return [{ name: i, in: 1, out: 1 }]
        if (!isObj(i) || typeof i.name !== 'string' || i.enabled === false) return []
        return [{ name: i.name, in: Number(i.in ?? 1), out: Number(i.out ?? 1) }]
    })
}

function lintUsb(config: ConfigKeymap, opts: LintOptions, out: Diagnostic[]): void {
    const board: Obj = isObj(config.board) ? config.board : {}
    const ifaces = interfacesOf(board)
    if (!ifaces) return
    const budget = opts.soc?.usb?.endpoints
    if (budget) {
        const need = { in: ifaces.reduce((n, i) => n + i.in, 0), out: ifaces.reduce((n, i) => n + i.out, 0) }
        if (need.in > budget.in || need.out > budget.out)
            out.push({
                level: 'error',
                message:
                    `${ifaces.length} USB interfaces need ${need.in} IN and ${need.out} OUT endpoints; ` +
                    `${opts.soc!.id} has ${budget.in} IN and ${budget.out} OUT (not counting endpoint 0). ` +
                    `Turn an interface off (${ifaces.map((i) => i.name).join(', ')})`,
                path: ['board', 'usb', 'interfaces'],
            })
    }
    const functions = nodeFunctions(config.node)
    const own = { pointer: /mouse|pointer/i, gamepad: /joystick|gamepad/i }
    for (const f of ['pointer', 'gamepad'] as const) {
        if (!functions.includes(f) || ifaces.some((i) => (functions.length > 1 ? own[f] : POINTER).test(i.name))) continue
        out.push({
            level: 'error',
            message:
                `a ${functions.length > 1 ? `keyboard with a ${f}` : config.node?.personality} device lists no ${f} USB interface, so it would build ` +
                `without its input and do nothing when plugged in. Add one to board.usb.interfaces`,
            path: ['board', 'usb', 'interfaces'],
        })
    }
}

const commOf = (config: ConfigKeymap): Obj => {
    const root = config as unknown as Obj
    const c = root.communication ?? (isObj(config.board) ? config.board.communication : undefined)
    return isObj(c) ? c : {}
}

function checkTransport(t: unknown, at: DiagnosticPath, what: string, opts: LintOptions, out: Diagnostic[]): void {
    if (typeof t !== 'string' || !t) {
        out.push({ level: 'error', message: `${what} names no transport. Use one of ${LINK_TRANSPORTS.join(', ')}`, path: at })
    } else if (!(LINK_TRANSPORTS as readonly string[]).includes(t)) {
        out.push({ level: 'error', message: `${what} transport "${t}" is unknown. Use one of ${LINK_TRANSPORTS.join(', ')}`, path: at })
    } else if (RESERVED_TRANSPORTS.includes(t)) {
        out.push({ level: 'warn', message: `${what} transport "${t}" is reserved for later; no firmware drives it yet`, path: at })
    } else if (t === 'usart' && opts.family?.hasUsart === false) {
        out.push({ level: 'warn', message: `${opts.soc?.id ?? opts.family.id} has no USART, so ${what} runs on a plain UART instead`, path: at })
    }
}

function lintComm(config: ConfigKeymap, opts: LintOptions, out: Diagnostic[]): void {
    const comm = commOf(config)
    const at = (...p: (string | number)[]): DiagnosticPath => ['communication', ...p]
    const bus = comm.nodeBus
    if (isObj(bus)) {
        if (bus.role !== 'main' && bus.role !== 'follower')
            out.push({ level: 'error', message: 'communication.nodeBus.role must be "main" or "follower"', path: at('nodeBus', 'role') })
        checkTransport(bus.transport, at('nodeBus', 'transport'), 'the node bus', opts, out)
        if (typeof bus.transport === 'string' && BUS_TRANSPORTS.includes(bus.transport) && !str(bus.bus))
            out.push({ level: 'error', message: `the node bus runs over ${bus.transport} but names no bus (e.g. "usart2")`, path: at('nodeBus', 'bus') })
    }
    const wl = comm.wireless
    if (isObj(wl)) {
        list(wl.protocols).forEach((p, i) => {
            if (!WIRELESS_PROTOCOLS.includes(String(p)))
                out.push({ level: 'error', message: `wireless protocol "${String(p)}" is unknown. Use esb or ble`, path: at('wireless', 'protocols', i) })
        })
        if (isObj(wl.coproc))
            for (const k of ['controller', 'bus', 'cs', 'irq'])
                if (!str(wl.coproc[k]))
                    out.push({ level: 'error', message: `the wireless coprocessor needs its ${k}`, path: at('wireless', 'coproc', k) })
    }
    const root = config as unknown as Obj
    const split = root.split ?? comm.split
    if (isObj(split)) checkTransport(split.link, ['split', 'link'], 'the split link', opts, out)
}

/**
 * Hardware checks for one device document, in plain English. Errors are what
 * would fail a build or flash a dead device; warnings are worth a look.
 * Pass the device's `controller` and `soc` (from the catalog) for the checks
 * that need them; without them only the document's own facts are checked.
 */
export function lintDeviceHardware(config: ConfigKeymap, opts: LintOptions = {}): Diagnostic[] {
    const out: Diagnostic[] = []
    lintPins(config, opts, out)
    lintUsb(config, opts, out)
    lintComm(config, opts, out)
    return out
}
