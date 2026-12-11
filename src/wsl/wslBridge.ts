import * as cp from 'child_process';
import type * as vscode from 'vscode';
import { Event, EventEmitter } from '../common/event';
import Log from '../common/logger';

export const BRIDGE_SCRIPT = [
    `const net=require('net');`,
    `const port=Number(process.argv[1]);`,
    `const s=net.connect({host:'127.0.0.1',port},()=>{`,
    `s.setNoDelay(true);`,
    `process.stderr.write('READY\\n');`,
    `process.stdin.pipe(s);`,
    `s.pipe(process.stdout);`,
    `});`,
    `s.on('error',(e)=>{process.stderr.write((e&&e.message?e.message:String(e))+'\\n');process.exit(1);});`,
    `s.on('close',()=>process.exit(0));`,
    `process.stdin.on('end',()=>s.end());`,
    `process.stdin.on('error',()=>s.destroy());`,
    `process.stdout.on('error',()=>s.destroy());`,
].join('');

const BRIDGE_READY_TIMEOUT_MS = 10_000;
const BRIDGE_KILL_GRACE_MS = 500;

export type BridgeSpawnFn = (args: string[]) => cp.ChildProcess;

class WSLBridgeConnection implements vscode.ManagedMessagePassing {
    private readonly _onDidReceiveMessage = new EventEmitter<Uint8Array>();
    private readonly _onDidClose = new EventEmitter<Error | undefined>();
    private readonly _onDidEnd = new EventEmitter<void>();

    private hasMessageListener = false;
    private readonly pendingMessages: Uint8Array[] = [];
    private endedByClient = false;
    private closed = false;
    private killTimer: NodeJS.Timeout | undefined;

    public readonly onDidReceiveMessage: vscode.Event<Uint8Array> = ((listener: (e: Uint8Array) => any, thisArgs?: any, disposables?: vscode.Disposable[]) => {
        this.hasMessageListener = true;
        const disposable = this._onDidReceiveMessage.event(listener, thisArgs, disposables);
        if (this.pendingMessages.length > 0) {
            const queued = this.pendingMessages.splice(0, this.pendingMessages.length);
            for (const chunk of queued) {
                this._onDidReceiveMessage.fire(chunk);
            }
        }
        return disposable;
    }) as vscode.Event<Uint8Array>;

    public readonly onDidClose: vscode.Event<Error | undefined> = this._onDidClose.event as Event<Error | undefined>;
    public readonly onDidEnd: vscode.Event<void> = this._onDidEnd.event as Event<void>;

    constructor(
        private readonly proc: cp.ChildProcess,
        private readonly distroName: string,
        private readonly port: number,
        private readonly logger: Pick<Log, 'trace' | 'info' | 'warn' | 'error'>
    ) {
        this.proc.stdin?.on('error', (err: Error) => {
            this.logger.trace(`WSL bridge stdin error (port=${this.port}): ${err.message}`, undefined, this.distroName);
            this.finalize(this.endedByClient ? undefined : err);
        });

        this.proc.stdout?.on('error', (err: Error) => {
            this.logger.trace(`WSL bridge stdout error (port=${this.port}): ${err.message}`, undefined, this.distroName);
            this.finalize(this.endedByClient ? undefined : err);
        });

        this.proc.stderr?.on('error', (err: Error) => {
            this.logger.trace(`WSL bridge stderr error (port=${this.port}): ${err.message}`, undefined, this.distroName);
        });

        this.proc.stdout?.on('data', (chunk: Buffer) => {
            const data = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
            if (this.hasMessageListener) {
                this._onDidReceiveMessage.fire(data);
            } else {
                this.pendingMessages.push(data);
            }
        });

        this.proc.on('error', (err: Error) => {
            this.logger.error(`WSL bridge process error (port=${this.port})`, err, this.distroName);
            this.finalize(this.endedByClient ? undefined : err);
        });

        this.proc.on('exit', (code, signal) => {
            if (this.killTimer) {
                clearTimeout(this.killTimer);
                this.killTimer = undefined;
            }
            if (this.endedByClient || code === 0) {
                this.logger.trace(`WSL bridge closed cleanly (port=${this.port}, code=${code}, signal=${signal ?? 'none'})`, undefined, this.distroName);
                this.finalize(undefined);
            } else {
                const err = new Error(`WSL bridge exited unexpectedly (code=${code}, signal=${signal ?? 'none'})`);
                this.logger.warn(err.message, undefined, this.distroName);
                this.finalize(err);
            }
        });
    }

    public send(data: Uint8Array): void {
        if (this.closed || !this.proc.stdin || this.proc.stdin.destroyed || !this.proc.stdin.writable) {
            return;
        }
        this.proc.stdin.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    }

    public end(): void {
        if (this.closed || this.endedByClient) {
            return;
        }
        this.endedByClient = true;
        this.logger.trace(`Ending WSL bridge connection (port=${this.port})`, undefined, this.distroName);

        if (this.proc.stdin && !this.proc.stdin.destroyed) {
            this.proc.stdin.end();
        }

        this.killTimer = setTimeout(() => {
            if (!this.closed && !this.proc.killed) {
                this.proc.kill();
            }
        }, BRIDGE_KILL_GRACE_MS);
    }

    private finalize(error: Error | undefined): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        if (this.killTimer) {
            clearTimeout(this.killTimer);
            this.killTimer = undefined;
        }
        this._onDidClose.fire(error);
        this._onDidEnd.fire();
        this._onDidReceiveMessage.dispose();
        this._onDidClose.dispose();
        this._onDidEnd.dispose();
    }
}

export function createWSLBridgeConnection(
    distroName: string,
    nodePath: string,
    port: number,
    logger: Pick<Log, 'trace' | 'info' | 'warn' | 'error'>,
    spawnFn?: BridgeSpawnFn
): Promise<vscode.ManagedMessagePassing> {
    const args = ['--distribution', distroName, '--', nodePath, '-e', BRIDGE_SCRIPT, String(port)];
    const proc = spawnFn
        ? spawnFn(args)
        : cp.spawn('wsl.exe', args, {
            windowsHide: true,
            windowsVerbatimArguments: false,
            stdio: ['pipe', 'pipe', 'pipe'],
        });

    logger.info(`Opening WSL stdio bridge to 127.0.0.1:${port}`, undefined, distroName);

    return new Promise<vscode.ManagedMessagePassing>((resolve, reject) => {
        let settled = false;
        let stderrBuffer = '';
        let readyBuffer = '';

        const onStreamError = (err: Error) => {
            if (!settled) {
                failStartup(new Error(`WSL bridge stream error before READY: ${err.message}`));
            }
        };

        const cleanupStartupListeners = () => {
            clearTimeout(readyTimer);
            proc.stderr?.off('data', onStderrData);
            proc.stdin?.off('error', onStreamError);
            proc.stdout?.off('error', onStreamError);
            proc.stderr?.off('error', onStreamError);
            proc.off('error', onStartupError);
            proc.off('exit', onStartupExit);
        };

        const failStartup = (err: Error) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanupStartupListeners();
            if (!proc.killed) {
                proc.kill();
            }
            reject(err);
        };

        const readyTimer = setTimeout(() => {
            const detail = stderrBuffer.trim();
            failStartup(new Error(`Timed out waiting for WSL bridge handshake (port=${port})${detail ? `: ${detail}` : ''}`));
        }, BRIDGE_READY_TIMEOUT_MS);

        const onStderrData = (chunk: Buffer) => {
            const text = chunk.toString('utf8');
            if (settled) {
                const trimmed = text.trim();
                if (trimmed) {
                    logger.trace(`WSL bridge stderr: ${trimmed}`, undefined, distroName);
                }
                return;
            }

            stderrBuffer += text;
            readyBuffer += text;
            const lines = readyBuffer.split(/\r?\n/);
            readyBuffer = lines.pop() ?? '';

            if (lines.some(line => line.trim() === 'READY')) {
                settled = true;
                cleanupStartupListeners();

                // Forward post-startup stderr diagnostics
                proc.stderr?.on('data', (lateChunk: Buffer) => {
                    const trimmed = lateChunk.toString('utf8').trim();
                    if (trimmed) {
                        logger.trace(`WSL bridge stderr: ${trimmed}`, undefined, distroName);
                    }
                });

                logger.info(`WSL stdio bridge connected (port=${port})`, undefined, distroName);
                resolve(new WSLBridgeConnection(proc, distroName, port, logger));
            }
        };

        const onStartupError = (err: Error) => {
            failStartup(new Error(`Failed spawning WSL bridge process: ${err.message}`));
        };

        const onStartupExit = (code: number | null, signal: NodeJS.Signals | null) => {
            const detail = stderrBuffer.trim();
            failStartup(new Error(`WSL bridge exited before READY (code=${code}, signal=${signal ?? 'none'})${detail ? `: ${detail}` : ''}`));
        };

        proc.stderr?.on('data', onStderrData);
        proc.stdin?.on('error', onStreamError);
        proc.stdout?.on('error', onStreamError);
        proc.stderr?.on('error', onStreamError);
        proc.on('error', onStartupError);
        proc.on('exit', onStartupExit);
    });
}
