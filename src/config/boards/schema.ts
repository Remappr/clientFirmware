// pattern-check: skip — zod shapes for the boards repo's JSON files, no logic beyond checks.
//
// Board-source JSON (boards plan §4.2): socs, controllers, parts and the
// generated index.json. Every file carries `schema: 1`; another number is
// refused by name before the shape is looked at (§4.5). The fields board-gen
// reads are declared; others pass through (the boards repo's JSON Schemas
// are the strict check there).
import { z } from 'zod'

import { assertSafeRelativePath } from './safety'

/** The `schema` integer this client reads. */
export const BOARD_SCHEMA_VERSION = 1

// No ':' — it separates a source from an id in `<source>:<id>` references.
const id = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_./@-]*$/, 'ids use letters, digits and _ . / @ - (no ":")')

const safePath = z.string().superRefine((p, ctx) => {
    try {
        assertSafeRelativePath(p)
    } catch (e) {
        ctx.addIssue({ code: 'custom', message: (e as Error).message })
    }
})

const header = { $schema: z.string().optional(), schema: z.literal(BOARD_SCHEMA_VERSION) }

export const socFamilySchema = z.looseObject({
    ...header,
    id,
    vendor: z.string().optional(),
    /** The chip has USART peripherals; without, a `usart` link runs on a UART. */
    hasUsart: z.boolean().optional(),
    radio: z.array(z.string()).optional(),
    /** The ROM bootloader every chip of the family has (a firmware catalog name). */
    romBootloader: z.string().optional(),
    /** WS2812 over SPI, proven on hardware: the clock and the bytes for one bit. */
    ws2812: z.looseObject({ spiHz: z.number(), oneFrame: z.string(), zeroFrame: z.string() }).optional(),
})

export const socSchema = z.looseObject({
    ...header,
    id,
    family: z.string(),
    usb: z
        .looseObject({
            controller: z.string().optional(),
            speed: z.enum(['full', 'high']).optional(),
            // Usable endpoints excluding EP0 (§4.2).
            endpoints: z.object({ in: z.number().int().min(0), out: z.number().int().min(0) }).optional(),
        })
        .optional(),
})

const statusLed = z.looseObject({ led: z.string(), function: z.string() })

const controllerUpdate = z.looseObject({
    bootloader: z.string().optional(),
    mcuboot: z.boolean().optional(),
    /** Retained-RAM node the app writes the bootloader's entry marker to. */
    retainedEntry: z.string().optional(),
    /** A pin tied to the reset line that enters the bootloader. */
    entryResetPin: z.string().optional(),
    confirmChecks: z.array(z.enum(['usb', 'app'])).optional(),
    flashmaps: z.record(z.string(), safePath).optional(),
    /** Per memory map: whether the build has MCUboot with it. Unset: `mcuboot`. */
    flashmapMcuboot: z.record(z.string(), z.boolean()).optional(),
})

const controllerFacts = {
    /** The button node label held at power-on for safe mode (`safe-boot` alias). */
    safeBoot: z.string().optional(),
    statusLeds: z.array(statusLed).optional(),
    /** The watchdog node label the image turns on. */
    watchdog: z.string().optional(),
    usb: z.looseObject({ maximumSpeed: z.enum(['full', 'high']).optional() }).optional(),
    reservedPins: z.array(z.looseObject({ pin: z.string(), use: z.string() })).optional(),
    pins: z
        .looseObject({
            /** Header pin number → SoC pin ("P0.08"). */
            header: z.record(z.string(), z.string()).optional(),
            /** Prefixes a header number takes ("D" → D4, "" → 4). */
            aliases: z.array(z.string()).optional(),
            /** The board's GPIO nexus over the header (`&xiao_d`). */
            connector: z.string().optional(),
            /** Label → phandle and pin ("&arduino_header 2"). */
            labels: z.record(z.string(), z.string()).optional(),
        })
        .optional(),
    footprint: z.looseObject({ left: z.array(z.string()), right: z.array(z.string()) }).optional(),
    zmk: z.looseObject({ board: z.string().optional(), connector: z.string().optional() }).optional(),
    update: controllerUpdate.optional(),
}

export const controllerSchema = z.looseObject({
    ...header,
    id,
    name: z.string(),
    soc: z.string(),
    target: z.string(),
    ...controllerFacts,
    /** Other targets of the same board (`swd`): their fields over the base. */
    variants: z
        .record(z.string(), z.looseObject({ ...controllerFacts, target: z.string().optional() }))
        .optional(),
})

export const partSchema = z.looseObject({ ...header, id, kind: z.string().optional() })

const entry = { id, path: safePath, name: z.string().optional() }

export const boardIndexSchema = z.looseObject({
    ...header,
    socs: z.array(z.looseObject({ ...entry, family: z.string() })).default([]),
    controllers: z
        .array(z.looseObject({ ...entry, name: z.string(), soc: z.string(), target: z.string().optional() }))
        .default([]),
    parts: z.array(z.looseObject({ ...entry, kind: z.string().optional() })).default([]),
    devices: z
        .array(
            z.looseObject({
                ...entry,
                name: z.string(),
                controller: z.string().optional(),
                soc: z.string().optional(),
                personality: z.string().optional(),
                updatedAt: z.string().optional(),
            }),
        )
        .default([]),
})

/**
 * Checks one board JSON: the `schema` number first (so a newer file names
 * the version mismatch, not a list of shape errors), then the shape.
 * `where` prefixes every message (a path, or `<source>:<path>`).
 */
export function parseBoardJson<S extends z.ZodType>(schema: S, raw: unknown, where: string): z.output<S> {
    const v = (raw as { schema?: unknown } | null)?.schema
    if (v !== BOARD_SCHEMA_VERSION) {
        throw new Error(
            `${where}: schema ${JSON.stringify(v ?? null)} is not supported (this client reads schema ${BOARD_SCHEMA_VERSION})`,
        )
    }
    const r = schema.safeParse(raw)
    if (!r.success) {
        const i = r.error.issues[0]
        throw new Error(`${where}: ${i.path.join('.') || '(root)'}: ${i.message}`)
    }
    return r.data
}
