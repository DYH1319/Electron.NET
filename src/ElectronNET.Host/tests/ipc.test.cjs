const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const implementation = fs.readFileSync(path.join(__dirname, '../api/ipc.js'), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function bridge(timeout) {
    const socket = new EventEmitter();
    socket.connected = true;
    const timers = new Map();
    const handlers = new Map();
    const ipcMain = {
        on() {},
        handle: (channel, handler) => handlers.set(channel, handler),
        removeHandler: channel => handlers.delete(channel),
    };
    const module = { exports: {} };
    vm.runInNewContext(implementation, {
        module,
        require: () => ({ ipcMain }),
        setTimeout(callback, milliseconds) {
            const timer = Symbol();
            timers.set(timer, { callback, milliseconds });
            return timer;
        },
        clearTimeout: timer => timers.delete(timer),
    });
    module.exports(socket);
    socket.emit('registerHandleIpcMainChannel', 'test', timeout);
    return {
        socket,
        invoke: args => handlers.get('test')({ preventDefault() {} }, args),
        expire(milliseconds) {
            for (const [timer, entry] of timers) {
                if (entry.milliseconds === milliseconds) {
                    timers.delete(timer);
                    entry.callback();
                }
            }
        },
        timers,
    };
}

test('rejects an unanswered request and ignores its late response', async () => {
    const { socket, invoke, expire, timers } = bridge();
    const sent = [];
    socket.on('test', ([, , id]) => sent.push(id));
    const timedOut = assert.rejects(invoke('first'), /ERR_IPC_RESPONSE_TIMEOUT/);
    await flush();
    expire(120000);
    await timedOut;

    const second = invoke('second');
    await flush();
    socket.emit('testHandle', sent[0], 'late');
    socket.emit('testHandle', sent[1], 'current');
    assert.equal(await second, 'current');
    assert.equal(timers.size, 0);
});

test('rejects both dispatched and queued work at disconnect, even without a response deadline', async () => {
    const { socket, invoke, timers } = bridge(0);
    const sent = [];
    socket.on('test', ([, args]) => sent.push(args));
    const first = assert.rejects(invoke('first'), /ERR_IPC_BRIDGE_DISCONNECTED/);
    await flush();
    assert.equal(timers.size, 0);

    const queued = assert.rejects(invoke('queued'), /ERR_IPC_BRIDGE_DISCONNECTED/);
    socket.connected = false;
    socket.emit('disconnect');
    await Promise.all([first, queued]);
    assert.deepEqual(sent, ['first']);
    assert.equal(timers.size, 0);
});
