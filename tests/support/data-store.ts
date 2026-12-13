import { create } from "zustand"

/**
 * one in memory data store for every test file
 *
 * bun shares module mocks across test files and keeps the first one, so all
 * files that mock `@/lib/stores/data` use this same object
 */
export const INSTANCE = "conn-1:server-a"

export const connection = {
  id: "conn-1",
  endpoint: "https://coolify.example.com",
  token: "t",
}

/** connection ids as saved on disk, which ssh pruning waits for */
export const saved = { serverIds: new Set(["conn-1"]) }

export const dataStore = create(() => ({
  hasHydrated: true,
  servers: [connection],
  instances: [
    { id: INSTANCE, uuid: "server-a", connectionId: "conn-1" },
    { id: "conn-1:node:a", uuid: "node:a", connectionId: "conn-1" },
    { id: "conn-1:node_a", uuid: "node_a", connectionId: "conn-1" },
  ],
}))

export const dataStoreModule = {
  useDataStore: dataStore,
  readSavedServerIds: async () => new Set(saved.serverIds),
  saveDataStore: async () => undefined,
}
