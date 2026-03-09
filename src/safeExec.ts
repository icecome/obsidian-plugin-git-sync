import { exec, spawn } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

/**
 * 安全的命令执行工具类
 * 防止命令注入攻击
 */
export class SafeExec {
	/**
	 * 转义 shell 参数中的特殊字符
	 */
	static escapeShellArg(arg: string): string {
		// 转义反斜杠、双引号、反引号、美元符号
		return arg.replace(/[\\"`$]/g, '\\$&');
	}

	/**
	 * 验证 Git URL 格式
	 */
	static isValidGitUrl(url: string): boolean {
		if (!url || url.trim().length === 0) {
			return false;
		}
		
		// 检查是否包含危险字符
		const dangerousChars = /[;|&$()`<>]/;
		if (dangerousChars.test(url)) {
			return false;
		}
		
		// 验证 HTTPS URL 格式
		const httpsPattern = /^https:\/\/[a-zA-Z0-9.-]+(\/[a-zA-Z0-9._-]+)+\/?$/;
		// 验证 SSH URL 格式
		const sshPattern = /^git@[a-zA-Z0-9.-]+:[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+\.git$/;
		
		return httpsPattern.test(url) || sshPattern.test(url);
	}

	/**
	 * 验证分支名称
	 */
	static isValidBranchName(branch: string): boolean {
		if (!branch || branch.trim().length === 0) {
			return false;
		}
		
		// Git 分支名规则
		// 不能包含：~ ^ : ? * [ ] @ { } 空格 等
		// 不能以 . 开头
		// 不能包含 .. 
		// 不能以 / 结尾
		// 不能包含 .lock
		const invalidPattern = /[\\~^:?*\[\]@{}\s]|^\.|\.\.|\/$|\.lock$/;
		
		if (invalidPattern.test(branch)) {
			return false;
		}
		
		// 长度限制（Git 建议小于 255）
		if (branch.length > 255) {
			return false;
		}
		
		return true;
	}

	/**
	 * 验证提交信息
	 */
	static isValidCommitMessage(message: string): boolean {
		if (!message || message.trim().length === 0) {
			return false;
		}
		
		// 检查是否包含危险字符
		const dangerousChars = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;
		if (dangerousChars.test(message)) {
			return false;
		}
		
		// 长度限制（Git 建议标题小于 72 字符，总长度无硬性限制但建议合理）
		if (message.length > 10000) {
			return false;
		}
		
		return true;
	}

	/**
	 * 验证邮箱格式
	 */
	static isValidEmail(email: string): boolean {
		if (!email || email.trim().length === 0) {
			return false;
		}
		
		// 基本的邮箱格式验证
		const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
		return emailPattern.test(email);
	}

	/**
	 * 脱敏错误信息
	 * 只脱敏敏感信息，保留有用的文件路径信息
	 */
	static sanitizeErrorMessage(message: string): string {
		if (!message) {
			return '未知错误';
		}
		
		return message
			// 移除 Windows 绝对路径 (如 C:\Users\xxx\)
			.replace(/[A-Za-z]:\\[^\s:]+\\/g, '[PATH]\\')
			// 移除 Unix 绝对路径中的用户目录 (如 /home/username/ 或 /Users/username/)
			.replace(/\/(home|Users)\/[^\/\s]+\//g, '/[USER]/')
			// 移除 Token
			.replace(/token[\s:=]+[^\s]+/gi, 'token [REDACTED]')
			// 移除密码
			.replace(/password[\s:=]+[^\s]+/gi, 'password [REDACTED]')
			// 移除密钥
			.replace(/private[_-]?key[\s:=]+[^\s]+/gi, 'private_key [REDACTED]')
			// 移除 URL 中的凭据
			.replace(/(https?:\/\/)[^@\s]+@/g, '$1[CREDENTIALS]@');
	}

	/**
	 * 安全执行 Git 命令（使用数组参数）
	 * 默认超时 5 分钟，拉取/推送操作可设置更长超时
	 */
	static async execGit(
		args: string[], 
		cwd: string, 
		timeoutMs: number = 300000
	): Promise<{ stdout: string; stderr: string }> {
		// 验证所有参数
		for (const arg of args) {
			if (typeof arg !== 'string') {
				throw new Error('参数必须是字符串');
			}
		}
		
		// 构建安全的命令
		const command = `git ${args.map(arg => `"${this.escapeShellArg(arg)}"`).join(' ')}`;
		
		try {
			return await execAsync(command, { cwd, timeout: timeoutMs });
		} catch (error: any) {
			// 检查是否是超时错误
			if (error.killed && error.signal === 'SIGTERM') {
				throw new Error('命令执行超时，请检查网络连接或稍后重试');
			}
			// 脱敏错误信息
			if (error.stderr) {
				error.stderr = this.sanitizeErrorMessage(error.stderr);
			}
			if (error.message) {
				error.message = this.sanitizeErrorMessage(error.message);
			}
			throw error;
		}
	}

	/**
	 * 安全执行通用命令（限制允许的命令）
	 * 默认超时 5 分钟
	 */
	static async execSafe(
		command: string, 
		cwd: string, 
		allowedCommands: string[] = [],
		timeoutMs: number = 300000
	): Promise<{ stdout: string; stderr: string }> {
		// 提取命令名
		const cmdName = command.trim().split(/\s+/)[0];
		
		// 检查是否在允许列表中
		if (allowedCommands.length > 0 && !allowedCommands.includes(cmdName)) {
			throw new Error('命令不在允许列表中');
		}
		
		// 检查是否包含危险字符
		const dangerousPatterns = /[;|&$()`<>]/;
		if (dangerousPatterns.test(command)) {
			throw new Error('命令包含非法字符');
		}
		
		try {
			return await execAsync(command, { cwd, timeout: timeoutMs });
		} catch (error: any) {
			// 检查是否是超时错误
			if (error.killed && error.signal === 'SIGTERM') {
				throw new Error('命令执行超时，请检查网络连接或稍后重试');
			}
			// 脱敏错误信息
			if (error.stderr) {
				error.stderr = this.sanitizeErrorMessage(error.stderr);
			}
			if (error.message) {
				error.message = this.sanitizeErrorMessage(error.message);
			}
			throw error;
		}
	}

	/**
	 * 执行 Git 命令并实时获取进度输出
	 * 用于拉取/推送等需要显示进度的操作
	 */
	static async execGitWithProgress(
		args: string[],
		cwd: string,
		onProgress: (progress: { percent: number; current: number; total: number; speed: string }) => void,
		timeoutMs: number = 600000
	): Promise<void> {
		// 验证所有参数
		for (const arg of args) {
			if (typeof arg !== 'string') {
				throw new Error('参数必须是字符串');
			}
		}

		return new Promise((resolve, reject) => {
			const gitProcess = spawn('git', args, { cwd });
			
			let stderr = '';
			let timeoutId: NodeJS.Timeout;

			// 设置超时
			if (timeoutMs > 0) {
				timeoutId = setTimeout(() => {
					gitProcess.kill('SIGTERM');
					reject(new Error('命令执行超时，请检查网络连接或稍后重试'));
				}, timeoutMs);
			}

			// 解析进度信息
			// Git 进度格式: Receiving objects:  10% (902/8780), 3.26 MiB | 105.00 KiB/s
			const parseProgress = (data: string) => {
				const lines = data.split('\n');
				for (const line of lines) {
					// 匹配接收对象进度
					const receiveMatch = line.match(/Receiving objects:\s+(\d+)%\s+\((\d+)\/(\d+)\)(?:,\s+([\d.]+\s+[KMGT]?iB\s*\|\s*[\d.]+\s+[KMGT]?iB\/s))?/);
					if (receiveMatch) {
						const [, percent, current, total, speed] = receiveMatch;
						onProgress({
							percent: parseInt(percent, 10),
							current: parseInt(current, 10),
							total: parseInt(total, 10),
							speed: speed || ''
						});
						continue;
					}

					// 匹配解析对象进度
					const resolveMatch = line.match(/Resolving deltas:\s+(\d+)%\s+\((\d+)\/(\d+)\)/);
					if (resolveMatch) {
						const [, percent, current, total] = resolveMatch;
						onProgress({
							percent: parseInt(percent, 10),
							current: parseInt(current, 10),
							total: parseInt(total, 10),
							speed: ''
						});
						continue;
					}

					// 匹配压缩对象进度
					const compressMatch = line.match(/Compressing objects:\s+(\d+)%\s+\((\d+)\/(\d+)\)/);
					if (compressMatch) {
						const [, percent, current, total] = compressMatch;
						onProgress({
							percent: parseInt(percent, 10),
							current: parseInt(current, 10),
							total: parseInt(total, 10),
							speed: ''
						});
					}
				}
			};

			gitProcess.stderr.on('data', (data: Buffer) => {
				const str = data.toString();
				stderr += str;
				parseProgress(str);
			});

			gitProcess.stdout.on('data', (data: Buffer) => {
				parseProgress(data.toString());
			});

			gitProcess.on('close', (code) => {
				if (timeoutId) clearTimeout(timeoutId);
				
				if (code === 0) {
					resolve();
				} else {
					const errorMessage = this.sanitizeErrorMessage(stderr || `进程退出码: ${code}`);
					reject(new Error(errorMessage));
				}
			});

			gitProcess.on('error', (error) => {
				if (timeoutId) clearTimeout(timeoutId);
				reject(error);
			});
		});
	}
}
