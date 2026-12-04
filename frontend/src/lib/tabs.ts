type Persisted = {
  persist: { getOptions: () => { name?: string }; rehydrate: () => Promise<void> | void }
}

const followed = new Map<string, Persisted>()
let following = false

export const followingOtherTab = (): boolean => following

window.addEventListener('storage', (event) => {
  const store = event.key ? followed.get(event.key) : undefined
  if (!store) return
  following = true
  try {
    void store.persist.rehydrate()
  } finally {
    following = false
  }
})

export function followOtherTabs(store: Persisted): void {
  const name = store.persist.getOptions().name
  if (name) followed.set(name, store)
}
