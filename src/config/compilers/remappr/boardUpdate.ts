// Firmware update routes and the build identity (firmware update plan, phase
// 1c): what board-gen writes so the device can report how it takes firmware
// and what it was built from.
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { boardWithDefaults, pruneEmpty, withoutNameProduct } from '../../canonicalize'
import type { Catalog, SourceClass } from '../../boards/types'
import { migrateBoardFields, resolveController } from '../../controller'
import { DiagnosticBag } from '../../diagnostics'
import { liftTransform } from '../../matrix'
import { NODE_FUNCTIONS, nodeFunctions } from '../../positions'
import type { ConfigKeymap } from '../../types'
import type { PeripheralFragment } from './boardHardware'
import type { BoardTarget, PinBook } from './boardPins'
import { BUILTIN_BUILD_FACTS, type BuildFacts, configBytesFor, configSlotBytes } from './buildFacts'
import { dtLabel } from './dtText'

/** The firmware's bootloader catalog (dts/remappr/fw-update/<name>.dtsi); the
 *  node label is the name with `-` → `_`. A test checks it against the tree. */
export const FW_UPDATE_CATALOG = ['st-rom-stm32u5', 'nordic-open-dfu', 'adafruit-nrf52'] as const
/** Catalog entries the build turns on itself, never named by a board:
 *  MCUboot's own USB DFU (SB_CONFIG_REMAPPR_MCUBOOT_DFU_USB). */
export const FW_UPDATE_BUILD_ROUTES = ['mcuboot-usb-dfu'] as const
/** Bootloaders that must stay first in flash (a UF2 bootloader boots the app
 *  at its own address): MCUboot defaults to off in front of them. */
const STAYS_FIRST: readonly string[] = ['adafruit-nrf52']

/** board.update.bootloader, else the catalog controller's, else its SoC
 *  family's ROM bootloader (boards plan J3); undefined = no route. */
export function bootloaderOf(
    config: ConfigKeymap,
    target: BoardTarget,
    diag: DiagnosticBag,
): string | undefined {
    const named =
        config.board?.update?.bootloader ??
        target.controller?.data.update?.bootloader ??
        target.family?.romBootloader
    if (named === undefined || named === 'none') return undefined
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

/** The route: the catalog entry turned on with the board's own software
 *  entry (a retained-RAM marker, a reset line) and listed, with the checks a
 *  new image waits for. Each comes from board.update, else the controller. */
export function emitUpdate(config: ConfigKeymap, book: PinBook, diag: DiagnosticBag): PeripheralFragment {
    const name = bootloaderOf(config, book.target, diag)
    if (!name) return { includes: [], nodes: [], kconfig: [] }
    const label = name.replace(/-/g, '_')
    const u = config.board?.update
    const ctl = book.target.controller?.data.update
    const retained = u?.retainedEntry ?? ctl?.retainedEntry
    const resetPin = u?.entryResetPin ?? ctl?.entryResetPin
    const checks = u?.confirmChecks ?? ctl?.confirmChecks
    const path = ['board', 'update']
    return {
        includes: [`#include <remappr/fw-update/${name}.dtsi>`],
        nodes: [
            `&${label} {`,
            ...(retained ? [`\tentry-retained-mem = <&${dtLabel(retained, diag, [...path, 'retainedEntry'])}>;`] : []),
            ...(resetPin
                ? [`\tentry-reset-gpios = <${book.ref(resetPin, 'GPIO_ACTIVE_LOW', [...path, 'entryResetPin'])}>;`]
                : []),
            `\tstatus = "okay";`,
            `};`,
            ``,
            `/ {`,
            `\tfw-update {`,
            `\t\tcompatible = "remappr,fw-update";`,
            ...(checks?.length ? [`\t\tconfirm-checks = ${checks.map((c) => `"${c}"`).join(', ')};`] : []),
            `\t\troutes = <&${label}>;`,
            `\t};`,
            `};`,
        ],
        kconfig: [],
    }
}

/** A memory map copied into the bundle. */
export interface FlashmapFile {
    filename: string
    content: string
}

/** The memory map (J4): board.update.flashmap names one of the controller's
 *  maps or is a path in the bundle. Unset, the controller's `default` if its
 *  config slot holds `need` bytes (the largest config the image accepts),
 *  else the first of its other maps that does. A named map is copied into the
 *  bundle as flashmap/<controller>[_<map>].overlay. */
function flashmapOf(
    config: ConfigKeymap,
    target: BoardTarget,
    catalog: Catalog | undefined,
    need: number,
    diag: DiagnosticBag,
): { name?: string; flashmap?: string; file?: FlashmapFile } {
    const set = config.board?.update?.flashmap
    const ctl = target.controller
    const maps = ctl?.data.update?.flashmaps ?? {}
    const path = ['board', 'update', 'flashmap']
    if (set !== undefined && (!ctl || !Object.hasOwn(maps, set))) {
        // A path the author puts in the bundle (a custom board's own map).
        if (!set.includes('/') && !set.endsWith('.overlay'))
            diag.error(
                `board.update.flashmap "${set}" is not one of ${ctl ? `${ctl.data.id}'s maps (${Object.keys(maps).join(', ') || 'none'})` : 'a catalog controller\'s maps'}, nor a path`,
                path,
            )
        return { flashmap: set }
    }
    if (!ctl) return {}
    const text = (name: string): string | undefined => {
        try {
            return catalog?.text(ctl.sourceId, `${ctl.dir}/${maps[name]}`)
        } catch {
            return undefined
        }
    }
    const slot = (name: string) => {
        const t = text(name)
        return t === undefined ? undefined : configSlotBytes(t)
    }
    const fits = (name: string) => (slot(name) ?? need) >= need
    const names = Object.keys(maps).sort((x, y) => Number(y === 'default') - Number(x === 'default'))
    const name = set ?? names.find(fits) ?? (names.includes('default') ? 'default' : names[0])
    if (name === undefined) return {}
    if (!fits(name))
        diag.error(
            `memory map "${name}" of ${ctl.data.id} has a ${slot(name)! / 1024} KiB config slot; this image ` +
                `accepts configs up to ${need / 1024} KiB (CONFIG_REMAPPR_DEVICE_CONFIG_MAX_BYTES)` +
                (set === undefined ? ` and no other map of ${ctl.data.id} holds that` : ''),
            path,
        )
    const content = text(name)
    if (content === undefined) {
        diag.error(
            `memory map "${name}" of ${ctl.data.id} is not loaded from source "${ctl.sourceId}" ` +
                `(preloadControllerFiles before compiling)`,
            path,
        )
        return {}
    }
    const filename = `flashmap/${ctl.data.id}${name === 'default' ? '' : `_${name}`}.overlay`
    return { name, flashmap: filename, file: { filename, content } }
}

/** Hardware identity ids are strict ASCII (firmware SB_CONFIG_REMAPPR_HW_ID). */
const HW_ID = /^[a-z0-9/_:@-]+$/

/** build.json's sysbuild options and memory map from board.update (firmware
 *  Kconfig.sysbuild: SB_CONFIG_REMAPPR_MCUBOOT, SB_CONFIG_REMAPPR_MCUBOOT_DFU_*;
 *  tools/recipe passes `flashmap` as -DREMAPPR_FLASHMAP). Unset options keep
 *  the firmware's defaults. With board.hwId, the image identity (boards plan
 *  step 11): `<hwId>/<image>` and the hardware hash's first 8 bytes. */
export function updateRecipe(
    config: ConfigKeymap,
    target: BoardTarget,
    diag: DiagnosticBag,
    image: { name: string; hash?: string; catalog?: Catalog; preset?: string; facts?: BuildFacts } = { name: 'main' },
): { sysbuild: Record<string, string>; flashmap?: string; file?: FlashmapFile } {
    const u = config.board?.update
    const sysbuild: Record<string, string> = {}
    const loader = bootloaderOf(config, target, new DiagnosticBag())
    // A node-bus port or cluster port turns REMAPPR_NODE_BUS on (boardLink).
    const nodeBus = !!(config.board?.nodeBus?.length || config.board?.clusterPorts?.length)
    const need = configBytesFor(image.facts ?? BUILTIN_BUILD_FACTS, image.preset ?? 'keyboard', nodeBus)
    const { name: mapName, ...map } = flashmapOf(config, target, image.catalog, need, diag)
    const ctl = target.controller?.data.update
    // A catalog controller with no memory map has no MCUboot slots.
    const noMap = target.controller && !map.flashmap ? false : undefined
    const mapMcuboot = mapName === undefined ? undefined : ctl?.flashmapMcuboot?.[mapName]
    if (u?.mcuboot === true && mapMcuboot === false)
        diag.error(`memory map "${mapName}" has no MCUboot slots; board.update.mcuboot must not be true with it`, [
            'board',
            'update',
            'mcuboot',
        ])
    const mcuboot =
        u?.mcuboot ?? mapMcuboot ?? ctl?.mcuboot ?? (loader && STAYS_FIRST.includes(loader) ? false : noMap)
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
            // MCUboot enumerates with the board maker's ids too, and the app
            // reports them in its route (firmware sysbuild.cmake).
            const usb = config.board?.usb
            if (usb?.vendorId) sysbuild.REMAPPR_MCUBOOT_DFU_USB_VID = usb.vendorId.toLowerCase()
            if (usb?.dfuProductId) sysbuild.REMAPPR_MCUBOOT_DFU_USB_PID = usb.dfuProductId.toLowerCase()
        }
    }
    const hwId = config.board?.hwId
    if (hwId !== undefined) {
        if (!HW_ID.test(hwId))
            diag.error(`board.hwId "${hwId}": use a-z, 0-9 and / _ : @ - only`, ['board', 'hwId'])
        else {
            // <maker>/<device>[@rev] → <maker>/<device>/<image>[@rev]
            const [id, rev] = hwId.split('@')
            sysbuild.REMAPPR_HW_ID = `${id}/${image.name}${rev !== undefined ? `@${rev}` : ''}`
            if (image.hash) sysbuild.REMAPPR_HW_HASH = image.hash.slice(0, 16)
        }
    }
    return { sysbuild, ...map }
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
    // A key's matrix cell on the key or in the transform is one fact (v2 R4).
    const c = liftTransform(migrateBoardFields(config))
    const k = c.keyboard
    const functions = nodeFunctions(c.node)
    // The board target once, as resolved (J1): moving it between fields is no
    // change. A custom board stays whole: its soc is part of the target.
    const controller = c.board?.controller || resolveController(c).board
    const board = withoutNameProduct(boardWithDefaults(c), c)
    // Defaults and empty containers are no change (canonicalizeDeviceJson): the
    // diode direction is always written out and the optional blocks drop empties; keys, displays and layerCount stay as they were.
    return {
        keys: k.keys.map((key) => pick(key, KEY_FIELDS)),
        matrix: pruneEmpty(pick(k.matrix, ['diodeDirection', 'mode'])),
        pins: pruneEmpty(pick(k.pins, ['rows', 'cols'])),
        hardware: pruneEmpty(pick(k.hardware, ['transform', 'kscan', 'ws2812', 'battery'])),
        displays: (k.parts ?? []).filter((p) => p.display).map((p) => pick(p, ['id', 'display', 'pins'])),
        layerCount: c.layers.length,
        node: pruneEmpty({
            ...pick(c.node, ['personality', 'role', 'sensor', 'clusterSides']),
            // One function is what the personality says; the order written is no fact.
            ...(functions.length > 1 ? { functions: NODE_FUNCTIONS.filter((f) => functions.includes(f)) } : {}),
        }),
        board: pruneEmpty(controller ? { ...board, controller } : board),
        communication: pruneEmpty(c.communication),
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
