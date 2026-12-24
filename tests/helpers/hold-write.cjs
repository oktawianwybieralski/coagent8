// Preload that stops a process inside one write: it empties the file the write names, as
// `writeFileSync` does first, reports `HELD` on stderr and waits to be ended.
const fs = require('node:fs');

const writeFileSync = fs.writeFileSync;
fs.writeFileSync = (file, ...rest) => {
  if (!String(file).startsWith(process.env.HOLD_WRITE_OF)) return writeFileSync(file, ...rest);
  fs.closeSync(fs.openSync(file, 'w'));
  fs.writeSync(2, 'HELD\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
