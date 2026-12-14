#!/usr/bin/env node
// The `remappr-board-gen` bin; the logic (and its test) is in boardGen.ts.
import { boardGen } from './boardGen'

// Typed locally: the package's d.ts build has no Node globals.
const proc = (globalThis as unknown as { process: { argv: string[]; exitCode?: number } }).process
void boardGen(proc.argv.slice(2)).then((code) => (proc.exitCode = code))
