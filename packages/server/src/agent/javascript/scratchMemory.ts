// What all scratch stores hold in the server's own memory between scripts, published or waiting to
// be, so that it counts in the memory for scripts beside their processes.
let held = 0
const listeners = new Set<() => void>()

export const scratchMemory = {
  get bytes(): number {
    return held
  },
  /** Calls the listener whenever some of it has come free. */
  onFreed(listener: () => void): void {
    listeners.add(listener)
  }
}

/** One store's part of it. */
interface ScratchAccount {
  readonly set: (bytes: number) => void
}

const openAccount = (): ScratchAccount => {
  let own = 0
  return {
    set: (bytes) => {
      const freed = bytes < own
      held += bytes - own
      own = bytes
      if (freed) for (const listener of listeners) listener()
    }
  }
}

/** A store its run forgot to clear must not take from the others for good. */
const forgotten = new FinalizationRegistry<ScratchAccount>((account) => account.set(0))

export const scratchAccount = (store: object): ScratchAccount => {
  const account = openAccount()
  forgotten.register(store, account)
  return account
}
