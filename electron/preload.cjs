// Preload for the dsh-wealth desktop window.
//
// The window shows the plain /app UI (client.js over the loopback service); it needs
// no privileged IPC to work. This preload therefore exposes only an inert, read-only
// marker so the page *could* detect it is running inside the desktop shell — nothing
// that grants filesystem, network, or token access.
//
// Kept CommonJS (.cjs) because sandboxed preload scripts must not be ES modules.
const { contextBridge } = require('electron')

try {
  contextBridge.exposeInMainWorld('dshDesktop', Object.freeze({
    app: 'dsh-wealth',
    electron: process.versions.electron,
  }))
} catch {
  // contextBridge unavailable (e.g. non-sandboxed contexts in tests): no-op.
}
