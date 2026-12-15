// Pattern check: no GoF pattern (-) — rejected — pure functions over one canonical
// draft (ConfigKeymap) plus a parallel array of session-stable entity ids per
// collection. Every operation returns a new snapshot, so undo is a snapshot stack.
//
// Behavior-editing plan v3 §5: references are typed (an action `ref` or a macro
// `call` naming a definition id), traversed by one walker for usage search,
// deletion preview, deletion and rename. Wire indices exist only at compile time.

import type {
    AltRepeatPair,
    BehaviorCollection,
    BehaviorCollectionValues,
    DefinitionCollection,
    EntityRef,
    UsageLocation,
    UsageSite,
} from '../../behaviorEditing'
import type { CanonAction, ConfigKeymap } from '../../config'

/** The draft. `altRepeat` absent = the firmware's built-in pairs, [] = none
 *  (TBL_ALT_REPEAT; the codec owner adds the field to ConfigKeymap). */
export type BehaviorDoc = ConfigKeymap & { altRepeat?: AltRepeatPair[] }

export type EntityKeys = Record<BehaviorCollection, string[]>

export interface Snapshot {
    readonly doc: BehaviorDoc
    readonly keys: EntityKeys
}

export const COLLECTIONS: readonly BehaviorCollection[] = [
    'macros',
    'tapDances',
    'holdTaps',
    'modMorphs',
    'combos',
    'keyOverrides',
    'leaderSequences',
    'conditionalLayers',
    'autocorrect',
    'altRepeat',
]

export const DEFINITIONS: readonly DefinitionCollection[] = [
    'macros',
    'tapDances',
    'holdTaps',
    'modMorphs',
]

/** The firmware's pairs when TBL_ALT_REPEAT is absent (behaviors/altrepeat). */
export const BUILTIN_ALT_REPEAT: readonly AltRepeatPair[] = [
    { a: 0x4f, b: 0x50 },
    { a: 0x52, b: 0x51 },
    { a: 0x4b, b: 0x4e },
    { a: 0x4a, b: 0x4d },
    { a: 0x2a, b: 0x4c },
]

const ID_PREFIX: Record<DefinitionCollection, string> = {
    macros: 'macro',
    tapDances: 'td',
    holdTaps: 'ht',
    modMorphs: 'mm',
}

/** Action `type` that references each definition collection. */
const REF_TYPE: Record<DefinitionCollection, CanonAction['type']> = {
    macros: 'macro',
    tapDances: 'tap_dance',
    holdTaps: 'hold_tap',
    modMorphs: 'mod_morph',
}

let seq = 0
const newKey = (c: BehaviorCollection): string => `${c}:${++seq}`

export const isDefinition = (c: BehaviorCollection): c is DefinitionCollection =>
    (DEFINITIONS as readonly string[]).includes(c)

/** The collection's entries in order. Built-in alt-repeat pairs show while the
 *  table is absent so the user edits what the device actually does. */
export function listOf<C extends BehaviorCollection>(
    doc: BehaviorDoc,
    c: C,
): readonly BehaviorCollectionValues[C][] {
    const v =
        c === 'autocorrect'
            ? doc.autocorrect?.entries
            : c === 'altRepeat'
              ? (doc.altRepeat ?? BUILTIN_ALT_REPEAT)
              : (doc as unknown as Record<string, unknown[] | undefined>)[c]
    return (v ?? []) as BehaviorCollectionValues[C][]
}

function withList<C extends BehaviorCollection>(
    doc: BehaviorDoc,
    c: C,
    list: BehaviorCollectionValues[C][],
): BehaviorDoc {
    if (c === 'autocorrect') {
        return {
            ...doc,
            autocorrect: {
                ...doc.autocorrect,
                entries: list as BehaviorCollectionValues['autocorrect'][],
            },
        }
    }
    return { ...doc, [c]: list }
}

export function initKeys(doc: BehaviorDoc): EntityKeys {
    const keys = {} as EntityKeys
    for (const c of COLLECTIONS) keys[c] = listOf(doc, c).map(() => newKey(c))
    return keys
}

/** `keys` resized to `doc`'s lists: kept where aligned, fresh past the end.
 *  Index-keyed legacy edits never change a list's length. */
export function alignKeys(doc: BehaviorDoc, keys: EntityKeys): EntityKeys {
    const out = {} as EntityKeys
    for (const c of COLLECTIONS) {
        const n = listOf(doc, c).length
        out[c] = Array.from({ length: n }, (_, i) => keys[c][i] ?? newKey(c))
    }
    return out
}

export function indexOf(snap: Snapshot, ref: EntityRef): number {
    return snap.keys[ref.collection].indexOf(ref.id)
}

export function entityLabel(c: BehaviorCollection, v: unknown): string {
    const x = v as Record<string, unknown>
    switch (c) {
        case 'combos':
            return String(x.name ?? '')
        case 'keyOverrides':
            return `${(x.triggerMods as string[]).join('+')}${(x.triggerMods as string[]).length ? '+' : ''}${x.trigger}`
        case 'leaderSequences':
            return (x.sequence as string[]).join(' ')
        case 'conditionalLayers':
            return `${(x.ifLayers as string[]).join(' + ')} → ${x.thenLayer}`
        case 'autocorrect':
            return `${x.typo} → ${x.correction}`
        case 'altRepeat':
            return `0x${(x.a as number).toString(16)} ↔ 0x${(x.b as number).toString(16)}`
        default:
            return String(x.id ?? '')
    }
}

/* ── references ─────────────────────────────────────────────────────────── */

interface ActionSite {
    site: UsageSite
    path: (string | number)[]
    layer?: string
    position?: number
    owner?: { collection: BehaviorCollection; index: number }
}

type ActionFn = (a: CanonAction, s: ActionSite) => CanonAction

/** Every CanonAction in the draft that can reference a definition, rewritten
 *  through `fn` (identity = unchanged). Returns a new doc only where changed. */
function mapActions(doc: BehaviorDoc, fn: ActionFn): BehaviorDoc {
    let changed = false
    const m = (a: CanonAction, s: ActionSite): CanonAction => {
        const r = fn(a, s)
        if (r !== a) changed = true
        return r
    }
    const layers = doc.layers.map((l, li) => ({
        ...l,
        bindings: l.bindings.map((a, bi) =>
            m(a, { site: 'keymap', path: ['layers', li, 'bindings', bi], layer: l.name, position: bi }),
        ),
        ...(l.encoders
            ? {
                  encoders: l.encoders.map((e, ei) => {
                      const at = (k: string): ActionSite => ({
                          site: 'encoder',
                          path: ['layers', li, 'encoders', ei, k],
                          layer: l.name,
                          position: ei,
                      })
                      return {
                          ...e,
                          cw: m(e.cw, at('cw')),
                          ccw: m(e.ccw, at('ccw')),
                          ...(e.press ? { press: m(e.press, at('press')) } : {}),
                      }
                  }),
              }
            : {}),
        ...(l.sliders
            ? {
                  sliders: l.sliders.map((s, si) => {
                      if (!s) return s
                      const at = (k: string): ActionSite => ({
                          site: 'slider',
                          path: ['layers', li, 'sliders', si, k],
                          layer: l.name,
                          position: si,
                      })
                      return {
                          ...s,
                          ...(s.up ? { up: m(s.up, at('up')) } : {}),
                          ...(s.down ? { down: m(s.down, at('down')) } : {}),
                          ...(s.action ? { action: m(s.action, at('action')) } : {}),
                      }
                  }),
              }
            : {}),
    }))
    const combos = doc.combos?.map((c, i) => ({
        ...c,
        action: m(c.action, {
            site: 'combo',
            path: ['combos', i, 'action'],
            owner: { collection: 'combos', index: i },
        }),
    }))
    const tapDances = doc.tapDances?.map((t, i) => ({
        ...t,
        taps: t.taps.map((step, j) => ({
            ...step,
            action: m(step.action, {
                site: 'tapDance',
                path: ['tapDances', i, 'taps', j, 'action'],
                owner: { collection: 'tapDances', index: i },
            }),
        })),
    }))
    const modMorphs = doc.modMorphs?.map((mm, i) => {
        const at = (k: number): ActionSite => ({
            site: 'modMorph',
            path: ['modMorphs', i, 'bindings', k],
            owner: { collection: 'modMorphs', index: i },
        })
        return {
            ...mm,
            bindings: [m(mm.bindings[0], at(0)), m(mm.bindings[1], at(1))] as [
                CanonAction,
                CanonAction,
            ],
        }
    })
    const leaderSequences = doc.leaderSequences?.map((s, i) => ({
        ...s,
        action: m(s.action, {
            site: 'leaderSequence',
            path: ['leaderSequences', i, 'action'],
            owner: { collection: 'leaderSequences', index: i },
        }),
    }))
    if (!changed) return doc
    return {
        ...doc,
        layers,
        ...(combos ? { combos } : {}),
        ...(tapDances ? { tapDances } : {}),
        ...(modMorphs ? { modMorphs } : {}),
        ...(leaderSequences ? { leaderSequences } : {}),
    }
}

/** Macro `call` steps naming `id`, rewritten (`null` = remove the step). */
function mapCalls(
    doc: BehaviorDoc,
    id: string,
    fn: (macroIndex: number, stepIndex: number) => string | null,
): BehaviorDoc {
    if (!doc.macros?.some((mc) => mc.steps.some((s) => s.type === 'call' && s.macro === id)))
        return doc
    return {
        ...doc,
        macros: doc.macros.map((mc, i) => ({
            ...mc,
            steps: mc.steps.flatMap((s, j) => {
                if (s.type !== 'call' || s.macro !== id) return [s]
                const to = fn(i, j)
                return to === null ? [] : [{ ...s, macro: to }]
            }),
        })),
    }
}

const refersTo = (a: CanonAction, c: DefinitionCollection, id: string): boolean =>
    a.type === REF_TYPE[c] && (a as { ref: string }).ref === id

/** Every use of definition `id` in `c`, each tagged with what deletion does. */
export function findUsages(snap: Snapshot, c: DefinitionCollection, id: string): UsageLocation[] {
    const out: UsageLocation[] = []
    const ownerRef = (o?: ActionSite['owner']): EntityRef | undefined =>
        o && { collection: o.collection, id: snap.keys[o.collection][o.index]! }
    mapActions(snap.doc, (a, s) => {
        if (refersTo(a, c, id)) {
            const owner = ownerRef(s.owner)
            out.push({
                site: s.site,
                path: s.path,
                ...(s.layer !== undefined ? { layer: s.layer } : {}),
                ...(s.position !== undefined ? { position: s.position } : {}),
                ...(owner ? { owner } : {}),
                effect: 'cleared',
                description: describeSite(snap, s),
            })
        }
        return a
    })
    if (c === 'macros') {
        snap.doc.macros?.forEach((mc, i) =>
            mc.steps.forEach((st, j) => {
                if (st.type === 'call' && st.macro === id)
                    out.push({
                        site: 'macroCall',
                        path: ['macros', i, 'steps', j],
                        owner: { collection: 'macros', id: snap.keys.macros[i]! },
                        effect: 'removed',
                        description: `Call step ${j + 1} in macro "${mc.id}" is removed`,
                    })
            }),
        )
    }
    return out
}

function describeSite(snap: Snapshot, s: ActionSite): string {
    const d = snap.doc
    switch (s.site) {
        case 'keymap':
            return `Key ${s.position} on layer "${s.layer}" becomes no-op (block)`
        case 'encoder':
            return `Knob ${s.position} ${s.path.at(-1)} on layer "${s.layer}" becomes no-op (block)`
        case 'slider':
            return `Slider ${s.position} ${s.path.at(-1)} on layer "${s.layer}" becomes no-op (block)`
        case 'combo':
            return `Output of combo "${d.combos![s.owner!.index]!.name}" becomes no-op (block)`
        case 'tapDance':
            return `Tap ${Number(s.path[3]) + 1} of tap-dance "${d.tapDances![s.owner!.index]!.id}" becomes no-op (block)`
        case 'modMorph':
            return `${s.path[3] === 0 ? 'Normal' : 'Modified'} output of mod-morph "${d.modMorphs![s.owner!.index]!.id}" becomes no-op (block)`
        case 'leaderSequence':
            return `Output of leader sequence "${d.leaderSequences![s.owner!.index]!.sequence.join(' ')}" becomes no-op (block)`
        default:
            return s.path.join('.')
    }
}

const NONE: CanonAction = { type: 'none' }

/* ── operations (pure: snapshot in, snapshot out) ───────────────────────── */

function definitionIds(doc: BehaviorDoc): Set<string> {
    const ids = new Set<string>()
    for (const c of DEFINITIONS) for (const v of listOf(doc, c)) ids.add((v as { id: string }).id)
    return ids
}

/** `want` if free, else `want_2`, `want_3`, … (ids are unique across all
 *  definition kinds: they share the TBL_NAMES namespace). */
export function freshId(doc: BehaviorDoc, c: DefinitionCollection, want?: string): string {
    const taken = definitionIds(doc)
    const base = want?.trim() || ID_PREFIX[c]
    if (want?.trim() && !taken.has(base)) return base
    for (let n = want?.trim() ? 2 : 1; ; n++) if (!taken.has(`${base}_${n}`)) return `${base}_${n}`
}

const clone = <T>(v: T): T => structuredClone(v)

export function createEntity<C extends BehaviorCollection>(
    snap: Snapshot,
    c: C,
    value: BehaviorCollectionValues[C],
    index?: number,
): { snap: Snapshot; id: string } {
    let v = clone(value)
    if (isDefinition(c)) {
        v = { ...v, id: freshId(snap.doc, c, (v as { id?: string }).id) }
    }
    const list = [...listOf(snap.doc, c)]
    const at = index === undefined ? list.length : Math.max(0, Math.min(index, list.length))
    list.splice(at, 0, v)
    const key = newKey(c)
    const keys = { ...snap.keys, [c]: [...snap.keys[c]] }
    keys[c].splice(at, 0, key)
    return { snap: { doc: withList(snap.doc, c, list), keys }, id: key }
}

export function updateEntity<C extends BehaviorCollection>(
    snap: Snapshot,
    ref: EntityRef & { collection: C },
    value: BehaviorCollectionValues[C],
): Snapshot {
    const c = ref.collection
    const i = indexOf(snap, ref)
    if (i < 0) throw new Error(`No ${c} entry ${ref.id}`)
    const v = clone(value)
    let doc = snap.doc
    if (isDefinition(c)) {
        const oldId = (listOf(doc, c)[i] as { id: string }).id
        const newId = (v as { id: string }).id
        if (!newId || !newId.trim()) throw new Error('A definition needs a name')
        if (newId !== oldId) {
            if (definitionIds(doc).has(newId)) throw new Error(`The name "${newId}" is taken`)
            doc = renameRefs(doc, c, oldId, newId)
            // A self-call inside the edited macro follows the rename too.
            if (c === 'macros') {
                const mv = v as BehaviorCollectionValues['macros']
                mv.steps = mv.steps.map((s) =>
                    s.type === 'call' && s.macro === oldId ? { ...s, macro: newId } : s,
                )
            }
        }
    }
    const list = [...listOf(doc, c)]
    list[i] = v
    return { doc: withList(doc, c, list), keys: snap.keys }
}

function renameRefs(doc: BehaviorDoc, c: DefinitionCollection, from: string, to: string): BehaviorDoc {
    let out = mapActions(doc, (a) => (refersTo(a, c, from) ? ({ ...a, ref: to } as CanonAction) : a))
    if (c === 'macros') out = mapCalls(out, from, () => to)
    return out
}

export function duplicateEntity<C extends BehaviorCollection>(
    snap: Snapshot,
    ref: EntityRef & { collection: C },
): { snap: Snapshot; id: string } {
    const i = indexOf(snap, ref)
    if (i < 0) throw new Error(`No ${ref.collection} entry ${ref.id}`)
    const v = clone(listOf(snap.doc, ref.collection)[i]!)
    if (isDefinition(ref.collection)) {
        const def = v as { id: string; _redacted?: boolean }
        if (def._redacted) throw new Error('A private macro read from the device cannot be copied')
        def.id = freshId(snap.doc, ref.collection, `${def.id}_copy`)
    }
    return createEntity(snap, ref.collection, v, i + 1)
}

export function moveEntity(snap: Snapshot, ref: EntityRef, to: number): Snapshot {
    const c = ref.collection
    const i = indexOf(snap, ref)
    if (i < 0) throw new Error(`No ${c} entry ${ref.id}`)
    const list = [...listOf(snap.doc, c)]
    const keys = [...snap.keys[c]]
    const dest = Math.max(0, Math.min(to, list.length - 1))
    list.splice(dest, 0, ...list.splice(i, 1))
    keys.splice(dest, 0, ...keys.splice(i, 1))
    return { doc: withList(snap.doc, c, list), keys: { ...snap.keys, [c]: keys } }
}

/** Remove the entry and clear every use: cells / outputs → `none` (explicit
 *  block, never transparent), macro calls removed, composite slots kept. */
export function deleteEntity(snap: Snapshot, ref: EntityRef): Snapshot {
    const c = ref.collection
    const i = indexOf(snap, ref)
    if (i < 0) throw new Error(`No ${c} entry ${ref.id}`)
    let doc = snap.doc
    if (isDefinition(c)) {
        const id = (listOf(doc, c)[i] as { id: string }).id
        doc = mapActions(doc, (a) => (refersTo(a, c, id) ? NONE : a))
        if (c === 'macros') doc = mapCalls(doc, id, () => null)
    }
    const list = [...listOf(doc, c)]
    list.splice(i, 1)
    const keys = [...snap.keys[c]]
    keys.splice(i, 1)
    return { doc: withList(doc, c, list), keys: { ...snap.keys, [c]: keys } }
}
