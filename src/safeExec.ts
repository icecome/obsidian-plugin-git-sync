import { execFile, spawn } from 'child_process';

export interface ExecResult {
	stdout: string;
	stderr: string;
}

export interface ProgressInfo {
	percent: number;
	current: number;
	total: number;
	speed: string;
}

export interface RunOptions {
	cwd: string;
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
	input?: string;
	onProgress?: (progress: ProgressInfo) => void;
	token?: CancelToken;
}

export class CancelledError extends Error {
	constructor(message = 'cancelled') {
		super(message);
		this.name = 'CancelledError';
	}
}

/** 取消令牌：长任务可被用户中断 */
export class CancelToken {
	private cancelled = false;
	private killer: (() => void) | null = null;

	get isCancelled(): boolean {
		return this.cancelled;
	}

	bind(kill: () => void): void {
		this.killer = kill;
		if (this.cancelled) kill();
	}

	unbind(): void {
		this.killer = null;
	}

	cancel(): void {
		if (this.cancelled) return;
		this.cancelled = true;
		if (this.killer) this.killer();
	}
}

const MAX_BUFFER = 32 * 1024 * 1024;

/**
 * 命令执行封装。
 * 全部走 execFile / spawn 的参数数组形式，不经 shell，从机制上消除命令注入。
 */
export class SafeExec {
	/** 校验 Git URL：HTTPS / scp 风格 SSH / file:// / 本地绝对路径 */
	static isValidGitUrl(url: string): boolean {
		if (!url) return false;
		const value = url.trim();
		if (value.length === 0) return false;
		if (/[\u0000-\u0020\u007f]/.test(value)) return false;

		const scpPattern = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+$/;
		if (scpPattern.test(value)) return true;

		// 本地绝对路径（Windows 盘符 / UNC / POSIX）与 file:// URL
		const windowsPath = /^[A-Za-z]:[\\/][^<>|?*]*$/;
		const uncPath = /^\\\\[^<>|?*]+$/;
		const posixPath = /^\/[^<>|?*]*$/;
		if (windowsPath.test(value) || uncPath.test(value) || posixPath.test(value)) return true;

		try {
			const parsed = new URL(value);
			if (parsed.protocol === 'file:') return parsed.pathname.replace(/\//g, '').length > 0;
			if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
			if (!parsed.hostname) return false;
			if (parsed.pathname.replace(/\//g, '').length === 0) return false;
			return true;
		} catch {
			return false;
		}
	}

	/** 校验分支名：git 引用规则 + 拒绝 shell 元字符 */
	static isValidBranchName(branch: string): boolean {
		if (!branch) return false;
		if (branch.length === 0 || branch.length > 255) return false;
		if (/[\u0000-\u0020\u007f~^:?*[\\;|&$()`"'<>{}\s]/.test(branch)) return false;
		if (branch.startsWith('-') || branch.startsWith('.') || branch.startsWith('/')) return false;
		if (branch.endsWith('.') || branch.endsWith('/') || branch.endsWith('.lock')) return false;
		if (branch.includes('..') || branch.includes('@{') || branch.includes('//')) return false;
		if (branch.split('/').some(part => part.length === 0 || part.startsWith('.'))) return false;
		return true;
	}

	/** 校验提交信息：参数数组已消除注入面，仅拦截控制字符与超长内容 */
	static isValidCommitMessage(message: string): boolean {
		if (!message || message.trim().length === 0) return false;
		if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(message)) return false;
		if (message.length > 10000) return false;
		return true;
	}

	static isValidEmail(email: string): boolean {
		if (!email) return false;
		return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
	}

	/**
	 * 校验 SSH 目标：允许域名，也允许 ~/.ssh/config 里定义的别名
	 * （别名常用下划线，如 changan_icecome）
	 */
	static isValidHost(host: string): boolean {
		if (!host) return false;
		return /^[A-Za-z0-9_]([A-Za-z0-9._-]*[A-Za-z0-9_])?$/.test(host);
	}

	/** 校验提交哈希（短哈希 4-40 位十六进制） */
	static isValidCommitHash(hash: string): boolean {
		return /^[0-9a-f]{4,40}$/i.test(hash);
	}

	/** 错误信息脱敏 */
	static sanitizeErrorMessage(message: string): string {
		if (!message) return 'unknown';
		return message
			.replace(/[A-Za-z]:\\[^\s:]+\\/g, '[PATH]\\')
			.replace(/\/(home|Users)\/[^/\s]+\//g, '/[USER]/')
			.replace(/(token|password|passwd|secret)[\s:=]+[^\s]+/gi, '$1 [REDACTED]')
			.replace(/private[_-]?key[\s:=]+[^\s]+/gi, 'private_key [REDACTED]')
			.replace(/(https?:\/\/)[^@\s]+@/g, '$1[CREDENTIALS]@')
			.replace(/(ssh:\/\/)[^@\s]+@/g, '$1[CREDENTIALS]@');
	}

	static execGit(args: string[], cwd: string, timeoutMs = 300000, env?: NodeJS.ProcessEnv): Promise<ExecResult> {
		return this.run('git', args, { cwd, timeoutMs, env });
	}

	static execGitWithInput(
		args: string[],
		cwd: string,
		input: string,
		timeoutMs = 15000,
		env?: NodeJS.ProcessEnv
	): Promise<ExecResult> {
		return this.run('git', args, { cwd, timeoutMs, env, input });
	}

	static execGitWithProgress(args: string[], options: RunOptions): Promise<ExecResult> {
		return this.run('git', args, options);
	}

	static execFile(command: string, args: string[], cwd: string, timeoutMs = 300000): Promise<ExecResult> {
		return this.run(command, args, { cwd, timeoutMs });
	}

	private static run(command: string, args: string[], options: RunOptions): Promise<ExecResult> {
		for (const arg of args) {
			if (typeof arg !== 'string') return Promise.reject(new Error('argument must be a string'));
		}
		const timeoutMs = options.timeoutMs ?? 300000;
		if (options.onProgress) return this.runStreaming(command, args, options, timeoutMs);
		return this.runBuffered(command, args, options, timeoutMs);
	}

	private static runBuffered(
		command: string,
		args: string[],
		options: RunOptions,
		timeoutMs: number
	): Promise<ExecResult> {
		return new Promise((resolve, reject) => {
			if (options.token?.isCancelled) {
				reject(new CancelledError());
				return;
			}

			const child = execFile(
				command,
				args,
				{
					cwd: options.cwd,
					timeout: timeoutMs > 0 ? timeoutMs : undefined,
					maxBuffer: MAX_BUFFER,
					env: options.env ? { ...process.env, ...options.env } : process.env,
					windowsHide: true,
				},
				(error, stdout, stderr) => {
					options.token?.unbind();

					if (options.token?.isCancelled) {
						reject(new CancelledError());
						return;
					}

					if (error) {
						const err = error as NodeJS.ErrnoException & { killed?: boolean };
						if (err.killed) {
							reject(new Error('timeout'));
							return;
						}
						if (err.code === 'ENOENT') {
							reject(new Error(`${command} not found`));
							return;
						}
						const wrapped = new Error(this.sanitizeErrorMessage(stderr || err.message));
						(wrapped as Error & { stderr?: string }).stderr = this.sanitizeErrorMessage(stderr || '');
						(wrapped as Error & { stdout?: string }).stdout = stdout || '';
						reject(wrapped);
						return;
					}

					resolve({ stdout: stdout || '', stderr: stderr || '' });
				}
			);

			if (options.input !== undefined && child.stdin) {
				child.stdin.end(options.input);
			}

			options.token?.bind(() => {
				child.kill('SIGTERM');
			});
		});
	}

	private static runStreaming(
		command: string,
		args: string[],
		options: RunOptions,
		timeoutMs: number
	): Promise<ExecResult> {
		return new Promise((resolve, reject) => {
			if (options.token?.isCancelled) {
				reject(new CancelledError());
				return;
			}

			const child = spawn(command, args, {
				cwd: options.cwd,
				env: options.env ? { ...process.env, ...options.env } : process.env,
				windowsHide: true,
			});

			let stdout = '';
			let stderr = '';
			let settled = false;
			let timeoutId: NodeJS.Timeout | null = null;

			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				if (timeoutId) clearTimeout(timeoutId);
				options.token?.unbind();
				fn();
			};

			if (timeoutMs > 0) {
				timeoutId = setTimeout(() => {
					child.kill('SIGTERM');
					finish(() => reject(new Error('timeout')));
				}, timeoutMs);
			}

			options.token?.bind(() => {
				child.kill('SIGTERM');
				finish(() => reject(new CancelledError()));
			});

			const parseProgress = (data: string) => {
				for (const line of data.split('\n')) {
					const receive = line.match(
						/Receiving objects:\s+(\d+)%\s+\((\d+)\/(\d+)\)(?:,\s+([\d.]+\s+[KMGT]?iB\s*\|\s*[\d.]+\s+[KMGT]?iB\/s))?/
					);
					if (receive) {
						options.onProgress?.({
							percent: parseInt(receive[1], 10),
							current: parseInt(receive[2], 10),
							total: parseInt(receive[3], 10),
							speed: receive[4] || '',
						});
						continue;
					}
					const resolving = line.match(/Resolving deltas:\s+(\d+)%\s+\((\d+)\/(\d+)\)/);
					if (resolving) {
						options.onProgress?.({
							percent: parseInt(resolving[1], 10),
							current: parseInt(resolving[2], 10),
							total: parseInt(resolving[3], 10),
							speed: '',
						});
						continue;
					}
					const compressing = line.match(/Compressing objects:\s+(\d+)%\s+\((\d+)\/(\d+)\)/);
					if (compressing) {
						options.onProgress?.({
							percent: parseInt(compressing[1], 10),
							current: parseInt(compressing[2], 10),
							total: parseInt(compressing[3], 10),
							speed: '',
						});
						continue;
					}
					const writing = line.match(/Writing objects:\s+(\d+)%\s+\((\d+)\/(\d+)\)/);
					if (writing) {
						options.onProgress?.({
							percent: parseInt(writing[1], 10),
							current: parseInt(writing[2], 10),
							total: parseInt(writing[3], 10),
							speed: '',
						});
					}
				}
			};

			child.stdout?.on('data', (data: Buffer) => {
				const text = data.toString();
				stdout += text;
				parseProgress(text);
			});

			child.stderr?.on('data', (data: Buffer) => {
				const text = data.toString();
				stderr += text;
				parseProgress(text);
			});

			child.on('error', (error: NodeJS.ErrnoException) => {
				finish(() => {
					if (error.code === 'ENOENT') reject(new Error(`${command} not found`));
					else reject(error);
				});
			});

			child.on('close', code => {
				finish(() => {
					if (code === 0) {
						resolve({ stdout, stderr });
						return;
					}
					const wrapped = new Error(this.sanitizeErrorMessage(stderr || `exit code ${code}`));
					(wrapped as Error & { stderr?: string }).stderr = this.sanitizeErrorMessage(stderr);
					reject(wrapped);
				});
			});

			if (options.input !== undefined && child.stdin) {
				child.stdin.end(options.input);
			}
		});
	}
}
