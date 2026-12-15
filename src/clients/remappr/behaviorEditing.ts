// Pattern check: Facade (Tier 1) — applied — one object behind the optional
// KeyboardService.behaviorEditing member; owns the undo stack and delegates every
// mutation to the pure snapshot operations in behaviorDocument.ts. The service
// (host) owns the draft itself, so keymap edits and legacy setters see the same
// document.

import type {
    BehaviorCollection,
    BehaviorCollectionInfo,
    BehaviorCollectionValues,
    BehaviorDiagnostic,
    BehaviorEditingApi,
    BehaviorEditingChange,
    BehaviorEntity,
    BehaviorLimit,
    DeletionPreview,
    EntityRef,
    UsageLocation,
} from '../../behaviorEditing'
import type { Diagnostic } from '../../config/diagnostics'
import {
    COLLECTIONS,
    createEntity,
    deleteEntity,
    duplicateEntity,
    entityLabel,
    findUsages,
    indexOf,
    isDefinition,
    listOf,
    moveEntity,
    type BehaviorDoc,
    type Snapshot,
    updateEntity,
} from './behaviorDocument'

export interface BehaviorEditingHost {
    readonly readOnly: boolean
    /** The live draft: committed config + every pending edit (keymap too). */
    current(): Snapshot
    /** Make `next` the draft (marks pending, bumps the revision). */
    replace(next: Snapshot): void
    revision(): number
    /** Whether the installed image has the collection's table / behavior;
     *  undefined = unknown (older firmware) and treated as supported. */
    supported(c: BehaviorCollection): boolean | undefined
    limits(c: BehaviorCollection): readonly (Omit<BehaviorLimit, 'used'> & { used?: number | null })[] | undefined
    /** Compile `doc` exactly as commit() would; diagnostics only. */
    compile(doc: BehaviorDoc): readonly Diagnostic[]
    /** Calls to macro `key` hidden inside redacted private macros (device
     *  GET_PRIVATE_CALLS). `unknown` = not (yet) read: deletion stays refused.
     *  Absent = no device support: any redacted macro conceals. */
    hiddenMacroCalls?(snap: Snapshot, key: string): { usages: UsageLocation[]; unknown: boolean }
}

const LABEL: Record<BehaviorCollection, string> = {
    macros: 'macro',
    tapDances: 'tap-dance',
    holdTaps: 'hold-tap',
    modMorphs: 'mod-morph',
    combos: 'combo',
    keyOverrides: 'key override',
    leaderSequences: 'leader sequence',
    conditionalLayers: 'conditional layer',
    autocorrect: 'autocorrect entry',
    altRepeat: 'alternate-repeat pair',
}

export class RemapprBehaviorEditing implements BehaviorEditingApi {
    private undoStack: Snapshot[] = []
    private redoStack: Snapshot[] = []
    /** Revision the stacks belong to; any other edit invalidates them. */
    private stackRevision = -1
    private readonly listeners = new Set<(c: BehaviorEditingChange) => void>()

    constructor(private readonly host: BehaviorEditingHost) {}

    collections(): readonly BehaviorCollectionInfo[] {
        const snap = this.host.current()
        return COLLECTIONS.map((c) => this.info(c, snap))
    }

    private info(c: BehaviorCollection, snap: Snapshot): BehaviorCollectionInfo {
        const supported = this.host.supported(c) ?? true
        const limits = this.host.limits(c)
        const count = listOf(snap.doc, c).length
        const capacity = limits?.find((l) => l.resource === 0)?.max ?? null
        const operations: BehaviorCollectionInfo['operations'] = this.host.readOnly
            ? ['read']
            : supported
              ? ['read', 'create', 'update', 'delete']
              : // Not built: what is there stays inspectable and removable.
                ['read', 'delete']
        let reason: string | undefined
        if (this.host.readOnly) reason = 'This device is read-only here.'
        else if (!supported) reason = `This firmware image has no ${LABEL[c]} support.`
        return {
            collection: c,
            supported,
            operations,
            capacity,
            ...(limits
                ? { limits: limits.map((l) => ({ ...l, used: l.used ?? (l.resource === 0 ? count : null) })) }
                : {}),
            ...(reason ? { reason } : {}),
        }
    }

    revision(): number {
        return this.host.revision()
    }

    list<C extends BehaviorCollection>(c: C): BehaviorEntity<C>[] {
        const snap = this.host.current()
        return listOf(snap.doc, c).map((v, i) => this.entity(snap, c, i, v))
    }

    get<C extends BehaviorCollection>(
        ref: EntityRef & { collection: C },
    ): BehaviorEntity<C> | undefined {
        const snap = this.host.current()
        const i = indexOf(snap, ref)
        return i < 0 ? undefined : this.entity(snap, ref.collection, i, listOf(snap.doc, ref.collection)[i]!)
    }

    private entity<C extends BehaviorCollection>(
        snap: Snapshot,
        c: C,
        i: number,
        v: BehaviorCollectionValues[C],
    ): BehaviorEntity<C> {
        const redacted = c === 'macros' && (v as { _redacted?: boolean })._redacted
        return {
            ref: { collection: c, id: snap.keys[c][i]! },
            label: entityLabel(c, v),
            value: structuredClone(v),
            usageCount: isDefinition(c) ? this.usagesIn(snap, c, i).length : 0,
            editable: !this.host.readOnly && !redacted,
            ...(redacted
                ? {
                      blockedReason:
                          'The device keeps this private macro’s steps secret; enter them again to change it.',
                  }
                : {}),
        }
    }

    private assert(c: BehaviorCollection, op: 'create' | 'update' | 'delete'): void {
        const info = this.info(c, this.host.current())
        if (!info.operations.includes(op)) {
            throw new Error(info.reason ?? `Cannot ${op} a ${LABEL[c]} here.`)
        }
    }

    /** Apply one step: record the inverse, then make `next` the draft. */
    private step(next: Snapshot): void {
        const before = this.host.current()
        if (this.stackRevision !== this.host.revision()) this.undoStack = []
        this.undoStack.push(before)
        this.redoStack = []
        this.host.replace(next)
        this.settle()
    }

    private settle(): void {
        this.stackRevision = this.host.revision()
        const change = {
            revision: this.stackRevision,
            canUndo: this.canUndo(),
            canRedo: this.canRedo(),
        }
        for (const cb of this.listeners) cb(change)
    }

    create<C extends BehaviorCollection>(
        c: C,
        value: BehaviorCollectionValues[C],
        opts?: { index?: number },
    ): EntityRef & { collection: C } {
        this.assert(c, 'create')
        const { snap, id } = createEntity(this.host.current(), c, value, opts?.index)
        this.step(snap)
        return { collection: c, id }
    }

    update<C extends BehaviorCollection>(
        ref: EntityRef & { collection: C },
        value: BehaviorCollectionValues[C],
    ): void {
        this.assert(ref.collection, 'update')
        const cur = this.get(ref)
        if (cur && !cur.editable) throw new Error(cur.blockedReason ?? 'Not editable here.')
        this.step(updateEntity(this.host.current(), ref, value))
    }

    duplicate<C extends BehaviorCollection>(
        ref: EntityRef & { collection: C },
    ): EntityRef & { collection: C } {
        this.assert(ref.collection, 'create')
        const { snap, id } = duplicateEntity(this.host.current(), ref)
        this.step(snap)
        return { collection: ref.collection, id }
    }

    move(ref: EntityRef, toIndex: number): void {
        this.assert(ref.collection, 'update')
        this.step(moveEntity(this.host.current(), ref, toIndex))
    }

    usages(ref: EntityRef): UsageLocation[] {
        const snap = this.host.current()
        const i = indexOf(snap, ref)
        return i < 0 ? [] : this.usagesIn(snap, ref.collection, i)
    }

    /** Visible uses plus, for a macro, the calls hidden in private macros. */
    private usagesIn(snap: Snapshot, c: BehaviorCollection, i: number): UsageLocation[] {
        if (!isDefinition(c)) return []
        const own = findUsages(snap, c, (listOf(snap.doc, c)[i] as { id: string }).id)
        if (c !== 'macros' || !this.host.hiddenMacroCalls) return own
        return [...own, ...this.host.hiddenMacroCalls(snap, snap.keys.macros[i]!).usages]
    }

    /** Whether a redacted private macro might call macro #i unseen. */
    private concealedCall(snap: Snapshot, i: number): boolean {
        const macros = snap.doc.macros ?? []
        if (!this.host.hiddenMacroCalls) return macros.some((m, j) => j !== i && m._redacted)
        return this.host.hiddenMacroCalls(snap, snap.keys.macros[i]!).unknown
    }

    previewDelete(ref: EntityRef): DeletionPreview {
        const snap = this.host.current()
        const i = indexOf(snap, ref)
        if (i < 0) throw new Error(`No ${LABEL[ref.collection]} ${ref.id}`)
        const v = listOf(snap.doc, ref.collection)[i]!
        const diagnostics: BehaviorDiagnostic[] = []
        // A redacted private macro's hidden steps may call the target; only
        // the device can say (GET_PRIVATE_CALLS, plan §5 private data).
        const concealed = ref.collection === 'macros' && this.concealedCall(snap, i)
        if (concealed) {
            diagnostics.push({
                level: 'error',
                entity: ref,
                message: this.host.hiddenMacroCalls
                    ? 'A private macro on the device may call this macro, and its calls have not been read ' +
                      'from the device yet. Wait a moment, or reconnect if this persists.'
                    : 'A private macro on the device may call this macro, and its steps are hidden. ' +
                      'Load the complete config from a trusted file before deleting it.',
            })
        }
        try {
            this.assert(ref.collection, 'delete')
        } catch (e) {
            diagnostics.push({ level: 'error', entity: ref, message: (e as Error).message })
        }
        return {
            revision: this.host.revision(),
            target: ref,
            label: entityLabel(ref.collection, v),
            affected: this.usages(ref),
            removedRules: [],
            concealed,
            diagnostics,
            allowed: !diagnostics.some((d) => d.level === 'error'),
        }
    }

    applyDelete(preview: DeletionPreview): void {
        if (preview.revision !== this.host.revision()) {
            throw new Error('The config changed since this preview; review the deletion again.')
        }
        if (!preview.allowed) {
            throw new Error(preview.diagnostics.find((d) => d.level === 'error')?.message ?? 'Deletion not allowed.')
        }
        this.step(deleteEntity(this.host.current(), preview.target))
    }

    canUndo(): boolean {
        return this.stackRevision === this.host.revision() && this.undoStack.length > 0
    }

    canRedo(): boolean {
        return this.stackRevision === this.host.revision() && this.redoStack.length > 0
    }

    undo(): boolean {
        if (!this.canUndo()) return false
        this.redoStack.push(this.host.current())
        this.host.replace(this.undoStack.pop()!)
        this.settle()
        return true
    }

    redo(): boolean {
        if (!this.canRedo()) return false
        this.undoStack.push(this.host.current())
        this.host.replace(this.redoStack.pop()!)
        this.settle()
        return true
    }

    validate(): BehaviorDiagnostic[] {
        const snap = this.host.current()
        const out: BehaviorDiagnostic[] = []
        for (const c of COLLECTIONS) {
            const max = this.host.limits(c)?.find((l) => l.resource === 0)?.max
            const n = listOf(snap.doc, c).length
            if (max !== undefined && n > max) {
                out.push({
                    level: 'error',
                    message: `Too many ${LABEL[c]} entries: needs ${n}, ${max} available.`,
                    field: c,
                    required: n,
                    available: max,
                })
            }
        }
        for (const d of this.host.compile(snap.doc)) {
            const [c, i] = d.path
            const entity =
                typeof c === 'string' &&
                typeof i === 'number' &&
                (COLLECTIONS as readonly string[]).includes(c)
                    ? snap.keys[c as BehaviorCollection][i]
                    : undefined
            out.push({
                level: d.level,
                message: d.message,
                path: d.path,
                ...(d.field !== undefined ? { field: d.field } : {}),
                ...(d.required !== undefined ? { required: d.required } : {}),
                ...(d.available !== undefined ? { available: d.available } : {}),
                ...(entity ? { entity: { collection: c as BehaviorCollection, id: entity } } : {}),
            })
        }
        return out
    }

    onChange(cb: (c: BehaviorEditingChange) => void): () => void {
        this.listeners.add(cb)
        return () => this.listeners.delete(cb)
    }

    /** Data behind the views changed (e.g. hidden private calls were read):
     *  tell listeners to re-read without touching the undo stacks. */
    refresh(): void {
        const change = { revision: this.host.revision(), canUndo: this.canUndo(), canRedo: this.canRedo() }
        for (const cb of this.listeners) cb(change)
    }

    /** The service committed or discarded: earlier steps no longer apply. */
    reset(): void {
        this.undoStack = []
        this.redoStack = []
        this.settle()
    }
}
