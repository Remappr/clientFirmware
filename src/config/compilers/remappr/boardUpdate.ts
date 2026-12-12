// Firmware update routes and the build identity (firmware update plan, phase
// 1c): what board-gen writes so the device can report how it takes firmware
// and what it was built from.
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import type { DiagnosticBag } from '../../diagnostics'
import type { ConfigKeymap } from '../../types'
import type { PeripheralFragment } from './boardHardware'

/** The firmware's bootloader catalog (dts/remappr/fw-update/<name>.dtsi); the
 *  node label is the name with `-` → `_`. A test checks it against the tree. */
export const FW_UPDATE_CATALOG = ['st-rom-stm32u5', 'nordic-open-dfu', 'adafruit-nrf52'] as const

/** Zephyr board (target without qualifiers) → the bootloader it ships with. */
const BOARD_BOOTLOADER: Record<string, string> = {
    nucleo_u5a5zj_q: 'st-rom-stm32u5',
    nucleo_u575zi_q: 'st-rom-stm32u5',
    promicro_nrf52840: 'adafruit-nrf52',
    nice_nano: 'adafruit-nrf52',
    nice_nano_v2: 'adafruit-nrf52',
    nrf52840dongle: 'nordic-open-dfu',
}

/** board.update.bootloader, else the board's default; undefined = no route. */
export function bootloaderOf(
    config: ConfigKeymap,
    board: string | undefined,
    diag: DiagnosticBag,
): string | undefined {
    const named = config.board?.update?.bootloader
    if (named === 'none') return undefined
    if (named === undefined) return BOARD_BOOTLOADER[(board ?? '').split('/')[0]]
    if (!(FW_UPDATE_CATALOG as readonly string[]).includes(named)) {
        diag.error(
            `board.update.bootloader "${named}" is not in the firmware's catalog ` +
                `(${FW_UPDATE_CATALOG.join(', ')}, or "none")`,
            ['board', 'update', 'bootloader'],
        )
        return undefined
    }
    return named
}

/** The route: the catalog entry turned on and listed. The board's own wiring
 *  for software entry (a retained-RAM marker, a reset line) stays in the
 *  firmware's board files; `/fw-update` is the same node they write. */
export function emitUpdate(
    config: ConfigKeymap,
    board: string | undefined,
    diag: DiagnosticBag,
): PeripheralFragment {
    const name = bootloaderOf(config, board, diag)
    if (!name) return { includes: [], nodes: [], kconfig: [] }
    const label = name.replace(/-/g, '_')
    return {
        includes: [`#include <remappr/fw-update/${name}.dtsi>`],
        nodes: [
            `&${label} {`,
            `\tstatus = "okay";`,
            `};`,
            ``,
            `/ {`,
            `\tfw-update {`,
            `\t\tcompatible = "remappr,fw-update";`,
            `\t\troutes = <&${label}>;`,
            `\t};`,
            `};`,
        ],
        kconfig: [],
    }
}

// ---- hardware hash --------------------------------------------------------

const KEY_FIELDS = ['x', 'y', 'w', 'h', 'r', 'rx', 'ry', 'matrix', 'option', 'element', 'side'] as const

function pick<T extends object>(o: T | undefined, keys: readonly string[]): Record<string, unknown> | undefined {
    if (!o) return undefined
    const src = o as Record<string, unknown>
    return Object.fromEntries(keys.filter((k) => src[k] !== undefined).map((k) => [k, src[k]]))
}

/** Exactly the JSON board-gen turns into the build, minus the keymap (only the
 *  layer count stays) and the names (slug, comment). A keymap edit is a config
 *  push, never a rebuild, so it must not change the hash. */
export function hardwareView(config: ConfigKeymap): unknown {
    const k = config.keyboard
    const hw = k.hardware
    return {
        keys: k.keys.map((key) => pick(key, KEY_FIELDS)),
        matrix: pick(k.matrix, ['diodeDirection', 'mode']),
        pins: pick(k.pins, ['rows', 'cols']),
        hardware: pick(hw, ['transform', 'kscan', 'ws2812', 'battery', 'board']),
        controllerBoard: k.controller?.board,
        displays: (k.parts ?? []).filter((p) => p.display).map((p) => pick(p, ['id', 'display', 'pins'])),
        layerCount: config.layers.length,
        node: pick(config.node, ['personality', 'role', 'sensor', 'clusterSides']),
        storage: (config.firmware?.remappr as { storage?: unknown } | undefined)?.storage,
        board: config.board,
    }
}

/** Sorted keys, no whitespace, null and missing alike (both dropped). */
export function canonicalJson(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map((x) => (x == null ? 'null' : canonicalJson(x))).join(',')}]`
    if (v !== null && typeof v === 'object') {
        const entries = Object.entries(v as Record<string, unknown>)
            .filter(([, x]) => x != null)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        return `{${entries.map(([key, x]) => `${JSON.stringify(key)}:${canonicalJson(x)}`).join(',')}}`
    }
    return JSON.stringify(v)
}

/** SHA-256 of the hardware view, hex (32 bytes). */
export function hardwareHash(config: ConfigKeymap): string {
    return bytesToHex(sha256(utf8ToBytes(canonicalJson(hardwareView(config)))))
}

/** remappr,build-identity: the device reports it in FW_GET_INFO. */
export function emitIdentity(hash: string): PeripheralFragment {
    const bytes = hash.match(/../g) ?? []
    return {
        includes: [],
        nodes: [
            `/ {`,
            `\tbuild-identity {`,
            `\t\tcompatible = "remappr,build-identity";`,
            `\t\thw-hash = [${bytes.slice(0, 16).join(' ')}`,
            `\t\t\t   ${bytes.slice(16).join(' ')}];`,
            // shortcut: always "local"; official:/community: come with the release
            // workflow and the build service (phase 6/9), which will pass it in.
            `\t\tsource = "local";`,
            `\t};`,
            `};`,
        ],
        kconfig: [],
    }
}
