// Pattern check: no GoF pattern (-) — rejected — unit tests over the pure
// resolveController accessor + a controller round-trip; assertions on data.
import { describe, expect, it } from 'vitest'
import {
    migrateBoardFields,
    parseKeymap,
    preferredSourceJson,
    resolveController,
    serializeKeymap,
} from '../index'
import type { CanonController, ConfigKeymap } from '../index'

const base = (controller?: CanonController, hardware?: object): ConfigKeymap =>
    ({
        schemaVersion: 1,
        kind: 'remappr.keymap',
        meta: { name: 'B', target: 'qmk' },
        keyboard: {
            id: 'b',
            name: 'B',
            keys: [{ x: 0, y: 0, w: 1, h: 1, r: 0 }],
            ...(controller ? { controller } : {}),
            ...(hardware ? { hardware } : {}),
        },
        layers: [{ name: 'base', bindings: [{ type: 'transparent' }] }],
    }) as ConfigKeymap

describe('resolveController', () => {
    it('prefers keyboard.controller over the deprecated hardware fields', () => {
        const c = base({ board: 'nice_nano_v2' }, { board: 'old_board' })
        expect(resolveController(c).board).toBe('nice_nano_v2')
    })

    it('falls back to hardware.board / hardware.shield (pre-controller configs)', () => {
        const c = base(undefined, { board: 'pro_micro', shield: 'corne_left' })
        expect(resolveController(c)).toMatchObject({
            board: 'pro_micro',
            shield: 'corne_left',
        })
    })

    it('returns only set fields and surfaces the QMK identity', () => {
        const c = base({
            processor: 'atmega32u4',
            bootloader: 'atmel-dfu',
            developmentBoard: 'promicro',
            deviceVersion: '1.0.0',
        })
        expect(resolveController(c)).toEqual({
            processor: 'atmega32u4',
            bootloader: 'atmel-dfu',
            developmentBoard: 'promicro',
            deviceVersion: '1.0.0',
        })
    })

    it('round-trips keyboard.controller through serialize → parse', () => {
        const controller: CanonController = {
            board: 'STM32_F103_STM32DUINO',
            processor: 'STM32F103',
            bootloader: 'uf2boot',
            deviceVersion: '0.0.1',
        }
        const back = parseKeymap(serializeKeymap(base(controller)))
        expect(back.keyboard.controller).toEqual(controller)
    })
})

describe('migrateBoardFields (boards plan J1, J2)', () => {
    const SRC = JSON.stringify({
        schemaVersion: 1,
        kind: 'remappr.keymap',
        meta: { name: 'B' },
        keyboard: {
            id: 'b',
            name: 'B',
            keys: [{ x: 0, y: 0 }],
            hardware: { board: 'pro_micro', shield: 'corne_left', studioAcm: true },
        },
        layers: [{ name: 'base', bindings: ['A'] }],
        firmware: { remappr: { storage: 'nvs', other: 1 }, zmk: { x: 1 } },
    })

    it('moves the old fields on load', () => {
        const c = parseKeymap(SRC)
        expect(c.keyboard.controller).toEqual({ board: 'pro_micro', shield: 'corne_left' })
        expect(c.keyboard.hardware).toEqual({ studioAcm: true })
        expect(c.board).toEqual({ storage: 'nvs' })
        expect(c.firmware).toEqual({ remappr: { other: 1 }, zmk: { x: 1 } })
    })

    it('drops them on save, even from a config built without loading', () => {
        const c = base({ board: 'nice_nano_v2' }, { board: 'old_board', shield: 'corne_left' })
        c.firmware = { remappr: { storage: 'zms' } }
        c.board = { storage: 'nvs' }
        const saved = JSON.parse(serializeKeymap(c))
        expect(saved.keyboard.hardware).toBeUndefined()
        // The new field wins when both are set.
        expect(saved.keyboard.controller).toEqual({ board: 'nice_nano_v2', shield: 'corne_left' })
        expect(saved.board).toEqual({ storage: 'nvs' })
        expect(saved.firmware).toBeUndefined()
    })

    it('does not keep an old-field source as the saved text', () => {
        const c = parseKeymap(SRC)
        const saved = preferredSourceJson(c, SRC)
        expect(saved).not.toBe(SRC)
        expect(saved).not.toContain('pro_micro","shield')
        expect(JSON.parse(saved).keyboard.hardware).toEqual({ studioAcm: true })
        // A clean source is still kept verbatim.
        expect(preferredSourceJson(c, saved)).toBe(saved)
    })

    it('leaves a config without old fields as it is', () => {
        const c = base({ board: 'nice_nano_v2' })
        expect(migrateBoardFields(c)).toBe(c)
    })
})
