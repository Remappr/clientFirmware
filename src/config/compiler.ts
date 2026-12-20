// Pattern check: Strategy (Tier 1) — applied — per-firmware KeymapCompiler swappable behind one interface; mirrors the existing per-firmware KeycodeCodec Strategy (codec.ts). The renderer/download picks a target and compiles uniformly.
//
// A compiler lowers the canonical ConfigKeymap straight to firmware artifacts
// (ExportedFile[]) + diagnostics — no lossy round-trip through the runtime
// KeyAction model. Keycode spellings come from the catalog (names.ts);
// feature gating comes from CAPABILITY_MATRIX (capabilities.ts).

import type { ExportedFile } from '../types'
import type { Catalog, SourceClass } from './boards/types'
import { DiagnosticBag, type Diagnostic } from './diagnostics'
import type { BuildFacts } from './compilers/remappr/buildFacts'
import type { ConfigKeymap, Target } from './types'

export interface CompileResult {
    files: ExportedFile[]
    diagnostics: Diagnostic[]
}

export interface CompileOptions {
    /** Where the board came from (boards plan §4.7); the remappr-board build
     *  identity reports it. Default: `local`. */
    sourceClass?: SourceClass
    /** The board catalog the remappr-board compiler reads controllers, SoCs
     *  and memory maps from (boards plan §4.4). Default: the built-in one. */
    catalog?: Catalog
    /** The firmware's app/remappr/build-facts.json for the firmware the bundle
     *  is built with. Default: the copy in this package. */
    buildFacts?: BuildFacts
}

export interface KeymapCompiler {
    readonly target: Target
    compile(config: ConfigKeymap, opts?: CompileOptions): CompileResult
}

// Shared helper for concrete compilers: run an emit fn with a fresh bag.
export function runCompile(
    config: ConfigKeymap,
    emit: (config: ConfigKeymap, diag: DiagnosticBag, opts?: CompileOptions) => ExportedFile[],
    opts?: CompileOptions,
): CompileResult {
    const diag = new DiagnosticBag()
    const files = emit(config, diag, opts)
    return { files, diagnostics: [...diag.all] }
}

// Registry is populated by the concrete compiler modules (avoids an import
// cycle: each compiler imports this file, not the other way around).
const REGISTRY = new Map<Target, KeymapCompiler>()

export function registerCompiler(c: KeymapCompiler): void {
    REGISTRY.set(c.target, c)
}

export function getCompiler(target: Target): KeymapCompiler {
    const c = REGISTRY.get(target)
    if (!c) throw new Error(`No compiler registered for target "${target}"`)
    return c
}

export function hasCompiler(target: Target): boolean {
    return REGISTRY.has(target)
}
