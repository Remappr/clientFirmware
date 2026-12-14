// Firmware update routes and the build identity (firmware update plan, phase
// 1c): what board-gen writes so the device can report how it takes firmware
// and what it was built from.
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { boardWithDefaults, pruneEmpty } from '../../canonicalize'
import { migrateBoardFields } from '../../controller'
import { DiagnosticBag } from '../../diagnostics'
import type { ConfigKeymap } from '../../types'
import type { SourceClass } from '../../boards/types'
import type { PeripheralFragment } from './boardHardware'
import { boardOnly } from './boardPins'

/** The firmware's bootloader catalog (dts/remappr/fw-update/<name>.dtsi); the
 *  node label is the name with `-` → `_`. A test checks it against the tree. */
export const FW_UPDATE_CATALOG = ['st-rom-stm32u5', 'nordic-open-dfu', 'adafruit-nrf52'] as const
/** Catalog entries the build turns on itself, never named by a board:
 *  MCUboot's own USB DFU (SB_CONFIG_REMAPPR_MCUBOOT_DFU_USB). */
export const FW_UPDATE_BUILD_ROUTES = ['mcuboot-usb-dfu'] as const
/** Bootloaders that must stay first in flash (a UF2 bootloader boots the app
 *  at its own address): MCUboot defaults to off in front of them. */
const STAYS_FIRST: readonly string[] = ['adafruit-nrf52']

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

/** build.json's sysbuild options and memory map from board.update (firmware
 *  Kconfig.sysbuild: SB_CONFIG_REMAPPR_MCUBOOT, SB_CONFIG_REMAPPR_MCUBOOT_DFU_*;
 *  tools/recipe passes `flashmap` as -DREMAPPR_FLASHMAP). Unset options keep
 *  the firmware's defaults. */
export function updateRecipe(
    config: ConfigKeymap,
    board: string | undefined,
    diag: DiagnosticBag,
): { sysbuild: Record<string, string>; flashmap?: string } {
    const u = config.board?.update
    const sysbuild: Record<string, string> = {}
    const loader = bootloaderOf(config, board, new DiagnosticBag())
    const mcuboot = u?.mcuboot ?? (loader && STAYS_FIRST.includes(loader) ? false : undefined)
    if (mcuboot !== undefined) sysbuild.REMAPPR_MCUBOOT = mcuboot ? 'y' : 'n'
    const dfu = u?.mcubootDfu
    if (dfu !== undefined && dfu !== 'none' && dfu !== 'usb') {
        diag.error(`board.update.mcubootDfu "${String(dfu)}": "none" or "usb"`, ['board', 'update', 'mcubootDfu'])
    } else if (dfu === 'usb') {
        if (mcuboot === false) {
            diag.error('board.update.mcubootDfu "usb" needs MCUboot (board.update.mcuboot)', [
                'board',
                'update',
                'mcubootDfu',
            ])
        } else {
            sysbuild.REMAPPR_MCUBOOT_DFU_USB = 'y'
        }
    }
    return u?.flashmap ? { sysbuild, flashmap: u.flashmap } : { sysbuild }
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
    const c = migrateBoardFields(config)
    const k = c.keyboard
    // The board target once, as resolved (J1): moving it between fields is no
    // change. A custom board stays whole: its soc is part of the target.
    const controller = c.board?.controller || boardOnly(c).board
    const board = boardWithDefaults(c)
    // Defaults and empty containers are no change (canonicalizeDeviceJson): the
    // diode direction is always written out and the optional blocks drop empties; keys, displays and layerCount stay as they were.
    return {
        keys: k.keys.map((key) => pick(key, KEY_FIELDS)),
        matrix: pruneEmpty(pick(k.matrix, ['diodeDirection', 'mode'])),
        pins: pruneEmpty(pick(k.pins, ['rows', 'cols'])),
        hardware: pruneEmpty(pick(k.hardware, ['transform', 'kscan', 'ws2812', 'battery'])),
        displays: (k.parts ?? []).filter((p) => p.display).map((p) => pick(p, ['id', 'display', 'pins'])),
        layerCount: c.layers.length,
        node: pruneEmpty(pick(c.node, ['personality', 'role', 'sensor', 'clusterSides'])),
        board: pruneEmpty(controller ? { ...board, controller } : board),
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

/**
 * remappr,build-identity: the device reports it in FW_GET_INFO. `source` is
 * only the class of where the board came from (boards plan §4.7, D11): never
 * a repo name, URL or ref, since any host can read FW_GET_INFO.
 */
export function emitIdentity(hash: string, sourceClass: SourceClass = 'local'): PeripheralFragment {
    const bytes = hash.match(/../g) ?? []
    return {
        includes: [],
        nodes: [
            `/ {`,
            `\tbuild-identity {`,
            `\t\tcompatible = "remappr,build-identity";`,
            `\t\thw-hash = [${bytes.slice(0, 16).join(' ')}`,
            `\t\t\t   ${bytes.slice(16).join(' ')}];`,
            `\t\tsource = "${sourceClass}";`,
            `\t};`,
            `};`,
        ],
        kconfig: [],
    }
}
