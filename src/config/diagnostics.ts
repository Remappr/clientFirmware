// Pattern check: no GoF pattern (-) — rejected — plain Diagnostic data type + a small mutable collector; no abstraction needed.
//
// Diagnostics are the first-class output of validation + compilation. A
// `path` mirrors Zod's issue-path style (array of object keys / array
// indices) so editor + download surfaces can jump straight to the offending
// binding. `warn` = compiled output dropped a firmware-unsupported feature to
// a no-op; `error` = the config can't be compiled as written.

export type DiagnosticLevel = 'error' | 'warn'

export type DiagnosticPath = (string | number)[]

export interface Diagnostic {
    level: DiagnosticLevel
    message: string
    path: DiagnosticPath
    /** Structured detail an editor can act on (all optional). */
    /** Canonical entity, e.g. "macros:my_macro", "combos:3", "altRepeat:1". */
    entity?: string
    /** Field within that entity ("steps", "keys", "a", ...). */
    field?: string
    /** A capacity shortfall: what the draft needs and what the device holds. */
    required?: number
    available?: number
    /** The (table, resource) limit a capacity diagnostic is about. */
    table?: number
    resource?: number
}

/** The optional structured fields of a Diagnostic. */
export type DiagnosticDetail = Omit<Diagnostic, 'level' | 'message' | 'path'>

/** Dotted, Zod-style rendering of a path: ['layers', 0, 'bindings', 3] -> "layers.0.bindings.3". */
export function formatPath(path: DiagnosticPath): string {
    return path.join('.')
}

/** Accumulates diagnostics during a validate/compile pass. */
export class DiagnosticBag {
    private readonly items: Diagnostic[] = []

    error(message: string, path: DiagnosticPath = [], detail?: DiagnosticDetail): void {
        this.items.push({ level: 'error', message, path, ...detail })
    }

    warn(message: string, path: DiagnosticPath = [], detail?: DiagnosticDetail): void {
        this.items.push({ level: 'warn', message, path, ...detail })
    }

    push(d: Diagnostic): void {
        this.items.push(d)
    }

    get all(): readonly Diagnostic[] {
        return this.items
    }

    get errors(): Diagnostic[] {
        return this.items.filter((d) => d.level === 'error')
    }

    get warnings(): Diagnostic[] {
        return this.items.filter((d) => d.level === 'warn')
    }

    hasErrors(): boolean {
        return this.items.some((d) => d.level === 'error')
    }
}
