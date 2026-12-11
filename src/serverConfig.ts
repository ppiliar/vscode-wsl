import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import Log from './common/logger';

let vscodeProductJson: any;
async function getVSCodeProductJson() {
    if (!vscodeProductJson) {
        const productJsonPath = path.join(vscode.env.appRoot, 'product.json');
        const productJsonStr = await fs.promises.readFile(productJsonPath, 'utf8');
        vscodeProductJson = JSON.parse(productJsonStr);
    }

    return vscodeProductJson;
}

export interface IServerConfig {
    version: string;
    commit: string;
    quality: string;
    release?: string; // vscodium-like specific
    serverApplicationName: string;
    serverDataFolderName: string;
    serverDownloadUrlTemplate?: string; // vscodium-like specific
}

export async function getVSCodeServerConfig(logger?: Log): Promise<IServerConfig> {
    const productJson = await getVSCodeProductJson();

    const missingFields: string[] = [];
    if (!productJson.commit || typeof productJson.commit !== 'string') {
        missingFields.push('commit');
    }
    if (!productJson.serverApplicationName || typeof productJson.serverApplicationName !== 'string') {
        missingFields.push('serverApplicationName');
    }
    if (!productJson.serverDataFolderName || typeof productJson.serverDataFolderName !== 'string') {
        missingFields.push('serverDataFolderName');
    }

    if (missingFields.length > 0) {
        throw new Error(`Invalid editor product.json: missing required field(s): ${missingFields.join(', ')}`);
    }

    const version = vscode.version.split('-')[0];
    const quality = (typeof productJson.quality === 'string' && productJson.quality.length > 0)
        ? productJson.quality
        : 'stable';

    const config: IServerConfig = {
        version,
        commit: productJson.commit,
        quality,
        release: productJson.release,
        serverApplicationName: productJson.serverApplicationName,
        serverDataFolderName: productJson.serverDataFolderName,
        serverDownloadUrlTemplate: productJson.serverDownloadUrlTemplate
    };

    logger?.info(
        `Resolved server config: app=${config.serverApplicationName}, version=${config.version}, quality=${config.quality}, commit=${config.commit}, release=${config.release ?? 'none'}, dataDir=${config.serverDataFolderName}`
    );

    return config;
}
