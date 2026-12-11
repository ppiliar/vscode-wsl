import * as crypto from 'crypto';
import Log from './common/logger';
import { getVSCodeServerConfig } from './serverConfig';
import { WSLManager } from './wsl/wslManager';

export interface ServerInstallOptions {
    id: string;
    quality: string;
    commit: string;
    version: string;
    release?: string; // vscodium specific
    extensionIds: string[];
    envVariables: string[];
    serverApplicationName: string;
    serverDataFolderName: string;
    serverDownloadUrlTemplate: string;
    connectionToken?: string;
    forceRestart?: boolean;
}

export interface ServerInstallResult {
    exitCode: number;
    listeningOn: number;
    connectionToken: string;
    nodePath: string;
    serverPid: number;
    logFile: string;
    osReleaseId: string;
    arch: string;
    platform: string;
    tmpDir: string;
    [key: string]: any;
}

export class ServerInstallError extends Error {
    constructor(message: string, public readonly transient: boolean = false) {
        super(message);
        this.name = 'ServerInstallError';
    }
}

const DEFAULT_DOWNLOAD_URL_TEMPLATE = 'https://github.com/VSCodium/vscodium/releases/download/${version}.${release}/vscodium-reh-${os}-${arch}-${version}.${release}.tar.gz';
const INSTALL_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 30_000;

function escapeSingleQuotesForBash(script: string): string {
    // Fish shell does not support heredoc so use bash -c '...' with '\'' escaping
    return `'${script.replace(/'/g, `'\\''`)}'`;
}

export async function installCodeServer(
    wslManager: WSLManager,
    distroName: string,
    serverDownloadUrlTemplate: string | undefined,
    extensionIds: string[],
    envVariables: string[],
    logger: Log,
    forceRestart = false
): Promise<ServerInstallResult> {
    const scriptId = crypto.randomBytes(12).toString('hex');

    let vscodeServerConfig;
    try {
        vscodeServerConfig = await getVSCodeServerConfig(logger);
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        throw new ServerInstallError(message, false);
    }

    const installOptions: ServerInstallOptions = {
        id: scriptId,
        version: vscodeServerConfig.version,
        commit: vscodeServerConfig.commit,
        quality: vscodeServerConfig.quality,
        release: vscodeServerConfig.release,
        extensionIds,
        envVariables,
        serverApplicationName: vscodeServerConfig.serverApplicationName,
        serverDataFolderName: vscodeServerConfig.serverDataFolderName,
        serverDownloadUrlTemplate: serverDownloadUrlTemplate || vscodeServerConfig.serverDownloadUrlTemplate || DEFAULT_DOWNLOAD_URL_TEMPLATE,
        connectionToken: crypto.randomUUID(),
        forceRestart,
    };

    const installServerScript = generateBashInstallScript(installOptions);
    logger.info(`Ensuring WSL server is running (commit=${installOptions.commit}, forceRestart=${forceRestart})`, undefined, distroName);

    const resp = await wslManager.exec('bash', ['-c', escapeSingleQuotesForBash(installServerScript)], distroName);

    let commandOutput: { stdout: string; stderr: string; exitCode: number };
    try {
        commandOutput = await waitForWSLCommand(resp, INSTALL_TIMEOUT_MS, 'Server install/start');
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        throw new ServerInstallError(message, true);
    }

    if (commandOutput.stderr) {
        logger.trace('Server install command stderr:', commandOutput.stderr, distroName);
    }
    logger.trace('Server install command stdout:', redactSensitiveOutput(commandOutput.stdout), distroName);

    const resultMap = parseServerInstallOutput(commandOutput.stdout, scriptId);
    if (!resultMap) {
        logger.error('Failed parsing server install script output', redactSensitiveOutput(commandOutput.stdout) || commandOutput.stderr, distroName);
        throw new ServerInstallError(`Failed parsing install script output (wsl exitCode=${commandOutput.exitCode})`, true);
    }

    const exitCode = parseInt(resultMap.exitCode, 10);
    if (exitCode !== 0) {
        const isTransient = resultMap.errorKind === 'transient' || exitCode === 2;
        const message = `Couldn't install/start VS Code server in WSL distro "${distroName}" (exitCode=${exitCode}, errorKind=${resultMap.errorKind || 'unknown'})`;
        logger.error(message, redactSensitiveOutput(commandOutput.stdout), distroName);
        throw new ServerInstallError(message, isTransient);
    }

    const listeningOn = parseInt(resultMap.listeningOn, 10);
    if (!Number.isFinite(listeningOn) || listeningOn <= 0) {
        throw new ServerInstallError(`Invalid listening port returned by WSL server: "${resultMap.listeningOn}"`, true);
    }

    if (!resultMap.connectionToken) {
        throw new ServerInstallError('Missing connection token from WSL server install output', true);
    }

    if (!resultMap.nodePath) {
        throw new ServerInstallError('Missing nodePath from WSL server install output', true);
    }

    const serverPid = parseInt(resultMap.serverPid, 10) || 0;
    const remoteEnvVars = Object.fromEntries(Object.entries(resultMap).filter(([key]) => envVariables.includes(key)));

    logger.info(
        `WSL server ready on 127.0.0.1:${listeningOn} (pid=${serverPid}, node=${resultMap.nodePath}, arch=${resultMap.arch}, os=${resultMap.osReleaseId})`,
        undefined,
        distroName
    );

    return {
        exitCode,
        listeningOn,
        connectionToken: resultMap.connectionToken,
        nodePath: resultMap.nodePath,
        serverPid,
        logFile: resultMap.logFile,
        osReleaseId: resultMap.osReleaseId,
        arch: resultMap.arch,
        platform: resultMap.platform,
        tmpDir: resultMap.tmpDir,
        ...remoteEnvVars
    };
}

export async function stopCodeServer(wslManager: WSLManager, distroName: string, logger: Log): Promise<void> {
    const scriptId = crypto.randomBytes(12).toString('hex');
    const vscodeServerConfig = await getVSCodeServerConfig(logger);

    const stopScript = generateBashStopScript({
        id: scriptId,
        commit: vscodeServerConfig.commit,
        serverApplicationName: vscodeServerConfig.serverApplicationName,
        serverDataFolderName: vscodeServerConfig.serverDataFolderName,
    });

    logger.info(`Stopping WSL server (commit=${vscodeServerConfig.commit})`, undefined, distroName);
    const resp = await wslManager.exec('bash', ['-c', escapeSingleQuotesForBash(stopScript)], distroName);
    const commandOutput = await waitForWSLCommand(resp, STOP_TIMEOUT_MS, 'Server stop');

    if (commandOutput.stderr) {
        logger.trace('Server stop command stderr:', commandOutput.stderr, distroName);
    }
    logger.trace('Server stop command stdout:', redactSensitiveOutput(commandOutput.stdout), distroName);

    const resultMap = parseServerInstallOutput(commandOutput.stdout, scriptId);
    if (!resultMap || parseInt(resultMap.exitCode, 10) !== 0) {
        throw new Error(`Failed stopping WSL server in "${distroName}" (exitCode=${commandOutput.exitCode})`);
    }

    logger.info(`WSL server stopped (stoppedPid=${resultMap.stoppedPid || 'none'})`, undefined, distroName);
}

function redactSensitiveOutput(output: string): string {
    return output.replace(/^(connectionToken==).*?(==)$/gm, '$1<redacted>$2');
}

async function waitForWSLCommand(
    resp: { stdout: string; stderr: string; exitPromise: Promise<{ exitCode: number }>; kill?: () => void },
    timeoutMs: number,
    label: string
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    let timer: NodeJS.Timeout | undefined;
    try {
        const result = await Promise.race([
            resp.exitPromise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    resp.kill?.();
                    reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`));
                }, timeoutMs);
            })
        ]);
        return { stdout: resp.stdout, stderr: resp.stderr, exitCode: result.exitCode };
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

export function parseServerInstallOutput(str: string, scriptId: string): { [k: string]: string } | undefined {
    const startResultStr = `${scriptId}: start`;
    const endResultStr = `${scriptId}: end`;

    const startResultIdx = str.indexOf(startResultStr);
    if (startResultIdx < 0) {
        return undefined;
    }

    const endResultIdx = str.indexOf(endResultStr, startResultIdx + startResultStr.length);
    if (endResultIdx < 0) {
        return undefined;
    }

    const installResult = str.substring(startResultIdx + startResultStr.length, endResultIdx);

    const resultMap: { [k: string]: string } = {};
    const resultArr = installResult.split(/\r?\n/);
    for (const line of resultArr) {
        if (!line) {
            continue;
        }
        const sepIdx = line.indexOf('==');
        if (sepIdx <= 0) {
            continue;
        }
        const key = line.slice(0, sepIdx);
        const rest = line.slice(sepIdx + 2);
        const endValIdx = rest.lastIndexOf('==');
        resultMap[key] = endValIdx >= 0 ? rest.slice(0, endValIdx) : rest;
    }

    return resultMap;
}

export function generateBashInstallScript({
    id,
    quality,
    version,
    commit,
    release,
    extensionIds,
    envVariables,
    serverApplicationName,
    serverDataFolderName,
    serverDownloadUrlTemplate,
    connectionToken,
    forceRestart
}: ServerInstallOptions): string {
    const extensions = extensionIds.map(extId => '--install-extension ' + extId).join(' ');
    const token = connectionToken || crypto.randomUUID();
    const forceRestartFlag = forceRestart ? '1' : '0';

    return `
# Server installation and daemonized startup script

TMP_DIR="\${XDG_RUNTIME_DIR:-"/tmp"}"

DISTRO_VERSION="${version}"
DISTRO_COMMIT="${commit}"
DISTRO_QUALITY="${quality}"
DISTRO_VSCODIUM_RELEASE="${release ?? ''}"
FORCE_RESTART="${forceRestartFlag}"

SERVER_APP_NAME="${serverApplicationName}"
SERVER_INITIAL_EXTENSIONS="${extensions}"
SERVER_LISTEN_FLAG="--port=0"
SERVER_DATA_DIR="$HOME/${serverDataFolderName}"
SERVER_DIR="$SERVER_DATA_DIR/bin/$DISTRO_COMMIT"
SERVER_SCRIPT="$SERVER_DIR/bin/$SERVER_APP_NAME"
SERVER_NODE="$SERVER_DIR/node"
SERVER_LOGFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.log"
SERVER_PIDFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.pid"
SERVER_TOKENFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.token"
SERVER_LOCKFILE="$SERVER_DATA_DIR/.$DISTRO_COMMIT.lock"
SERVER_OS=
SERVER_ARCH=
SERVER_CONNECTION_TOKEN=
SERVER_DOWNLOAD_URL=
SERVER_PID=

LISTENING_ON=
OS_RELEASE_ID=
ARCH=
PLATFORM=

print_install_results_and_exit() {
    local code="$1"
    local err_kind="\${2:-}"
    echo "${id}: start"
    echo "exitCode==$code=="
    echo "errorKind==$err_kind=="
    echo "listeningOn==$LISTENING_ON=="
    echo "connectionToken==$SERVER_CONNECTION_TOKEN=="
    echo "nodePath==$SERVER_NODE=="
    echo "serverPid==$SERVER_PID=="
    echo "logFile==$SERVER_LOGFILE=="
    echo "osReleaseId==$OS_RELEASE_ID=="
    echo "arch==$ARCH=="
    echo "platform==$PLATFORM=="
    echo "tmpDir==$TMP_DIR=="
    ${envVariables.map(envVar => `echo "${envVar}==$${envVar}=="`).join('\n')}
    echo "${id}: end"
    exit 0
}

# Check if platform is supported
PLATFORM="$(uname -s)"
case $PLATFORM in
    Linux)
        SERVER_OS="linux"
        ;;
    *)
        echo "Error platform not supported: $PLATFORM"
        print_install_results_and_exit 1 "permanent"
        ;;
esac

# Check machine architecture
ARCH="$(uname -m)"
case $ARCH in
    x86_64 | amd64)
        SERVER_ARCH="x64"
        ;;
    armv7l | armv8l)
        SERVER_ARCH="armhf"
        ;;
    arm64 | aarch64)
        SERVER_ARCH="arm64"
        ;;
    *)
        echo "Error architecture not supported: $ARCH"
        print_install_results_and_exit 1 "permanent"
        ;;
esac

# https://www.freedesktop.org/software/systemd/man/os-release.html
OS_RELEASE_ID="$(grep -i '^ID=' /etc/os-release 2>/dev/null | sed 's/^ID=//gi' | sed 's/"//g')"
if [[ -z $OS_RELEASE_ID ]]; then
    OS_RELEASE_ID="$(grep -i '^ID=' /usr/lib/os-release 2>/dev/null | sed 's/^ID=//gi' | sed 's/"//g')"
    if [[ -z $OS_RELEASE_ID ]]; then
        OS_RELEASE_ID="unknown"
    fi
fi

# Ensure server data directory and acquire exclusive lock
mkdir -p "$SERVER_DATA_DIR"
if (( $? > 0 )); then
    echo "Error creating server data directory $SERVER_DATA_DIR"
    print_install_results_and_exit 1 "permanent"
fi

if command -v flock >/dev/null 2>&1; then
    exec 9>"$SERVER_LOCKFILE"
    if ! flock -w 60 9; then
        echo "Error acquiring server lockfile $SERVER_LOCKFILE"
        print_install_results_and_exit 2 "transient"
    fi
fi

if [[ ! -d $SERVER_DIR ]]; then
    mkdir -p "$SERVER_DIR"
    if (( $? > 0 )); then
        echo "Error creating server install directory $SERVER_DIR"
        print_install_results_and_exit 1 "permanent"
    fi
fi

SERVER_DOWNLOAD_URL="$(echo "${serverDownloadUrlTemplate.replace(/\$\{/g, '\\${')}" | sed "s/\\\${quality}/$DISTRO_QUALITY/g" | sed "s/\\\${version}/$DISTRO_VERSION/g" | sed "s/\\\${commit}/$DISTRO_COMMIT/g" | sed "s/\\\${os}/$SERVER_OS/g" | sed "s/\\\${arch}/$SERVER_ARCH/g" | sed "s/\\\${release}/$DISTRO_VSCODIUM_RELEASE/g")"

# Download and extract server if missing
if [[ ! -f $SERVER_SCRIPT ]] || [[ ! -x $SERVER_NODE ]]; then
    if [[ "$SERVER_OS" = "dragonfly" ]] || [[ "$SERVER_OS" = "freebsd" ]]; then
        echo "Error $SERVER_OS needs manual installation of remote extension host"
        print_install_results_and_exit 1 "permanent"
    fi

    TMP_ARCHIVE="$SERVER_DIR/vscode-server.tar.gz.tmp.$$"
    rm -f "$TMP_ARCHIVE"

    if command -v wget >/dev/null 2>&1; then
        wget --tries=3 --timeout=15 --continue --no-verbose -O "$TMP_ARCHIVE" "$SERVER_DOWNLOAD_URL"
    elif command -v curl >/dev/null 2>&1; then
        curl --retry 3 --connect-timeout 15 --location --show-error --silent --output "$TMP_ARCHIVE" "$SERVER_DOWNLOAD_URL"
    else
        echo "Error no tool (wget or curl) to download server binary"
        print_install_results_and_exit 1 "permanent"
    fi

    if (( $? > 0 )); then
        echo "Error downloading server from $SERVER_DOWNLOAD_URL"
        rm -f "$TMP_ARCHIVE"
        print_install_results_and_exit 2 "transient"
    fi

    tar -xf "$TMP_ARCHIVE" --strip-components 1 -C "$SERVER_DIR"
    if (( $? > 0 )); then
        echo "Error while extracting server contents"
        rm -f "$TMP_ARCHIVE"
        print_install_results_and_exit 1 "permanent"
    fi

    rm -f "$TMP_ARCHIVE"

    if [[ ! -f $SERVER_SCRIPT ]] || [[ ! -x $SERVER_NODE ]]; then
        echo "Error server contents are corrupted or missing node binary"
        print_install_results_and_exit 1 "permanent"
    fi
else
    echo "Server script already installed in $SERVER_SCRIPT"
fi

probe_server_port() {
    local port="$1"
    if [[ -z "$port" ]] || [[ ! -x "$SERVER_NODE" ]]; then
        return 1
    fi
    "$SERVER_NODE" -e "const s=require('net').connect(Number(process.argv[1]),'127.0.0.1',()=>{s.end();process.exit(0);});s.setTimeout(2000,()=>{s.destroy();process.exit(1);});s.on('error',()=>process.exit(1));" "$port" >/dev/null 2>&1
}

stop_existing_server() {
    local pid="$1"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
        for _ in 1 2 3 4 5 6; do
            if ! kill -0 "$pid" 2>/dev/null; then
                break
            fi
            sleep 0.5
        done
        if kill -0 "$pid" 2>/dev/null; then
            kill -9 "$pid" 2>/dev/null || true
        fi
    fi
    rm -f "$SERVER_PIDFILE" "$SERVER_LOGFILE" "$SERVER_TOKENFILE"
}

find_server_pid() {
    local pid=""
    if [[ -f "$SERVER_PIDFILE" ]]; then
        pid="$(cat "$SERVER_PIDFILE" 2>/dev/null | tr -d '[:space:]')"
        if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
            if ps -o args= -p "$pid" 2>/dev/null | grep -F -e "$SERVER_SCRIPT" -e "$SERVER_DIR/out/" >/dev/null; then
                echo "$pid"
                return 0
            fi
        fi
    fi
    pid="$(ps -eo pid=,args= 2>/dev/null | grep -F -e "$SERVER_SCRIPT" -e "$SERVER_DIR/out/" | grep -v grep | head -n 1 | awk '{print $1}')"
    if [[ -n "$pid" ]]; then
        echo "$pid"
        return 0
    fi
    return 1
}

SERVER_REUSED=0
EXISTING_PID="$(find_server_pid || true)"

if [[ "$FORCE_RESTART" = "0" ]] && [[ -n "$EXISTING_PID" ]] && [[ -f "$SERVER_LOGFILE" ]] && [[ -f "$SERVER_TOKENFILE" ]]; then
    CANDIDATE_PORT="$(grep -E 'Extension host agent listening on [0-9]+' "$SERVER_LOGFILE" 2>/dev/null | head -n 1 | sed -E 's/.*Extension host agent listening on ([0-9]+).*/\\1/')"
    CANDIDATE_TOKEN="$(cat "$SERVER_TOKENFILE" 2>/dev/null | tr -d '\\r\\n')"
    if [[ -n "$CANDIDATE_PORT" ]] && [[ -n "$CANDIDATE_TOKEN" ]] && probe_server_port "$CANDIDATE_PORT"; then
        SERVER_PID="$EXISTING_PID"
        LISTENING_ON="$CANDIDATE_PORT"
        SERVER_CONNECTION_TOKEN="$CANDIDATE_TOKEN"
        SERVER_REUSED=1
        echo "Reusing healthy WSL server pid=$SERVER_PID port=$LISTENING_ON"
    else
        echo "Existing WSL server (pid=$EXISTING_PID) is unhealthy or incomplete; restarting"
        stop_existing_server "$EXISTING_PID"
    fi
else
    if [[ -n "$EXISTING_PID" ]]; then
        stop_existing_server "$EXISTING_PID"
    else
        rm -f "$SERVER_PIDFILE" "$SERVER_LOGFILE" "$SERVER_TOKENFILE"
    fi
fi

if [[ "$SERVER_REUSED" = "0" ]]; then
    touch "$SERVER_TOKENFILE"
    chmod 600 "$SERVER_TOKENFILE"
    SERVER_CONNECTION_TOKEN="${token}"
    echo "$SERVER_CONNECTION_TOKEN" > "$SERVER_TOKENFILE"

    if command -v setsid >/dev/null 2>&1; then
        setsid nohup "$SERVER_SCRIPT" --start-server --host=127.0.0.1 $SERVER_LISTEN_FLAG $SERVER_INITIAL_EXTENSIONS --connection-token-file "$SERVER_TOKENFILE" --telemetry-level off --use-host-proxy --disable-websocket-compression --without-browser-env-var --enable-remote-auto-shutdown --accept-server-license-terms </dev/null >"$SERVER_LOGFILE" 2>&1 9>&- &
    else
        nohup "$SERVER_SCRIPT" --start-server --host=127.0.0.1 $SERVER_LISTEN_FLAG $SERVER_INITIAL_EXTENSIONS --connection-token-file "$SERVER_TOKENFILE" --telemetry-level off --use-host-proxy --disable-websocket-compression --without-browser-env-var --enable-remote-auto-shutdown --accept-server-license-terms </dev/null >"$SERVER_LOGFILE" 2>&1 9>&- &
    fi

    SERVER_PID=$!
    echo "$SERVER_PID" > "$SERVER_PIDFILE"

    for i in $(seq 1 30); do
        if ! kill -0 "$SERVER_PID" 2>/dev/null; then
            echo "Error server process $SERVER_PID exited unexpectedly"
            if [[ -f "$SERVER_LOGFILE" ]]; then
                tail -n 30 "$SERVER_LOGFILE"
            fi
            rm -f "$SERVER_PIDFILE"
            print_install_results_and_exit 2 "transient"
        fi

        if [[ -f "$SERVER_LOGFILE" ]]; then
            LISTENING_ON="$(grep -E 'Extension host agent listening on [0-9]+' "$SERVER_LOGFILE" 2>/dev/null | head -n 1 | sed -E 's/.*Extension host agent listening on ([0-9]+).*/\\1/')"
            if [[ -n "$LISTENING_ON" ]] && probe_server_port "$LISTENING_ON"; then
                break
            fi
            LISTENING_ON=""
        fi
        sleep 0.5
    done

    if [[ -z "$LISTENING_ON" ]]; then
        echo "Error server did not start within readiness timeout"
        if [[ -f "$SERVER_LOGFILE" ]]; then
            tail -n 30 "$SERVER_LOGFILE"
        fi
        stop_existing_server "$SERVER_PID"
        print_install_results_and_exit 2 "transient"
    fi
fi

print_install_results_and_exit 0 ""
`;
}

export function generateBashStopScript(options: {
    id: string;
    commit: string;
    serverApplicationName: string;
    serverDataFolderName: string;
}): string {
    const { id, commit, serverApplicationName, serverDataFolderName } = options;
    return `
SERVER_DATA_DIR="$HOME/${serverDataFolderName}"
SERVER_DIR="$SERVER_DATA_DIR/bin/${commit}"
SERVER_SCRIPT="$SERVER_DIR/bin/${serverApplicationName}"
SERVER_LOGFILE="$SERVER_DATA_DIR/.${commit}.log"
SERVER_PIDFILE="$SERVER_DATA_DIR/.${commit}.pid"
SERVER_TOKENFILE="$SERVER_DATA_DIR/.${commit}.token"
SERVER_LOCKFILE="$SERVER_DATA_DIR/.${commit}.lock"
STOPPED_PID=""

mkdir -p "$SERVER_DATA_DIR"
if command -v flock >/dev/null 2>&1; then
    exec 9>"$SERVER_LOCKFILE"
    flock -w 30 9 || true
fi

if [[ -f "$SERVER_PIDFILE" ]]; then
    STOPPED_PID="$(cat "$SERVER_PIDFILE" 2>/dev/null | tr -d '[:space:]')"
    if [[ -n "$STOPPED_PID" ]] && kill -0 "$STOPPED_PID" 2>/dev/null; then
        if ! ps -o args= -p "$STOPPED_PID" 2>/dev/null | grep -F -e "$SERVER_SCRIPT" -e "$SERVER_DIR/out/" >/dev/null; then
            STOPPED_PID=""
        fi
    else
        STOPPED_PID=""
    fi
fi

if [[ -z "$STOPPED_PID" ]]; then
    STOPPED_PID="$(ps -eo pid=,args= 2>/dev/null | grep -F -e "$SERVER_SCRIPT" -e "$SERVER_DIR/out/" | grep -v grep | head -n 1 | awk '{print $1}')"
fi

if [[ -n "$STOPPED_PID" ]] && kill -0 "$STOPPED_PID" 2>/dev/null; then
    kill "$STOPPED_PID" 2>/dev/null || true
    for _ in 1 2 3 4 5 6; do
        if ! kill -0 "$STOPPED_PID" 2>/dev/null; then
            break
        fi
        sleep 0.5
    done
    if kill -0 "$STOPPED_PID" 2>/dev/null; then
        kill -9 "$STOPPED_PID" 2>/dev/null || true
    fi
fi

rm -f "$SERVER_PIDFILE" "$SERVER_LOGFILE" "$SERVER_TOKENFILE"

echo "${id}: start"
echo "exitCode==0=="
echo "stoppedPid==$STOPPED_PID=="
echo "${id}: end"
exit 0
`;
}
