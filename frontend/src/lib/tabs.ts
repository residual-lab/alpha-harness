type Persisted = {
  persist: { getOptions: () => { name?: string }; rehydrate: () => Promise<void> | void }
}

const followed = new Map<string, Persisted>()

window.addEventListener('storage', (event) => {
  if (event.key) void followed.get(event.key)?.persist.rehydrate()
})

export function followOtherTabs(store: Persisted): void {
  const name = store.persist.getOptions().name
  if (name) followed.set(name, store)
}
