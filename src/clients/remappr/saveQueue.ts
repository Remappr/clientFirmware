// pattern-check: skip — one promise chain

/** Runs a device's saves, discards and resets one at a time, in call order. A
 *  second save cannot mix its chunks with the first one's, and a discard asked
 *  for during a save goes back to what that save wrote. */
export function saveQueue(): <T>(run: () => Promise<T>) => Promise<T> {
    let last: Promise<unknown> = Promise.resolve()
    return (run) => {
        const mine = last.then(run)
        last = mine.catch(() => undefined)
        return mine
    }
}
