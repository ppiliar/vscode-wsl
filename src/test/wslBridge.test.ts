import test from 'node:test';
import assert from 'node:assert/strict';
import * as cp from 'child_process';
import * as net from 'net';
import { BRIDGE_SCRIPT, createWSLBridgeConnection } from '../wsl/wslBridge';

const noopLogger = {
    trace: () => { },
    info: () => { },
    warn: () => { },
    error: () => { },
};

function spawnLocalBridge(args: string[]): cp.ChildProcess {
    // args shape: ['--distribution', distroName, '--', nodePath, '-e', BRIDGE_SCRIPT, String(port)]
    const port = args[args.length - 1];
    return cp.spawn(process.execPath, ['-e', BRIDGE_SCRIPT, port], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
    });
}

test('createWSLBridgeConnection relays bidirectional binary traffic and closes cleanly on end()', async () => {
    const server = net.createServer((socket) => {
        socket.on('data', (chunk) => {
            socket.write(chunk);
        });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as net.AddressInfo;

    try {
        const conn = await createWSLBridgeConnection('Ubuntu', process.execPath, address.port, noopLogger, spawnLocalBridge);

        const received: Buffer[] = [];
        let closedError: Error | undefined = new Error('not-called');
        let ended = false;

        conn.onDidReceiveMessage((data) => {
            received.push(Buffer.from(data));
        });
        conn.onDidClose((err) => {
            closedError = err;
        });

        const endPromise = new Promise<void>((resolve) => {
            conn.onDidEnd(() => {
                ended = true;
                resolve();
            });
        });

        const payload1 = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x41, 0x42]);
        const payload2 = Buffer.from('hello-wsl-bridge', 'utf8');
        conn.send(payload1);
        conn.send(payload2);

        await new Promise<void>((resolve, reject) => {
            const deadline = setTimeout(() => reject(new Error('Timed out waiting for echoed bytes')), 3000);
            const check = () => {
                const total = Buffer.concat(received);
                if (total.length >= payload1.length + payload2.length) {
                    clearTimeout(deadline);
                    assert.deepEqual(total, Buffer.concat([payload1, payload2]));
                    resolve();
                } else {
                    setTimeout(check, 20);
                }
            };
            check();
        });

        conn.end();
        await endPromise;

        assert.equal(closedError, undefined);
        assert.equal(ended, true);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test('createWSLBridgeConnection rejects when target port refuses connections', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    await assert.rejects(
        () => createWSLBridgeConnection('Ubuntu', process.execPath, port, noopLogger, spawnLocalBridge),
        /WSL bridge exited before READY/
    );
});
