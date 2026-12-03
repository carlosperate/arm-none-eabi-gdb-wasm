// The built GDB in Node: programs for several Arm cores, MI, and a session with a fake target.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
// By the package's name, so Node's `node` export condition picks the entry, as for any user.
import { hasJspi, startGdb } from 'arm-none-eabi-gdb-wasm';
import * as browser from '../lib/index.mjs';
import { fakeTarget } from './fake-target.mjs';

const createGdb = createRequire(import.meta.url)('../dist/gdb.js');
const wasm = readFileSync(new URL('../dist/gdb.wasm', import.meta.url));
const program = (core) => readFileSync(new URL(`fixtures/${core}.elf`, import.meta.url));

// GDB run to its exit on CLI commands, as `-batch` does.
async function batch(core, ...commands) {
  let output = '';
  let errors = '';
  const gdb = await startGdb({
    files: { '/program.elf': program(core) },
    args: Object.freeze(['-nx', '-batch', '/program.elf', ...commands.flatMap((command) => ['-ex', command])]),
    onStdout: (text) => { output += text; }, onStderr: (text) => { errors += text; },
  });
  return { status: await gdb.exited, output, errors };
}

// GDB over MI, as a debugger's front end drives it: records are lines, whatever the writes.
async function startMi(core, onRemote) {
  const waiters = [];
  const records = [];
  let partial = '';
  const gdb = await startGdb({
    files: { '/program.elf': program(core) }, args: ['--interpreter=mi2', '-nx', '-q'],
    onStdout: (text) => {
      const lines = (partial + text).split('\n');
      partial = lines.pop();
      records.push(...lines);
      for (const line of lines) {
        const index = waiters.findIndex((waiter) => line.startsWith(waiter.prefix));
        if (index >= 0) waiters.splice(index, 1)[0].resolve(line);
      }
    },
    onStderr: () => {},
    onRemote,
  });
  const next = (prefix) => new Promise((resolve) => waiters.push({ prefix, resolve }));
  let token = 0;
  // Sends a command, and gives its result record.
  const mi = (command) => {
    token += 1;
    const result = next(`${token}^`);
    gdb.stdin(`${token}${command}\n`);
    return result;
  };
  return { gdb, mi, next, records };
}

// What GDB decides from each program. One core per path: M-profile from the architecture or, for
// v7-M, the profile alone; hard float; BE8, where only data is big-endian; Thumb on a core with both.
const programs = {
  'cortex-m0plus': ['armv6s-m', 'M', 'softvfp', 'little', 'thumb'],
  'cortex-m3': ['armv7', 'M', 'softvfp', 'little', 'thumb'],
  'cortex-m4-hard': ['armv7e-m', 'M', 'vfp', 'little', 'thumb'],
  'cortex-m33': ['armv8-m.main', 'M', 'softvfp', 'little', 'thumb'],
  'cortex-m55-hard': ['armv8.1-m.main', 'M', 'vfp', 'little', 'thumb'],
  'cortex-r5-be8': ['armv7', 'R', 'softvfp', 'big', 'arm'],
  'cortex-a7-thumb': ['armv7', 'A', 'softvfp', 'little', 'thumb'],
  'cortex-a53': ['armv8-a', 'A', 'softvfp', 'little', 'arm'],
};
for (const [core, [architecture, profile, float, endian, code]] of Object.entries(programs)) {
  test(`reads a ${core} program`, async () => {
    const { status, output } = await batch(core, 'show architecture', 'show arm fpu', 'show endian',
      'maint print architecture', 'info line add_one', 'x/i main');
    assert.equal(status, 0);
    const expected = [
      `architecture is set to "auto" (currently "${architecture}")`,
      `floating point model is "auto" (currently "${float}")`,
      `(currently ${endian} endian)`,
      `is_m = ${profile === 'M' ? 'yes' : 'no'}`,
      'Line 2 of "program.c"',
      // GCC keeps the frame in r7 in Thumb code and in r11 in Arm code.
      `<main>:\tpush\t{${code === 'thumb' ? 'r7' : 'r11'}, lr}`,
    ];
    for (const text of expected) assert.ok(output.includes(text), `GDB never said: ${text}`);
  });
}

// With GDB's phony iconv instead of libc's, a symbol lookup warns and UTF-8 prints as escapes.
test('converts text: a UTF-8 string prints as it is, and a lookup gives no warning', async () => {
  const { status, output, errors } = await batch('cortex-m3', 'show host-charset', 'p &counter', 'p "h\\303\\251llo"');
  assert.equal(status, 0);
  assert.match(output, /currently UTF-8/);
  assert.ok(output.includes('$2 = "héllo"'), output);
  assert.equal(errors, '');
});

// Emscripten's sleep spins, blocking the event loop, so no test timeout can fire during it: the run
// is timed once it returns. Should build.sh's posix_spawn answers stop working, start takes 15 s.
test('starts at once: nothing in its start sleeps', async () => {
  const start = performance.now();
  assert.equal((await batch('cortex-m3', 'show version')).status, 0);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1000, `a batch run took ${Math.round(elapsed)} ms`);
});

test('answers MI', async () => {
  const { gdb, mi } = await startMi('cortex-m4-hard');
  assert.match(await mi('-file-exec-and-symbols /program.elf'), /\^done/);
  assert.match(await mi('-break-insert add_one'), /\^done,bkpt=.*func="add_one",file="program\.c".*line="2"/);
  assert.match(await mi('-gdb-exit'), /\^exit/);
  assert.equal(await gdb.exited, 0);
});

test('debugs a target over the remote protocol, and pauses it while it runs', async () => {
  let gdb;
  const target = fakeTarget((bytes) => gdb.remote(bytes));
  const session = await startMi('cortex-m4-hard', (bytes) => target.receive(bytes));
  ({ gdb } = session);
  const { mi, next, records } = session;
  await mi('-gdb-set mi-async off');
  await mi('-file-exec-and-symbols /program.elf');
  assert.match(await mi('-target-select remote /dev/remote'), /\^connected/);
  // Raw mode on a device that is not a terminal logs "get_tty_state failed: Not a tty".
  assert.deepEqual(records.filter((record) => record.includes('tty_state')), []);
  assert.match(await mi('-break-insert -h add_one'), /\^done/);
  const continued = target.continued();
  assert.match(await mi('-exec-continue'), /\^running/);
  await continued;
  const stopped = next('*stopped');
  target.halt();
  assert.match(await stopped, /func="add_one"/);
  assert.match(await mi('-stack-list-frames'), /func="add_one"/);
  assert.match(await mi('-gdb-exit'), /\^exit/);
  assert.equal(await gdb.exited, 0);
});

// A baud rate is set on the connection when it opens, which needs the device to be a terminal.
test('connects at a baud rate set first', async () => {
  let gdb;
  const target = fakeTarget((bytes) => gdb.remote(bytes));
  const session = await startMi('cortex-m4-hard', (bytes) => target.receive(bytes));
  ({ gdb } = session);
  await session.mi('-gdb-set mi-async off');
  await session.mi('-file-exec-and-symbols /program.elf');
  assert.match(await session.mi('-gdb-set serial baud 115200'), /\^done/);
  assert.match(await session.mi('-target-select remote /dev/remote'), /\^connected/);
  assert.match(await session.mi('-gdb-exit'), /\^exit/);
  assert.equal(await gdb.exited, 0);
});

test("gives GDB's exit status, leaving the host's alone", async () => {
  const { status } = await batch('cortex-m4-hard', 'no-such-command');
  assert.equal(status, 1);
  assert.equal(process.exitCode, undefined);
  // An exit code the host sets while GDB runs survives GDB's exit.
  const { gdb, mi } = await startMi('cortex-m4-hard');
  process.exitCode = 7;
  try {
    await mi('-gdb-exit');
    assert.equal(await gdb.exited, 0);
    assert.equal(process.exitCode, 7);
  } finally {
    process.exitCode = undefined;
  }
});

// The console's case: GDB's own prompt as printed, and a long answer whole, with no pager. A pager
// would leave GDB waiting for a key, so the timeout makes that a failure.
test('passes on the prompt as printed, and never pages', { timeout: 5000 }, async () => {
  let output = '';
  let changed = () => {};
  const gdb = await startGdb({
    files: { '/program.elf': program('cortex-m4-hard') }, args: ['-nx', '-q', '/program.elf'],
    onStdout: (text) => { output += text; changed(); }, onStderr: () => {},
  });
  const prompt = () => new Promise((resolve) => {
    changed = () => output.endsWith('(gdb) ') && resolve();
    changed();
  });
  await prompt();
  output = '';
  gdb.stdin('help all\n');
  await prompt();
  assert.ok(!output.includes('--Type <RET>'), 'GDB paged its output');
  assert.ok(output.split('\n').length > 1000, `help all gave ${output.split('\n').length} lines`);
  gdb.stdin('quit\n');
  assert.equal(await gdb.exited, 0);
});

test('the browser entry runs the GDB it is given', async () => {
  let output = '';
  const gdb = await browser.startGdb({ createGdb, wasm, args: ['--version'], onStdout: (text) => { output += text; } });
  assert.equal(await gdb.exited, 0);
  assert.match(output, /^GNU gdb \(GDB\) 17\.2/);
});

test('the Node entry, once a bundle moves it away from dist/, says what to pass and takes it', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'gdb-entry-'));
  try {
    cpSync(new URL('../lib/', import.meta.url), join(folder, 'lib'), { recursive: true });
    const moved = await import(pathToFileURL(join(folder, 'lib', 'node.mjs')));
    await assert.rejects(moved.startGdb(), /could not load GDB from the package's dist\/: a bundled caller passes createGdb and wasm/);
    const gdb = await moved.startGdb({ createGdb, wasm, args: ['--version'], onStdout: () => {} });
    assert.equal(await gdb.exited, 0);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('the browser entry says what it needs', async () => {
  await assert.rejects(browser.startGdb(), /needs createGdb, which dist\/gdb\.js defines/);
  await assert.rejects(browser.startGdb({ createGdb }), /and wasm, the bytes of dist\/gdb\.wasm/);
});

// The timeout turns a startup that never settles, the bug this guards, into a failure.
test('rejects a wasm module that is not GDB', { timeout: 5000 }, async () => {
  const empty = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  await assert.rejects(startGdb({ createGdb, wasm: empty, onStderr: () => {} }));
});

test('refuses a host without JSPI, before loading anything', async () => {
  const { Suspending } = WebAssembly;
  delete WebAssembly.Suspending;
  try {
    assert.equal(hasJspi(), false);
    await assert.rejects(startGdb(), /JSPI/);
    await assert.rejects(browser.startGdb({ createGdb, wasm }), /JSPI/);
  } finally {
    WebAssembly.Suspending = Suspending;
  }
});

test('LICENSES names every notice the build copies, and nothing else', () => {
  const folder = fileURLToPath(new URL('../dist/licenses/', import.meta.url));
  const copied = readdirSync(folder, { recursive: true })
    .filter((path) => statSync(join(folder, path)).isFile())
    .map((path) => `dist/licenses/${path}`);
  const named = readFileSync(new URL('../LICENSES', import.meta.url), 'utf8').match(/dist\/licenses\/\S+/g);
  assert.deepEqual(named.toSorted(), copied.toSorted());
});
