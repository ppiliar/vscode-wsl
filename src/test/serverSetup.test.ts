import './vscodeMock';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    generateBashInstallScript,
    generateBashStopScript,
    parseServerInstallOutput,
    ServerInstallError,
} from '../serverSetup';

test('parseServerInstallOutput parses markers and ignores surrounding noise', () => {
    const id = 'abc123';
    const raw = [
        'noisy banner line',
        `${id}: start`,
        'exitCode==0==',
        'errorKind====',
        'listeningOn==41235==',
        'connectionToken==tok-val==',
        'nodePath==/home/user/.vscodium-server/bin/c1/node==',
        'serverPid==9876==',
        `${id}: end`,
        'trailing line',
    ].join('\n');

    const parsed = parseServerInstallOutput(raw, id);
    assert.ok(parsed);
    assert.equal(parsed.exitCode, '0');
    assert.equal(parsed.errorKind, '');
    assert.equal(parsed.listeningOn, '41235');
    assert.equal(parsed.connectionToken, 'tok-val');
    assert.equal(parsed.nodePath, '/home/user/.vscodium-server/bin/c1/node');
    assert.equal(parsed.serverPid, '9876');
});

test('parseServerInstallOutput returns undefined when markers are missing', () => {
    assert.equal(parseServerInstallOutput('no markers here', 'id1'), undefined);
    assert.equal(parseServerInstallOutput('id1: start\nexitCode==0==', 'id1'), undefined);
});

test('generateBashInstallScript uses flock, closes fd 9, daemonizes, and omits sleep 300 loop', () => {
    const script = generateBashInstallScript({
        id: 'test-id',
        quality: 'stable',
        commit: 'deadbeef',
        version: '1.90.0',
        release: '24150',
        extensionIds: [],
        envVariables: [],
        serverApplicationName: 'codium-server',
        serverDataFolderName: '.vscodium-server',
        serverDownloadUrlTemplate: 'https://example.com/${version}/${commit}.tar.gz',
        connectionToken: 'fixed-token',
    });

    assert.match(script, /exec 9>"\$SERVER_LOCKFILE"/);
    assert.match(script, /flock -w 60 9/);
    assert.match(script, /setsid nohup "\$SERVER_SCRIPT".*9>&- &/);
    assert.match(script, /probe_server_port/);
    assert.match(script, /\$\(seq 1 30\)/);
    assert.doesNotMatch(script, /sleep 300/);
});

test('generateBashStopScript acquires lock and avoids matching bridge node -e processes', () => {
    const script = generateBashStopScript({
        id: 'stop-id',
        commit: 'deadbeef',
        serverApplicationName: 'codium-server',
        serverDataFolderName: '.vscodium-server',
    });

    assert.match(script, /flock -w 30 9/);
    assert.match(script, /grep -F -e "\$SERVER_SCRIPT" -e "\$SERVER_DIR\/out\/"/);
    assert.match(script, /stop-id: start/);
    assert.match(script, /stop-id: end/);
});

test('ServerInstallError preserves transient flag and defaults to false', () => {
    const perm = new ServerInstallError('permanent failure');
    assert.equal(perm.transient, false);
    assert.equal(perm.message, 'permanent failure');

    const trans = new ServerInstallError('transient failure', true);
    assert.equal(trans.transient, true);
    assert.equal(trans.message, 'transient failure');
});
