import { readTransportIds, type Transport } from './transport'
import { hidFiltersOf, type FirmwareAdapter, type ProbeHint } from './adapter'

const adapters: FirmwareAdapter[] = []

// HID probe ordering. A Transport's byte streams are single-use: a failed probe
// by one adapter can lock or consume them (e.g. VIA's createHidClientFromTransport,
// ZMK's pipeThrough), leaving nothing for the adapter that actually owns the
// device. So over HID we try the owning adapter FIRST and never let a
// guaranteed-miss adapter probe at all. An adapter whose HID filter names
// vendorIds is *specific* — it only handles those VIDs (rank 0 = this device's
// VID, rank 2 = guaranteed miss → skip). One with no vendorIds (usage-page-only,
// e.g. VIA 0xFF60) is *generic* (rank 1). Remappr's filters are VID 0x1209.
// With several filters the adapter is specific only when every one names VIDs.
function hidRank(adapter: FirmwareAdapter, vid: number): number {
    const filters = hidFiltersOf(adapter.discovery)
    if (filters.length === 0 || filters.some((f) => !f.vendorIds?.length)) return 1
    return filters.some((f) => f.vendorIds!.includes(vid)) ? 0 : 2
}

export function registerAdapter(adapter: FirmwareAdapter): void {
    if (adapters.some((a) => a.id === adapter.id)) return
    adapters.push(adapter)
}

export function getAdapters(): readonly FirmwareAdapter[] {
    return adapters
}

/**
 * Run every registered adapter's optional `prepare` warmup. Call once after the
 * clients have registered and before the first connect; a client that needs
 * something from the host (a persisted identity, a cached table) does its own
 * setup here, so the app never calls a named firmware's init function.
 * A failing prepare is logged and skipped — it must not block other firmwares.
 */
export async function prepareAdapters(): Promise<void> {
    await Promise.all(
        adapters.map((a) =>
            a.prepare?.().catch((err) => {
                console.warn(`[firmware] ${a.id}: prepare failed`, err)
            }),
        ),
    )
}

export async function pickAdapter(
    transport: Transport,
    hint?: ProbeHint,
): Promise<FirmwareAdapter | null> {
    // Over HID, order by VID specificity and drop guaranteed-miss specific
    // adapters: otherwise a non-owning adapter's probe consumes/locks the shared
    // single-use transport before the owning adapter is ever tried (the cause of
    // "No firmware adapter handled the device" on a Remappr USB keyboard). Serial
    // /BLE keep the original order — they do not key off a USB VID.
    //
    // Among equally specific HID adapters, the higher Discovery.priority probes
    // first. Registration order is chunk-load order (nondeterministic), and a
    // protocol superset must be asked before its base: every Vial board also
    // answers a VIA probe, so VIA going first silently downgrades it.
    let candidates = adapters
    if (hint?.transportKind === 'hid') {
        const { vid } = readTransportIds(transport)
        if (vid) {
            candidates = adapters
                .filter((a) => hidRank(a, vid) < 2)
                .sort(
                    (a, b) =>
                        hidRank(a, vid) - hidRank(b, vid) ||
                        (b.discovery.priority ?? 0) -
                            (a.discovery.priority ?? 0),
                )
        }
    }
    for (const adapter of candidates) {
        const probe = await adapter
            .canHandle(transport, hint)
            .catch(() => ({ ok: false as const }))
        if (probe.ok) return adapter
    }
    return null
}
