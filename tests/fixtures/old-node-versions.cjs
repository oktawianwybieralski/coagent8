// Preload that makes a process report Node.js 24.14.1 with SQLite 3.51.2, the newest release
// below the minimum. Usage: NODE_OPTIONS=--require="<this file>"
for (const [name, value] of Object.entries({ node: '24.14.1', sqlite: '3.51.2' })) {
  Object.defineProperty(process.versions, name, { value, configurable: true, enumerable: true });
}
