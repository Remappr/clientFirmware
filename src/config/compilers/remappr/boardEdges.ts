// Pattern check: no GoF pattern (-) — rejected — one pure DT-fragment emitter, single caller.
//
// nRF edge interrupts, for the board generator. Zephyr's nRF GPIO driver takes
// one GPIOTE channel per edge-interrupt pin, and a pin that finds none left
// fails its driver's init (the 9th button of an nRF52840 took the whole
// gpio-keys node with it). A pin in its port's `sense-edge-mask` detects edges
// by the port's SENSE mechanism instead, which needs no channel. So where a
// shield's edge pins outnumber the channels, the switch pins go in the mask.
import type { DiagnosticBag } from '../../diagnostics'
import type { ConfigKeymap } from '../../types'
import type { PeripheralFragment } from './boardHardware'
import { type BoardTarget, resolvePinCore } from './boardPins'

const EMPTY: PeripheralFragment = { includes: [], nodes: [], kconfig: [] }

/** A pin core on a GPIO port: port, pin. */
const GPIO = /^&gpio(\d) (\d+)$/

interface Channels {
    count: number
    ports: readonly number[]
}

/** The GPIOTE instances: one with 8 channels for every port, except on the
 *  nRF54L (gpiote20 and gpiote30; its P2 has none, so no interrupts at all). */
const NRF: readonly Channels[] = [{ count: 8, ports: [0, 1] }]
const NRF54L: readonly Channels[] = [
    { count: 8, ports: [1, 3] },
    { count: 4, ports: [0] },
]

/** The buttons a devkit's own devicetree reads with gpio-keys: they hold
 *  channels too, unless the shield uses the same pin. */
const BOARD_BUTTONS: Readonly<Record<string, readonly string[]>> = {
    nrf52840dk: ['P0.11', 'P0.12', 'P0.24', 'P0.25'],
    nrf52840dongle: ['P1.06'],
    nrf54l15dk: ['P1.13', 'P1.09', 'P1.08', 'P0.04'],
    nrf54lm20dk: ['P1.26', 'P1.09', 'P1.08', 'P0.05'],
}

/** The part whose driver takes a level interrupt, which needs no channel. */
const LEVEL_MOTION = 'pixart,paw3395'

/** `sense-edge-mask` on the ports of an nRF shield with more edge-interrupt
 *  pins than GPIOTE channels; empty for every other board. */
export function emitSenseEdges(
    config: ConfigKeymap,
    target: BoardTarget,
    diag: DiagnosticBag,
): PeripheralFragment {
    const b = config.board
    if (target.soc !== 'nrf' || !b) return EMPTY

    // Unresolved labels are skipped: the pin's own emitter reports them.
    const cores = (pins: readonly (string | undefined)[]): string[] =>
        pins.flatMap((p) => {
            const s = p?.trim() ?? ''
            const core = s.startsWith('&') ? s : resolvePinCore(s, target)
            return core ? [core.split(/\s+/).slice(0, 2).join(' ')] : []
        })
    // Switches and slow lines may use SENSE; the data lines keep a channel.
    const switches = cores([
        ...(b.buttons ?? []).map((x) => x.pin),
        // An encoder polls while idle unless idlePollTimeUs is 0.
        ...(b.encoders ?? []).flatMap((e) => (e.idlePollTimeUs === 0 ? [e.a, e.b] : [])),
        b.battery?.charging,
    ])
    const others = cores([
        b.radioLink?.dataReady,
        b.sensor?.part === LEVEL_MOTION ? undefined : b.sensor?.motion,
        ...(BOARD_BUTTONS[target.controller?.data.id ?? ''] ?? []),
    ])

    const soc = typeof b.controller === 'object' ? b.controller.soc : target.board
    const instances = /nrf54l/i.test(soc ?? '') ? NRF54L : NRF
    const masks = new Map<number, number>()
    instances.forEach(({ count, ports }, i) => {
        // A pin on a connector (`&pro_micro 4`) hides its port: it counts on
        // the first instance and cannot be masked.
        const here = (core: string): boolean => {
            const port = GPIO.exec(core)?.[1]
            return port === undefined ? i === 0 : ports.includes(Number(port))
        }
        const pins = new Set([...switches, ...others].filter(here))
        if (pins.size <= count) return
        for (const core of switches.filter(here)) {
            const m = GPIO.exec(core)
            if (!m) continue
            const port = Number(m[1])
            masks.set(port, ((masks.get(port) ?? 0) | (1 << Number(m[2]))) >>> 0)
            pins.delete(core)
        }
        if (pins.size > count)
            diag.warn(
                `${pins.size} pins need an edge interrupt channel and this chip has ` +
                    `${count}: name the pins by port ("P0.13"), not by connector, so ` +
                    `they can do without one`,
                ['board'],
            )
    })
    if (masks.size === 0) return EMPTY
    return {
        includes: [],
        nodes: [
            `/* More edge-interrupt pins than GPIOTE channels: these use SENSE. */`,
            ...[...masks].sort(([x], [y]) => x - y).flatMap(([port, mask]) => [
                `&gpio${port} {`,
                `\tsense-edge-mask = <0x${mask.toString(16)}>;`,
                `};`,
            ]),
        ],
        kconfig: [],
    }
}
