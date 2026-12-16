// Pattern check: Proxy (Tier 1) — applied — relayRpc stands in for the
// dongle's RemapprRpc and addresses every call to one node behind it, so the
// keyboard service runs unchanged over the relay.
//
// The dongle relays universal (0xE2) frames only (RUCP §6.2), so the legacy
// flat verbs a keyboard service sends (config staging, device info) go as the
// same commands in the COMMON namespace, which a node dispatches like the
// legacy ones. Mutations go in plaintext: a node that wants a sealed session
// is opened read-only instead (nodeView.ts).
import { ProtocolError } from '../../errors'
import type { ControlResponse } from './protocol'
import { Namespace } from './protocol'
import {
    RELAY_READ_RETRIES,
    type RemapprRpc,
    type UniversalReply,
} from './rpc'

/** A view of `rpc` (the dongle's) that sends every call to node `targetNode`;
 *  with `member`, to that cluster member through the coordinator at
 *  `targetNode` (0: the device on this transport), nested in CLUSTER.RELAY
 *  (universal device model §7.3/§7.4). Closing it leaves `rpc` open. */
export function relayRpc(rpc: RemapprRpc, targetNode: number, member?: number): RemapprRpc {
    const to = member === undefined ? { targetNode } : { targetNode, member }
    const legacy = async (
        cmd: number,
        arg: Uint8Array | undefined,
        opts: { timeoutMs?: number; retries?: number },
    ): Promise<ControlResponse> => {
        const r: UniversalReply = await rpc.callUniversalPlain(
            Namespace.COMMON,
            cmd,
            arg,
            { ...opts, ...to },
        )
        return { cmd, seq: 0, status: r.status, data: r.data }
    }
    const noSession = (): never => {
        throw new ProtocolError('No sealed session to a relayed node')
    }

    return {
        // Reads (and the handshake, which a relayed node never gets here).
        callPlain: (cmd, arg, timeoutMs) =>
            legacy(cmd, arg, { timeoutMs, retries: RELAY_READ_RETRIES }),
        callSealed: async () => noSession(),
        callSealedUniversal: async () => noSession(),
        bindSession: () => undefined,
        // Mutations: sent once, a repeat could run them twice.
        callWrite: (cmd, arg) => legacy(cmd, arg, {}),
        callMutation: (namespace, verb, arg, target) =>
            rpc.callUniversalPlain(namespace, verb, arg, { ...target, ...to }),
        callUniversalPlain: (namespace, verb, arg, opts) =>
            rpc.callUniversalPlain(namespace, verb, arg, { ...opts, ...to }),
        // A sealed frame does not fit the cluster relay's room (51 bytes).
        callSealedRelay: (session, namespace, verb, arg, opts) =>
            member === undefined
                ? rpc.callSealedRelay(session, namespace, verb, arg, {
                      ...opts,
                      targetNode,
                  })
                : noSession(),
        // The dongle does not forward a node's live events.
        subscribeInput: () => () => undefined,
        subscribeRole: async () => async () => undefined,
        onClosed: (cb) => rpc.onClosed(cb),
        close: async () => undefined,
    }
}
