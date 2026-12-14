// pattern-check: skip — barrel for board sources (boards plan §4.7, §7.1).
export type {
    BoardIndex,
    BoardSource,
    BoardSourceConfig,
    BoardSourceKind,
    BoardWriteResult,
    Catalog,
    CatalogClashWarning,
    CatalogFileByKind,
    CatalogFileRow,
    CatalogIndexEntry,
    CatalogKind,
    CatalogLoadResult,
    ControllerEntry,
    DeviceEntry,
    FileKind,
    PartEntry,
    Provenance,
    SocEntry,
    SocFamily,
    SourceClass,
} from './types'
export {
    BOARD_SCHEMA_VERSION,
    boardIndexSchema,
    controllerSchema,
    parseBoardJson,
    partSchema,
    socFamilySchema,
    socSchema,
} from './schema'
export { assertSafeRelativePath } from './safety'
export {
    loadCatalog,
    mergeCatalog,
    preloadControllerFiles,
    readCatalogFile,
    type CatalogFile,
    type ListedSource,
} from './merger'
export { BUILTIN_SOURCE_ID, builtinBoardSource, getBuiltinCatalog } from './builtin'
export { catalogFamilies, resolveCatalogController, socFacts, type ResolvedController } from './resolve'
export { createGithubBoardSource, githubSourceClass, type GithubBoardSourceOptions } from './githubSource'
export { createMemoryBoardSource, type MemoryBoardSourceOptions } from './memorySource'
export { lintDeviceHardware, type LintOptions } from './lint'
