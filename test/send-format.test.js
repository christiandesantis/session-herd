'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// What agents send relies on in the installed Claude Code: the receiver's parser and the frame's version key.
const NEEDLES = ['<cross-session-message(?: from=', 'msgV'];

/**
 * The installed Claude Code binary: the first `claude` on PATH that resolves to a native
 * executable rather than a wrapper script, or null.
 */
function claudeBinary() {
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    let real;
    try {
      real = fs.realpathSync(path.join(dir, 'claude'));
    } catch {
      continue;
    }
    const head = Buffer.alloc(4);
    try {
      const fd = fs.openSync(real, 'r');
      fs.readSync(fd, head, 0, 4, 0);
      fs.closeSync(fd);
    } catch {
      continue;
    }
    const elf = head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    const macho = [0xfeedfacf, 0xcffaedfe, 0xcafebabe].includes(head.readUInt32BE(0));
    if (elf || macho) return real;
  }
  return null;
}

/** Which of the strings a file holds, read in chunks that overlap by the longest string. */
function holds(file, needles) {
  const found = new Set();
  const overlap = Math.max(...needles.map((n) => n.length));
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(8 * 1024 * 1024);
  let carry = Buffer.alloc(0);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      const chunk = Buffer.concat([carry, buf.subarray(0, n)]);
      for (const s of needles) if (!found.has(s) && chunk.includes(s)) found.add(s);
      if (found.size === needles.length) break;
      carry = chunk.subarray(chunk.length - overlap);
    }
  } finally {
    fs.closeSync(fd);
  }
  return needles.filter((s) => found.has(s));
}

const bin = claudeBinary();

test('the installed Claude Code still parses the message format agents send writes', { skip: bin ? false : 'no native claude binary on PATH, so the format cannot be checked here' }, () => {
  assert.deepStrictEqual(holds(bin, NEEDLES), NEEDLES, `${bin} no longer holds the cross-session message parser agents send relies on: check DESIGN.md (agents send) before using it`);
});
