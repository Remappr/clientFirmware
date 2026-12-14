// pattern-check: skip — types for board sources and the merged catalog.
import type { z } from 'zod'

import type { boardIndexSchema, controllerSchema, partSchema, socFamilySchema, socSchema } from './schema'

/** `socs/<vendor>/<family>/family.json`: facts every SoC of the family shares. */
export type SocFamily = z.output<typeof socFamilySchema>
/** `socs/<vendor>/<family>/<soc>.json`. */
export type SocEntry = z.output<typeof socSchema>
/** `controllers/<vendor>/<id>/controller.json`. */
export type ControllerEntry = z.output<typeof controllerSchema>
/** `parts/<kind>/<id>.json`. */
export type PartEntry = z.output<typeof partSchema>
/** The generated `index.json` of one source. */
export type BoardIndex = z.output<typeof boardIndexSchema>
/** One device row of `index.json`; the device.json itself is a ConfigKeymap. */
export type DeviceEntry = BoardIndex['devices'][number]

export type CatalogKind = 'socs' | 'controllers' | 'parts' | 'devices'
/** The `index.json` row type per kind. */
export interface CatalogIndexEntry {
    socs: BoardIndex['socs'][number]
    controllers: BoardIndex['controllers'][number]
    parts: BoardIndex['parts'][number]
    devices: DeviceEntry
}

export type BoardSourceKind = 'builtin' | 'github' | 'git' | 'folder'

/**
 * What the image's build identity says about where its board came from
 * (§4.7, D11): `official` = built-in or Remappr/boards at a tag, `private` =
 * any other source, `local` = a JSON with no source. Never a repo, URL or ref.
 */
export type SourceClass = 'official' | 'private' | 'local'

/** One row of the app's `boardSources` setting (§4.7). Order is priority. */
export type BoardSourceConfig =
    | { id: string; kind: 'builtin' }
    | { id: string; kind: 'github'; repo: string; ref: string; auth?: string }
    | { id: string; kind: 'git'; url: string; ref: string }
    | { id: string; kind: 'folder'; path: string }

/** Where a save-back went (a GitHub source: a PR branch, never `main`). */
export interface BoardWriteResult {
    branch?: string
    compareUrl?: string
    commitSha?: string
}

/**
 * A folder with the boards-repo layout (§4.1). `builtin` and `github` live
 * in the client; `folder` and `git` are given by the host (Node, Electron,
 * File System Access), so the client stays browser- and Node-safe.
 */
export interface BoardSource {
    /** Unique in a source list; no ":" (it qualifies refs as `<id>:<entry>`). */
    readonly id: string
    readonly kind: BoardSourceKind
    readonly sourceClass: SourceClass
    /** The commit the source is read at, once known (after `list()`). */
    readonly commitSha?: string
    /** The parsed `index.json`; the merger checks it. */
    list(): Promise<unknown>
    /** One file's text. Rejects unsafe paths (`assertSafeRelativePath`). */
    read(path: string): Promise<string>
    /** The same, at once, for a source that holds its files (built-in, a
     *  local folder); board-gen is synchronous and reads through it. */
    readSync?(path: string): string
    write?(path: string, text: string, message: string): Promise<BoardWriteResult>
}

/** A catalog row and where it came from. */
export interface Provenance<T> {
    readonly entry: T
    readonly sourceId: string
    readonly sourceClass: SourceClass
    readonly commitSha?: string
}

/** Two sources define the same id: the first wins (§4.7). */
export interface CatalogClashWarning {
    readonly kind: CatalogKind
    readonly id: string
    /** The source whose entry is used. */
    readonly winner: string
    /** The source whose entry is hidden (still reachable as `<shadowed>:<id>`). */
    readonly shadowed: string
    readonly message: string
}

/** The merged, read-only view of every source. */
export interface Catalog {
    /** Sources in priority order. */
    readonly sources: readonly BoardSource[]
    /** Winning row per bare id. */
    readonly entries: { readonly [K in CatalogKind]: ReadonlyMap<string, Provenance<CatalogIndexEntry[K]>> }
    /** `<id>` (first source that has it) or `<source>:<id>`. */
    resolve<K extends CatalogKind>(kind: K, ref: string): Provenance<CatalogIndexEntry[K]> | undefined
    /**
     * The checked file behind a row, without waiting: from the cache that
     * `readCatalogFile` fills, else read now from a source with `readSync`.
     * Undefined when the ref is unknown or its source can only be read
     * asynchronously and has not been yet; throws when the file is bad.
     */
    file<K extends FileKind>(kind: K, ref: string): CatalogFileRow<K> | undefined
    /** A text file of the row's source, at once (`readSync`, else the cache). */
    text(sourceId: string, path: string): string | undefined
}

/** The kinds whose files are checked by the client. */
export type FileKind = Exclude<CatalogKind, 'devices'>

/** Parsed file per kind. */
export interface CatalogFileByKind {
    socs: SocEntry
    controllers: ControllerEntry
    parts: PartEntry
}

/** A row, its parsed file, and where the file lives in its source. */
export type CatalogFileRow<K extends FileKind> = Provenance<CatalogIndexEntry[K]> & {
    data: CatalogFileByKind[K]
    /** The file's path in its source (`controllers/st/x/controller.json`). */
    filePath: string
}

export interface CatalogLoadResult {
    catalog: Catalog
    warnings: CatalogClashWarning[]
    /** Sources that could not be read or checked; they are left out. */
    errors: { sourceId: string; message: string }[]
}
