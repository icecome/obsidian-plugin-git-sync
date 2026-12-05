import { Platform } from 'obsidian';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as net from 'net';
import * as crypto from 'crypto';
import { SafeExec } from './safeExec';
import { t } from './i18n';

export type AuthMethod = 'ssh' | 'https' | 'token' | 'credential-helper';

export interface HttpsCredential {
	username: string;
	token: string;
}

export interface AuthStatus {
	hasCredentialHelper: boolean;
	credentialHelper: string;
	hasStoredCredentials: boolean;
	details: string;
}

export interface DiagnosisResult {
	cause: string;
	solution: string;
	canAutoFix: boolean;
	/** 自动修复写入的 git 配置键，用于回滚 */
	configKey?: string;
	configValue?: string;
	configOriginal?: string | null;
}

export class AuthManager {
	private vaultPath: string;
	private httpsCredential: HttpsCredential | null = null;
	private sshKeyPath: string | null = null;

	constructor(vaultPath: string) {
		this.vaultPath = vaultPath;
	}

	setSshKeyPath(keyPath: string | null): void {
		this.sshKeyPath = keyPath;
	}

	setHttpsCredential(credential: HttpsCredential | null): void {
		this.httpsCredential = credential;
	}

	getHttpsCredential(): HttpsCredential | null {
		return this.httpsCredential;
	}

	hasHttpsCredential(): boolean {
		return !!this.httpsCredential && this.httpsCredential.token.length > 0;
	}

	/**
	 * 生成 git 子进程需要的环境变量：
	 * - SSH：绑定选中的私钥，跳过交互式询问
	 * - HTTPS：通过 askpass 脚本提供用户名与令牌（不写入磁盘明文配置）
	 */
	buildGitEnv(): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = {
			GIT_TERMINAL_PROMPT: '0',
			GIT_ASKPASS_REQUIRE: 'never',
		};

		if (this.sshKeyPath) {
			const quoted = this.sshKeyPath.replace(/\\/g, '/');
			env.GIT_SSH_COMMAND = `ssh -i "${quoted}" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new`;
		}

		return env;
	}

	async hasSSHKey(): Promise<boolean> {
		const sshDir = path.join(os.homedir(), '.ssh');
		for (const keyFile of ['id_ed25519', 'id_rsa', 'id_ecdsa']) {
			if (fs.existsSync(path.join(sshDir, keyFile))) return true;
		}
		return false;
	}

	async getSSHKeys(): Promise<Array<{ name: string; path: string; hasPublic: boolean }>> {
		const sshDir = path.join(os.homedir(), '.ssh');
		if (!fs.existsSync(sshDir)) return [];

		const keys: Array<{ name: string; path: string; hasPublic: boolean }> = [];
		for (const file of fs.readdirSync(sshDir)) {
			if (file.endsWith('.pub') || file === 'config' || file === 'known_hosts') continue;
			const filePath = path.join(sshDir, file);
			try {
				const stat = fs.statSync(filePath);
				if (!stat.isFile()) continue;
				// 只保留疑似私钥的文件（内容以 -----BEGIN 开头）
				const head = fs.readFileSync(filePath, 'utf8').slice(0, 64);
				if (!head.includes('PRIVATE KEY')) continue;
				keys.push({ name: file, path: filePath, hasPublic: fs.existsSync(filePath + '.pub') });
			} catch {
				// 忽略不可读文件
			}
		}
		return keys;
	}

	async getSSHPublicKey(keyName: string): Promise<string | null> {
		const pubPath = path.join(os.homedir(), '.ssh', keyName + '.pub');
		return fs.existsSync(pubPath) ? fs.readFileSync(pubPath, 'utf8').trim() : null;
	}

	async hasCredentialHelper(): Promise<boolean> {
		try {
			const { stdout } = await SafeExec.execGit(['config', '--global', 'credential.helper'], this.vaultPath);
			return stdout.trim().length > 0;
		} catch {
			return false;
		}
	}

	async setupCredentialHelper(): Promise<void> {
		let helper = 'cache --timeout=3600';
		if (Platform.isWin) helper = 'manager';
		else if (Platform.isMacOS) helper = 'osxkeychain';

		await SafeExec.execGit(['config', '--global', 'credential.helper', helper], this.vaultPath);
	}

	private async ensureCredentialHelper(): Promise<void> {
		if (await this.hasCredentialHelper()) return;
		await this.setupCredentialHelper();
	}

	/**
	 * 将 HTTPS 凭据写入系统凭据管理器（通过 stdin 传给 git credential approve）。
	 * 令牌不写入插件配置文件，也不出现在命令行参数中。
	 */
	async approveHttpsCredential(host: string, username: string, token: string): Promise<void> {
		if (!SafeExec.isValidHost(host)) throw new Error(t('error.invalidUrl'));
		if (!token) throw new Error(t('settings.httpsNeedToken'));

		await this.ensureCredentialHelper();

		const lines = ['protocol=https', `host=${host}`];
		if (username) lines.push(`username=${username}`);
		lines.push(`password=${token}`, '');
		const input = lines.join('\n') + '\n';

		await SafeExec.execGitWithInput(['credential', 'approve'], this.vaultPath, input, 20000, {
			GIT_TERMINAL_PROMPT: '0',
		});
	}

	async rejectHttpsCredential(host: string): Promise<void> {
		const input = `protocol=https\nhost=${host}\n\n`;
		await SafeExec.execGitWithInput(['credential', 'reject'], this.vaultPath, input, 20000, {
			GIT_TERMINAL_PROMPT: '0',
		});
	}

	private generateSecureKeyName(): string {
		return `obsidian_git_${crypto.randomBytes(8).toString('hex')}`;
	}

	async generateSSHKey(email: string, type: 'ed25519' | 'rsa' = 'ed25519'): Promise<string> {
		if (!SafeExec.isValidEmail(email)) throw new Error(t('modal.user.badEmail'));
		if (type !== 'ed25519' && type !== 'rsa') throw new Error('invalid key type');

		const sshDir = path.join(os.homedir(), '.ssh');
		if (!fs.existsSync(sshDir)) fs.mkdirSync(sshDir, { mode: 0o700 });

		const keyName = this.generateSecureKeyName();
		const keyPath = path.join(sshDir, keyName);
		if (fs.existsSync(keyPath) || fs.existsSync(keyPath + '.pub')) {
			throw new Error('key exists');
		}

		const args = ['-t', type === 'ed25519' ? 'ed25519' : 'rsa'];
		if (type === 'rsa') args.push('-b', '4096');
		args.push('-C', email, '-f', keyPath, '-N', '');

		await SafeExec.execFile('ssh-keygen', args, this.vaultPath);

		if (!Platform.isWin) {
			fs.chmodSync(keyPath, 0o600);
			if (fs.existsSync(keyPath + '.pub')) fs.chmodSync(keyPath + '.pub', 0o644);
		}
		return keyName;
	}

	async testSSHConnection(host: string = 'github.com'): Promise<boolean> {
		if (!SafeExec.isValidHost(host)) return false;
		const args = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new'];
		if (this.sshKeyPath) {
			args.push('-i', this.sshKeyPath, '-o', 'IdentitiesOnly=yes');
		}
		args.push(`git@${host}`);

		try {
			const { stdout, stderr } = await SafeExec.execFile('ssh', args, this.vaultPath, 30000);
			const combined = `${stdout} ${stderr}`.toLowerCase();
			return combined.includes('successfully authenticated') || combined.includes('hi ') || combined.includes('you\'ve successfully');
		} catch (error: unknown) {
			const withOut = error as { stdout?: string; stderr?: string; message?: string };
			const combined = `${withOut.stdout ?? ''} ${withOut.stderr ?? ''} ${withOut.message ?? ''}`.toLowerCase();
			// GitHub 认证成功时也返回退出码 1，需要按输出判定
			if (combined.includes('successfully authenticated') || combined.includes('hi ')) return true;
			return false;
		}
	}

	/**
	 * 凭据状态：通过 stdin 调用 git credential fill，避免 shell 管道
	 */
	async checkCredentialStatus(): Promise<AuthStatus> {
		const result: AuthStatus = {
			hasCredentialHelper: false,
			credentialHelper: '',
			hasStoredCredentials: false,
			details: '',
		};

		try {
			const { stdout } = await SafeExec.execGit(['config', '--global', 'credential.helper'], this.vaultPath);
			result.credentialHelper = stdout.trim();
			result.hasCredentialHelper = !!result.credentialHelper;
		} catch {
			result.hasCredentialHelper = false;
		}

		try {
			const { stdout } = await SafeExec.execGitWithInput(
				['credential', 'fill'],
				this.vaultPath,
				'protocol=https\nhost=github.com\n\n',
				15000,
				{ GIT_TERMINAL_PROMPT: '0' }
			);
			result.hasStoredCredentials = /username=|password=/.test(stdout);
		} catch {
			result.hasStoredCredentials = false;
		}

		const lines: string[] = ["Git credential status:", ""];
		lines.push(
			result.hasCredentialHelper
				? `credential.helper = ${result.credentialHelper}`
				: "credential.helper not configured"
		);
		lines.push(
			result.hasStoredCredentials
				? "stored credentials detected"
				: 'ℹ️ no stored credentials detected (or helper cannot be queried)'
		);
		if (this.hasHttpsCredential()) {
			lines.push("plugin HTTPS credentials are configured");
		}
		result.details = lines.join('\n');

		return result;
	}

	/**
	 * 清除凭据：通过 stdin 调用 git credential reject
	 */
	async clearCredentials(): Promise<{ success: boolean; message: string }> {
		const helper = Platform.isWin ? 'manager' : Platform.isMacOS ? 'osxkeychain' : 'cache';
		try {
			await SafeExec.execGitWithInput(
				['credential', 'reject'],
				this.vaultPath,
				'protocol=https\nhost=github.com\n\n',
				20000,
				{ GIT_TERMINAL_PROMPT: '0' }
			);
			return { success: true, message: `Cleared credentials via ${helper}` };
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : '';
			return {
				success: false,
				message: [
					`Failed to clear credentials: ${message}`,
					this.getManualClearInstructions(),
				].join('\n\n'),
			};
		}
	}

	private getManualClearInstructions(): string {
		if (Platform.isWin) {
			return 'Windows: Control Panel → Credential Manager → Windows Credentials → remove git: entries';
		}
		if (Platform.isMacOS) {
			return 'macOS: Keychain Access → search github.com → delete the internet password';
		}
		return 'Linux: delete ~/.git-credentials or unset credential.helper';
	}

	convertToSSH(httpsUrl: string): string | null {
		const match = httpsUrl.match(/^https:\/\/([^/]+)\/(.+?)(?:\.git)?$/);
		if (!match) return null;
		const [, host, repoPath] = match;
		const normalized = repoPath.replace(/\.git$/, '');
		return `git@${host}:${normalized}.git`;
	}

	/**
	 * 真实 TCP 连通性探测（替代 ping，结果可信）
	 */
	private async testTcpConnectivity(host: string, port: number, timeoutMs = 5000): Promise<boolean> {
		return new Promise(resolve => {
			const socket = new net.Socket();
			let settled = false;
			const done = (ok: boolean) => {
				if (settled) return;
				settled = true;
				socket.destroy();
				resolve(ok);
			};
			socket.setTimeout(timeoutMs);
			socket.once('connect', () => done(true));
			socket.once('timeout', () => done(false));
			socket.once('error', () => done(false));
			socket.connect(port, host);
		});
	}

	async testConnection(remoteUrl: string, authMethod: AuthMethod): Promise<{
		success: boolean;
		message: string;
		details?: string;
	}> {
		if (!remoteUrl || remoteUrl.trim() === '') {
			return { success: false, message: t('settings.needUrl'), details: '' };
		}

		const host = this.extractHostFromUrl(remoteUrl);
		const isSsh = authMethod === 'ssh' || remoteUrl.startsWith('git@') || remoteUrl.startsWith('ssh://');
		const port = isSsh ? 22 : 443;

		const reachable = await this.testTcpConnectivity(host, port);
		if (!reachable) {
			return {
				success: false,
				message: `${host}:${port} unreachable`,
				details: t('error.network'),
			};
		}

		if (isSsh) {
			return this.testSSHGitConnection(host);
		}
		return this.testHTTPSGitConnection(remoteUrl);
	}

	private async testSSHGitConnection(host: string): Promise<{ success: boolean; message: string; details?: string }> {
		const ok = await this.testSSHConnection(host);
		if (ok) return { success: true, message: `SSH ${host} OK`, details: "" };
		return { success: false, message: `SSH ${host} failed`, details: t("auth.sshFailed") };
	}

	private async testHTTPSGitConnection(remoteUrl: string): Promise<{ success: boolean; message: string; details?: string }> {
		try {
			await SafeExec.execGit(['ls-remote', '--heads', remoteUrl], this.vaultPath, 30000, this.buildGitEnv());
			return { success: true, message: "HTTPS OK", details: "" };
		} catch (error: unknown) {
			const output = error instanceof Error ? error.message : '';
			if (/Authentication failed|403|401/i.test(output)) {
				return { success: false, message: t('error.authFailed'), details: output };
			}
			if (/SSL certificate problem/i.test(output)) {
				return { success: false, message: t('diag.ssl'), details: output };
			}
			if (/could not resolve host/i.test(output)) {
				return { success: false, message: t('error.network'), details: output };
			}
			if (/404|not found/i.test(output)) {
				return { success: false, message: t('error.repoNotFound'), details: output };
			}
			return { success: false, message: t('diag.unknown'), details: output };
		}
	}

	extractHostFromUrl(url: string): string {
		if (!url) return 'github.com';
		const scp = url.match(/^[^@]+@([^:]+):/);
		if (scp) return scp[1];
		try {
			return new URL(url).hostname;
		} catch {
			return 'github.com';
		}
	}

	detectGitHost(url: string): string {
		return this.extractHostFromUrl(url);
	}

	/**
	 * 失败诊断：覆盖所有 git 操作，而不仅是 pull
	 */
	async diagnoseFailure(remoteUrl: string, branch: string, errorMessage: string): Promise<DiagnosisResult> {
		const message = errorMessage || '';

		if (/Authentication failed|Permission denied|\b403\b|\b401\b/i.test(message)) {
			return { cause: t('diag.auth'), solution: this.getAuthSolution(remoteUrl), canAutoFix: false };
		}

		if (/Couldn't find remote ref|Remote branch .* not found/i.test(message)) {
			return {
				cause: t('diag.remoteBranchMissing'),
				solution: `Branch "${branch}" does not exist on the remote.\n\n1. Check the branch name\n2. Confirm it was pushed\n3. Inspect remote branches: git branch -r`,
				canAutoFix: false,
			};
		}

		if (/CONFLICT|Merge conflict|would be overwritten by merge/i.test(message)) {
			return {
				cause: t('diag.conflict'),
				solution: 'Resolve conflicts in the plugin dialog, or run git status to inspect them.',
				canAutoFix: false,
			};
		}

		if (/refusing to merge unrelated histories|does not appear to be a git repository/i.test(message)) {
			return {
				cause: t('diag.emptyRepo'),
				solution: '1. Push an initial commit\n2. Verify the remote URL\n3. Verify repository permissions',
				canAutoFix: false,
			};
		}

		if (/Connection was reset|Recv failure|connection reset by peer|errno 10054|errno 104/i.test(message)) {
			return {
				cause: t('diag.reset'),
				solution: 'Often caused by proxy or buffer limits.\n\n1. Check git config --global http.proxy\n2. Increase http.postBuffer (auto fix)\n3. Consider switching to SSH',
				canAutoFix: true,
				configKey: 'http.postBuffer',
				configValue: '524288000',
			};
		}

		if (/Proxy|proxy|tunneling|connect to proxy/i.test(message)) {
			return {
				cause: t('diag.proxy'),
				solution: 'Check git config --global http.proxy / https.proxy, then unset or correct it.',
				canAutoFix: false,
			};
		}

		if (/SSL|certificate|TLS/i.test(message)) {
			return {
				cause: t('diag.ssl'),
				solution: '1. Configure the company CA: git config --global http.sslCAInfo <pem>\n2. Prefer SSH\n3. Verify the system clock',
				canAutoFix: false,
			};
		}

		if (/timeout|timed out|time out/i.test(message)) {
			return {
				cause: t('diag.timeout'),
				solution: '1. Check the network\n2. Retry; large repositories may need more time\n3. Consider Git LFS for large assets',
				canAutoFix: false,
			};
		}

		if (/untracked working tree files|would be overwritten by checkout|Please commit or stash/i.test(message)) {
			return {
				cause: t('diag.localChanges'),
				solution: 'Commit the local changes from the plugin, then pull again.',
				canAutoFix: false,
			};
		}

		if (/Updates were rejected|non-fast-forward|fetch first/i.test(message)) {
			return {
				cause: t('error.pushRejected'),
				solution: 'Pull first, resolve conflicts if any, then push again.',
				canAutoFix: false,
			};
		}

		return { cause: t('diag.unknown'), solution: message || t('diag.unknown'), canAutoFix: false };
	}

	private getAuthSolution(remoteUrl: string): string {
		if (remoteUrl.startsWith('git@') || remoteUrl.startsWith('ssh://')) {
			return '1. Test the key: ssh -T git@<host>\n2. Add the public key to the Git host\n3. chmod 600 ~/.ssh/<key>\n4. Make sure ssh-agent has the key';
		}
		return '1. Use a token instead of a password\n2. Verify the token scope (repo)\n3. Re-enter credentials in the plugin settings\n4. Clear stale credentials if needed';
	}

	/**
	 * 可逆的自动修复：先记录原值，便于回滚
	 */
	async autoFix(diagnosis: DiagnosisResult): Promise<{ success: boolean; message: string }> {
		if (!diagnosis.canAutoFix || !diagnosis.configKey || !diagnosis.configValue) {
			return { success: false, message: t('diag.unknown') };
		}

		let original: string | null = null;
		try {
			const { stdout } = await SafeExec.execGit(
				['config', '--global', '--get', diagnosis.configKey],
				this.vaultPath
			);
			original = stdout.trim() || null;
		} catch {
			original = null;
		}

		try {
			await SafeExec.execGit(['config', '--global', diagnosis.configKey, diagnosis.configValue], this.vaultPath);
			diagnosis.configOriginal = original;
			return { success: true, message: `${diagnosis.configKey} = ${diagnosis.configValue}` };
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : '';
			return { success: false, message };
		}
	}

	async revertAutoFix(diagnosis: DiagnosisResult): Promise<{ success: boolean; message: string }> {
		if (!diagnosis.configKey) return { success: false, message: t('diag.unknown') };
		try {
			if (diagnosis.configOriginal === null || diagnosis.configOriginal === undefined) {
				await SafeExec.execGit(['config', '--global', '--unset', diagnosis.configKey], this.vaultPath);
			} else {
				await SafeExec.execGit(
					['config', '--global', diagnosis.configKey, diagnosis.configOriginal],
					this.vaultPath
				);
			}
			return { success: true, message: t('notice.fixReverted') };
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : '';
			return { success: false, message };
		}
	}
}
