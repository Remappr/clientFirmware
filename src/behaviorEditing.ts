// Pattern check: no GoF pattern (-) — rejected — plain DTO + facade interface for the
// optional KeyboardService.behaviorEditing member (behavior-editing plan v3 §§4–5).
//
// One canonical draft per node: the adapter performs every create / update /
// delete locally, keeps references by stable entity id, and commits the whole
// draft through the service's ordinary commit(). Wire indices are resolved only
// at compile time, so deleting a definition never re-targets another one.

import type {
    CanonAutocorrectEntry,
    CanonCombo,
    CanonConditionalLayer,
    CanonHoldTapDef,
    CanonKeyOverride,
    CanonLeaderSequence,
    CanonMacro,
    CanonModMorph,
    CanonTapDance,
} from './config/types'

/** One alternate-repeat pair (TBL_ALT_REPEAT v1): HID keyboard usages, each
 *  nonzero and unique across every pair. Repeating after `a` sends `b` and the
 *  reverse. */
export interface AltRepeatPair {
    a: number
    b: number
}

/** Every editable collection and the canonical value it holds. Definitions
 *  (macros, tap-dances, hold-taps, mod-morphs) carry their own persisted `id`;
 *  the rule lists are ordered and keyed by entity id only for this session. */
export interface BehaviorCollectionValues {
    macros: CanonMacro
    tapDances: CanonTapDance
    holdTaps: CanonHoldTapDef
    modMorphs: CanonModMorph
    combos: CanonCombo
    keyOverrides: CanonKeyOverride
    leaderSequences: CanonLeaderSequence
    conditionalLayers: CanonConditionalLayer
    autocorrect: CanonAutocorrectEntry
    altRepeat: AltRepeatPair
}

export type BehaviorCollection = keyof BehaviorCollectionValues

/** Collections whose entries are bound by reference (an action `ref`, a macro
 *  `call`). Deleting one clears or removes every use. */
export type DefinitionCollection = 'macros' | 'tapDances' | 'holdTaps' | 'modMorphs'

export type BehaviorOperation = 'read' | 'create' | 'update' | 'delete'

/** Opaque handle, stable for the life of the service even when the entry is
 *  renamed, moved, or its wire index shifts. Never a display name. */
export type EntityId = string

export interface EntityRef {
    collection: BehaviorCollection
    id: EntityId
}

/** What the adapter lets the app do with one collection on this node. */
export interface BehaviorCollectionInfo {
    collection: BehaviorCollection
    /** The installed image has this collection. `false` with existing entries
     *  still lists them (read) so they can be inspected or deleted. */
    supported: boolean
    /** Operations the app may offer now (write access, connection, schema). */
    operations: readonly BehaviorOperation[]
    /** Primary capacity (entries) from the device's limits; `null` = unknown
     *  (older firmware). Zero is a real limit. Fit is decided by validate(). */
    capacity: number | null
    /** Every reported limit for this collection's table (GET_TABLE_LIMITS),
     *  by resource id. Absent = the device reported none (unknown). */
    limits?: readonly BehaviorLimit[]
    /** Why an operation is missing, in plain words, when one is. */
    reason?: string
}

/** One device limit with the draft's current use of it, when known. */
export interface BehaviorLimit {
    /** GET_TABLE_LIMITS resource id: 0 primary (entries), 1 children across
     *  entries, 2 children per entry, 3 depth, 4/5 recording slots/length. */
    resource: number
    label: string
    unit: 'count' | 'bytes' | 'depth'
    /** Draft usage; `null` when only the compiler can count it (see validate()). */
    used: number | null
    max: number
}

export interface BehaviorEntity<C extends BehaviorCollection = BehaviorCollection> {
    ref: EntityRef & { collection: C }
    /** Display label: the definition id, the combo name, or a summary. */
    label: string
    /** Deep copy of the canonical value; edit it and pass it to update(). */
    value: BehaviorCollectionValues[C]
    /** Number of places that reference this entry (0 for rule lists). */
    usageCount: number
    /** False when the entry holds data the editor can't change losslessly
     *  (redacted private macro, opaque wire carry). */
    editable: boolean
    blockedReason?: string
}

export type UsageSite =
    | 'keymap'
    | 'encoder'
    | 'slider'
    | 'macroCall'
    | 'tapDance'
    | 'modMorph'
    | 'combo'
    | 'leaderSequence'
    | 'holdTapBinding'

/** One place a definition is used. */
export interface UsageLocation {
    site: UsageSite
    /** Layer name for keymap / encoder / slider sites. */
    layer?: string
    /** Key position, encoder or slider slot. */
    position?: number
    /** Owning entity for nested sites (macro call, combo output, …). */
    owner?: EntityRef
    /** Zod-style path into the canonical document. */
    path: (string | number)[]
    /** What deletion does here. `cleared` = set to an explicit no-op
     *  (`&block`), `removed` = step / child removed, `ruleRemoved` = the
     *  owning rule has no valid form and is deleted too. */
    effect: 'cleared' | 'removed' | 'ruleRemoved'
    description: string
}

export interface BehaviorDiagnostic {
    level: 'error' | 'warn'
    message: string
    entity?: EntityRef
    field?: string
    /** Resource shortfall, when the reason is a capacity. */
    required?: number
    available?: number
    path?: (string | number)[]
}

/** Result of previewing a deletion. Valid only while `revision` matches the
 *  draft; applyDelete() refuses a stale preview. */
export interface DeletionPreview {
    revision: number
    target: EntityRef
    label: string
    affected: readonly UsageLocation[]
    /** Rules deleted along with the target (listed separately per plan §5.4). */
    removedRules: readonly EntityRef[]
    /** Set when concealed data (a redacted private macro) might reference the
     *  target; deletion is then refused until a device-side preserve exists. */
    concealed: boolean
    diagnostics: readonly BehaviorDiagnostic[]
    /** False when an error diagnostic blocks the deletion. */
    allowed: boolean
}

export interface BehaviorEditingChange {
    revision: number
    canUndo: boolean
    canRedo: boolean
}

/** Optional KeyboardService member: CRUD over one node's canonical draft.
 *  Every mutation bumps `revision()`, marks the service pending, and lands on
 *  the next commit(); discardChanges() drops it. Absent = the adapter edits
 *  through the legacy fixed-slot APIs only (macros / dynamic). */
export interface BehaviorEditingApi {
    /** Every collection, supported or not (the app hides what it can't show). */
    collections(): readonly BehaviorCollectionInfo[]
    /** Draft revision; increments on every edit, including keymap edits. */
    revision(): number

    list<C extends BehaviorCollection>(collection: C): BehaviorEntity<C>[]
    get<C extends BehaviorCollection>(
        ref: EntityRef & { collection: C },
    ): BehaviorEntity<C> | undefined

    /** Add an entry (at the end, or at `index`). A definition with a missing,
     *  empty or taken `id` gets a fresh unique one. Throws when the collection
     *  does not allow create. Returns the new entity's ref. */
    create<C extends BehaviorCollection>(
        collection: C,
        value: BehaviorCollectionValues[C],
        opts?: { index?: number },
    ): EntityRef & { collection: C }
    /** Replace an entry's value. Renaming a definition (`id` change) rewrites
     *  every reference to it; a taken id throws. */
    update<C extends BehaviorCollection>(
        ref: EntityRef & { collection: C },
        value: BehaviorCollectionValues[C],
    ): void
    /** Copy an entry next to the original; definitions get a fresh id. The
     *  copy has no uses. */
    duplicate<C extends BehaviorCollection>(
        ref: EntityRef & { collection: C },
    ): EntityRef & { collection: C }
    /** Reorder within a collection (rule order matters for combos/overrides). */
    move(ref: EntityRef, toIndex: number): void

    /** Where a definition is used, including indirect and pending uses. */
    usages(ref: EntityRef): UsageLocation[]
    previewDelete(ref: EntityRef): DeletionPreview
    /** Apply exactly the previewed deletion in one undoable step. Throws when
     *  the preview is stale (revision moved) or not allowed. */
    applyDelete(preview: DeletionPreview): void

    canUndo(): boolean
    canRedo(): boolean
    /** Undo / redo the last behaviorEditing step. A keymap or legacy edit made
     *  after it clears the stack (it can't be undone here). */
    undo(): boolean
    redo(): boolean

    /** Compile the whole draft against the device's limits and return the
     *  diagnostics (errors block commit). Nothing is sent. */
    validate(): BehaviorDiagnostic[]

    onChange(cb: (change: BehaviorEditingChange) => void): () => void
}
