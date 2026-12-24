const fs = require('node:fs');

// Windows refuses a rename over a file that is open in another process.
const IN_USE_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Replaces a file by rename, so that a writer ended at any moment leaves the last complete
 * content; `writeFileSync` on the file itself empties it first.
 */
function replaceFileSync(file, text) {
  const temporary = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(temporary, text);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(temporary, file);
      return;
    } catch (error) {
      if (attempt >= 100 || !IN_USE_ERRORS.has(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

module.exports = { replaceFileSync };
