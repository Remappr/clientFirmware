// pattern-check: skip — zod shapes for the boards repo's JSON files, no logic beyond checks.
//
// Board-source JSON (boards plan §4.2): socs, controllers, parts and the
// generated index.json. Every file carries `schema: 1`; another number is
// refused by name before the shape is looked at (§4.5). Fields beyond the
// ones checked here pass through: closing the shapes is plan step 6.
import { z } from 'zod'

import { assertSafeRelativePath } from './safety'

/** The `schema` integer this client reads. */
export const BOARD_SCHEMA_VERSION = 1

// No ':' — it separates a source from an id in `<source>:<id>` references.
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_./@-]*$/, 'ids use letters, digits and _ . / @ - (no ":")')

const safePath = z.string().superRefine((p, ctx) => {
    try {
        assertSafeRelativePath(p)
    } catch (e) {
        ctx.addIssue({ code: 'custom', message: (e as Error).message })
    }
})

const header = { $schema: z.string().optional(), schema: z.literal(BOARD_SCHEMA_VERSION) }

export const socFamilySchema = z.looseObject({ ...header, id, vendor: z.string().optional() })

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

export const controllerSchema = z.looseObject({
    ...header,
    id,
    name: z.string(),
    soc: z.string(),
    target: z.string(),
    update: z.looseObject({ flashmaps: z.record(z.string(), safePath).optional() }).optional(),
})

export const partSchema = z.looseObject({ ...header, id, kind: z.string().optional() })

const entry = { id, path: safePath, name: z.string().optional() }

export const boardIndexSchema = z.looseObject({
    ...header,
    socs: z.array(z.looseObject({ ...entry, family: z.string() })).default([]),
    controllers: z.array(z.looseObject({ ...entry, name: z.string(), soc: z.string() })).default([]),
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
