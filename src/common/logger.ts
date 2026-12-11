import * as vscode from 'vscode';

export type LogLevel = 'Trace' | 'Info' | 'Warn' | 'Error';

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
	Trace: 0,
	Info: 1,
	Warn: 2,
	Error: 3,
};

function parseLogLevel(value: string | undefined): LogLevel {
	switch (value?.toLowerCase()) {
		case 'trace':
			return 'Trace';
		case 'warn':
			return 'Warn';
		case 'error':
			return 'Error';
		case 'info':
		default:
			return 'Info';
	}
}

export default class Log {
	private output: vscode.OutputChannel;
	private minLevel: LogLevel;
	private configListener: vscode.Disposable;

	constructor(name: string) {
		this.output = vscode.window.createOutputChannel(name);
		this.minLevel = this.readConfiguredLevel();
		this.configListener = vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('remote.WSL.logLevel')) {
				this.minLevel = this.readConfiguredLevel();
			}
		});
	}

	private readConfiguredLevel(): LogLevel {
		const configured = vscode.workspace.getConfiguration('remote.WSL').get<string>('logLevel', 'info');
		return parseLogLevel(configured);
	}

	private data2String(data: any): string {
		if (data instanceof Error) {
			return data.stack || data.message;
		}
		if (typeof data === 'object' && data !== null) {
			if (data.success === false && data.message) {
				return String(data.message);
			}
			try {
				return JSON.stringify(data);
			} catch {
				return String(data);
			}
		}
		return String(data);
	}

	public trace(message: string, data?: any, scope?: string): void {
		this.logLevel('Trace', message, data, scope);
	}

	public info(message: string, data?: any, scope?: string): void {
		this.logLevel('Info', message, data, scope);
	}

	public warn(message: string, data?: any, scope?: string): void {
		this.logLevel('Warn', message, data, scope);
	}

	public error(message: string, data?: any, scope?: string): void {
		this.logLevel('Error', message, data, scope);
	}

	public logLevel(level: LogLevel, message: string, data?: any, scope?: string): void {
		if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[this.minLevel]) {
			return;
		}
		const scopePrefix = scope ? `[${scope}] ` : '';
		const levelLabel = level.padEnd(5, ' ');
		this.output.appendLine(`[${levelLabel} - ${this.now()}] ${scopePrefix}${message}`);
		if (data !== undefined) {
			this.output.appendLine(this.data2String(data));
		}
	}

	private now(): string {
		const now = new Date();
		return padLeft(String(now.getHours()), 2, '0')
			+ ':' + padLeft(String(now.getMinutes()), 2, '0')
			+ ':' + padLeft(String(now.getSeconds()), 2, '0')
			+ '.' + padLeft(String(now.getMilliseconds()), 3, '0');
	}

	public show() {
		this.output.show();
	}

	public dispose() {
		this.configListener.dispose();
		this.output.dispose();
	}
}

function padLeft(s: string, n: number, pad = '0') {
	return pad.repeat(Math.max(0, n - s.length)) + s;
}
