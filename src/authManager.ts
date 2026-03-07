import { Notice, Platform } from 'obsidian';
import { exec } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { SafeExec } from './safeExec';

const execAsync = promisify(exec);

export type AuthMethod = 'ssh' | 'https' | 'token' | 'credential-helper';

export interface AuthConfig {
	method: AuthMethod;
	sshKeyPath?: string;
	useCredentialHelper: boolean;
}

export class AuthManager {
	private vaultPath: string;

	constructor(vaultPath: string) {
		this.vaultPath = vaultPath;
	}

	/**
	 * 检测推荐的认证方式
	 */
	async detectRecommendedAuth(): Promise<AuthMethod> {
		// 1. 检查是否配置了 SSH 密钥
		const hasSSH = await this.hasSSHKey();
		if (hasSSH) {
			return 'ssh';
		}

		// 2. 检查是否配置了凭据管理器
		const hasCredentialHelper = await this.hasCredentialHelper();
		if (hasCredentialHelper) {
			return 'credential-helper';
		}

		// 3. 默认使用 HTTPS
		return 'https';
	}

	/**
	 * 检查是否有 SSH 密钥
	 */
	async hasSSHKey(): Promise<boolean> {
		const sshDir = path.join(os.homedir(), '.ssh');
		const commonKeyFiles = ['id_ed25519', 'id_rsa', 'id_ecdsa'];
		
		for (const keyFile of commonKeyFiles) {
			const keyPath = path.join(sshDir, keyFile);
			if (fs.existsSync(keyPath)) {
				return true;
			}
		}
		return false;
	}

	/**
	 * 获取 SSH 公钥列表
	 */
	async getSSHKeys(): Promise<Array<{ name: string; path: string; hasPublic: boolean }>> {
		const sshDir = path.join(os.homedir(), '.ssh');
		if (!fs.existsSync(sshDir)) {
			return [];
		}

		const keys: Array<{ name: string; path: string; hasPublic: boolean }> = [];
		const files = fs.readdirSync(sshDir);
		
		// 查找私钥文件（没有 .pub 后缀的）
		for (const file of files) {
			if (file.endsWith('.pub')) continue;
			
			const filePath = path.join(sshDir, file);
			const stat = fs.statSync(filePath);
			
			// 检查是否是文件且权限正确（SSH 私钥通常权限为 600）
			if (stat.isFile()) {
				const pubPath = filePath + '.pub';
				keys.push({
					name: file,
					path: filePath,
					hasPublic: fs.existsSync(pubPath)
				});
			}
		}
		
		return keys;
	}

	/**
	 * 读取 SSH 公钥内容
	 */
	async getSSHPublicKey(keyName: string): Promise<string | null> {
		const pubPath = path.join(os.homedir(), '.ssh', keyName + '.pub');
		if (fs.existsSync(pubPath)) {
			return fs.readFileSync(pubPath, 'utf8').trim();
		}
		return null;
	}

	/**
	 * 检查是否配置了 Git 凭据管理器
	 */
	async hasCredentialHelper(): Promise<boolean> {
		try {
			const { stdout } = await SafeExec.execGit(['config', '--global', 'credential.helper'], this.vaultPath);
			return stdout.trim().length > 0 && stdout.trim() !== '';
		} catch (error) {
			return false;
		}
	}

	/**
	 * 配置 Git 凭据管理器
	 */
	async setupCredentialHelper(): Promise<void> {
		let helper = '';
		
		if (Platform.isWin) {
			helper = 'manager';
		} else if (Platform.isMacOS) {
			helper = 'osxkeychain';
		} else {
			helper = 'cache --timeout=3600';
		}

		try {
			await SafeExec.execGit(['config', '--global', 'credential.helper', helper], this.vaultPath);
			new Notice('✅ Git 凭据管理器已配置');
		} catch (error: any) {
			throw new Error('配置凭据管理器失败: ' + SafeExec.sanitizeErrorMessage(error.message));
		}
	}

	/**
	 * 生成安全的随机密钥名称
	 * 使用Base62编码提高字符密度，8字节随机数（64位熵）足以保证安全
	 * Base62: [a-zA-Z0-9]，每个字符约5.95位熵
	 * 11个字符 ≈ 65位熵，碰撞概率极低
	 */
	private generateSecureKeyName(): string {
		const randomBytes = crypto.randomBytes(8);
		return `obsidian_git_${this.base62Encode(randomBytes)}`;
	}

	/**
	 * Base62编码 - 比十六进制更紧凑
	 * 将8字节分两部分处理，避免BigInt兼容性问题
	 */
	private base62Encode(bytes: Buffer): string {
		const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
		const result: string[] = [];
		
		// 将8字节分成两个32位整数处理
		let high = bytes.readUInt32BE(0);
		let low = bytes.readUInt32BE(4);
		
		// 编码低32位 (6个base62字符)
		for (let i = 0; i < 6; i++) {
			result.unshift(chars[low % 62]);
			low = Math.floor(low / 62);
		}
		
		// 编码高32位 (5个base62字符)
		for (let i = 0; i < 5; i++) {
			result.unshift(chars[high % 62]);
			high = Math.floor(high / 62);
		}
		
		return result.join('');
	}

	/**
	 * 生成 SSH 密钥对
	 */
	async generateSSHKey(email: string, type: 'ed25519' | 'rsa' = 'ed25519'): Promise<string> {
		if (!SafeExec.isValidEmail(email)) {
			throw new Error('无效的邮箱格式');
		}

		if (type !== 'ed25519' && type !== 'rsa') {
			throw new Error('无效的密钥类型');
		}

		const sshDir = path.join(os.homedir(), '.ssh');
		
		if (!fs.existsSync(sshDir)) {
			fs.mkdirSync(sshDir, { mode: 0o700 });
		}

		const keyName = this.generateSecureKeyName();
		const keyPath = path.join(sshDir, keyName);
		
		if (fs.existsSync(keyPath) || fs.existsSync(keyPath + '.pub')) {
			throw new Error('密钥文件已存在，请重试');
		}

		try {
			const algorithm = type === 'ed25519' ? 'ed25519' : 'rsa';
			const bits = type === 'rsa' ? '-b 4096' : '';
			
			await SafeExec.execSafe(
				`ssh-keygen -t ${algorithm} ${bits} -C "${SafeExec.escapeShellArg(email)}" -f "${SafeExec.escapeShellArg(keyPath)}" -N ""`,
				this.vaultPath,
				['ssh-keygen']
			);

			if (!Platform.isWin) {
				fs.chmodSync(keyPath, 0o600);
				fs.chmodSync(keyPath + '.pub', 0o644);
			}

			new Notice('✅ SSH 密钥生成成功');
			return keyName;
		} catch (error: any) {
			throw new Error('生成 SSH 密钥失败: ' + SafeExec.sanitizeErrorMessage(error.message));
		}
	}

	/**
	 * 测试 SSH 连接
	 */
	async testSSHConnection(host: string = 'github.com'): Promise<boolean> {
		try {
			await SafeExec.execSafe(`ssh -T git@${host}`, this.vaultPath, ['ssh']);
			return true;
		} catch (error: any) {
			const outputs: string[] = [];
			
			if (error.stdout) outputs.push(error.stdout);
			if (error.stderr) outputs.push(error.stderr);
			if (error.message) outputs.push(error.message);
			
			const allOutput = outputs.join(' ').toLowerCase();
			
			if (allOutput.includes('successfully authenticated') || 
			    allOutput.includes('successfully') && allOutput.includes('authenticated') ||
			    allOutput.includes('hi ') && allOutput.includes('!')) {
				return true;
			}
			
			if (allOutput.includes('permission denied') ||
			    allOutput.includes('could not resolve hostname') ||
			    allOutput.includes('connection refused')) {
				return false;
			}
			
			if (error.code === 1 && !allOutput.includes('error') && !allOutput.includes('failed')) {
				return true;
			}
			
			return false;
		}
	}

	/**
	 * 详细的 SSH 连接诊断
	 * 检查 SSH 配置、密钥、代理等
	 */
	async diagnoseSSHConnection(host: string = 'github.com'): Promise<{
		canConnect: boolean;
		keyLoaded: boolean;
		keyPermissionsOk: boolean;
		sshAgentRunning: boolean;
		details: string;
	}> {
		const result = {
			canConnect: false,
			keyLoaded: false,
			keyPermissionsOk: false,
			sshAgentRunning: false,
			details: ''
		};

		try {
			try {
				await SafeExec.execSafe(`ssh -T git@${host}`, this.vaultPath, ['ssh']);
				result.canConnect = true;
			} catch (error: any) {
				const output = error.stdout || error.stderr || error.message || '';
				if (output.includes('successfully authenticated')) {
					result.canConnect = true;
				}
			}

			try {
				await SafeExec.execSafe('ssh-add -l', this.vaultPath, ['ssh-add']);
				result.sshAgentRunning = true;
				result.keyLoaded = true;
			} catch (error: any) {
				const output = error.stderr || error.message || '';
				if (output.includes('The agent has no identities')) {
					result.sshAgentRunning = true;
					result.keyLoaded = false;
				} else if (output.includes('Could not open a connection to your authentication agent')) {
					result.sshAgentRunning = false;
					result.keyLoaded = false;
				}
			}

			const sshDir = path.join(os.homedir(), '.ssh');
			const commonKeys = ['id_ed25519', 'id_rsa', 'id_ecdsa'];
			
			for (const keyName of commonKeys) {
				const keyPath = path.join(sshDir, keyName);
				if (fs.existsSync(keyPath)) {
					try {
						const stats = fs.statSync(keyPath);
						const mode = stats.mode;
						const is600 = (mode & 0o777) === 0o600;
						if (is600) {
							result.keyPermissionsOk = true;
						}
					} catch (e) {
					}
				}
			}

			const details: string[] = [];
			
			if (result.canConnect) {
				details.push('✅ SSH 连接测试通过');
			} else {
				details.push('❌ SSH 连接测试失败');
			}

			if (result.sshAgentRunning) {
				if (result.keyLoaded) {
					details.push('✅ SSH 代理运行中，密钥已加载');
				} else {
					details.push('⚠️ SSH 代理运行中，但没有加载密钥');
					details.push('   建议运行: ssh-add ~/.ssh/id_ed25519');
				}
			} else {
				details.push('⚠️ SSH 代理未运行');
				details.push('   建议运行: eval "$(ssh-agent -s)" && ssh-add ~/.ssh/id_ed25519');
			}

			if (result.keyPermissionsOk) {
				details.push('✅ 密钥权限正确 (600)');
			} else {
				details.push('⚠️ 密钥权限可能不正确');
				details.push('   建议运行: chmod 600 ~/.ssh/id_ed25519');
			}

			result.details = details.join('\n');

		} catch (error: any) {
			result.details = `诊断出错: ${SafeExec.sanitizeErrorMessage(error.message)}`;
		}

		return result;
	}

	/**
	 * 诊断 Obsidian 环境与终端环境的差异
	 * 检查环境变量、SSH 代理等
	 */
	async diagnoseEnvironment(): Promise<{
		sshAgentSock: string | null;
		homeDir: string;
		pathDirs: string[];
		sshInPath: boolean;
		gitInPath: boolean;
		canUseSSHKey: boolean;
		details: string;
	}> {
		const result = {
			sshAgentSock: null as string | null,
			homeDir: '',
			pathDirs: [] as string[],
			sshInPath: false,
			gitInPath: false,
			canUseSSHKey: false,
			details: ''
		};

		try {
			result.sshAgentSock = process.env.SSH_AUTH_SOCK || null;
			result.homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir();

			const pathEnv = process.env.PATH || '';
			result.pathDirs = pathEnv.split(path.delimiter).filter(p => p);

			try {
				await SafeExec.execSafe('ssh -V', this.vaultPath, ['ssh']);
				result.sshInPath = true;
			} catch (e) {
				result.sshInPath = false;
			}

			try {
				await SafeExec.execGit(['--version'], this.vaultPath);
				result.gitInPath = true;
			} catch (e) {
				result.gitInPath = false;
			}

			try {
				const sshDir = path.join(os.homedir(), '.ssh');
				const commonKeys = ['id_ed25519', 'id_rsa'];
				for (const keyName of commonKeys) {
					const keyPath = path.join(sshDir, keyName);
					if (fs.existsSync(keyPath)) {
						result.canUseSSHKey = true;
						break;
					}
				}
			} catch (e) {
				result.canUseSSHKey = false;
			}

			const details: string[] = [];
			
			details.push('📊 环境诊断结果：\n');

			if (result.sshAgentSock) {
				details.push('✅ SSH_AUTH_SOCK: ' + result.sshAgentSock);
			} else {
				details.push('❌ SSH_AUTH_SOCK: 未设置');
				details.push('   提示：Obsidian 无法访问终端的 ssh-agent');
				details.push('   解决方案：使用 SSH 配置文件指定密钥\n');
			}

			details.push(`📁 HOME 目录: ${result.homeDir}\n`);

			if (result.sshInPath) {
				details.push('✅ SSH 命令可用');
			} else {
				details.push('❌ SSH 命令不可用');
			}

			if (result.gitInPath) {
				details.push('✅ Git 命令可用\n');
			} else {
				details.push('❌ Git 命令不可用\n');
			}

			if (result.canUseSSHKey) {
				details.push('✅ 找到 SSH 私钥\n');
			} else {
				details.push('❌ 未找到 SSH 私钥\n');
			}

			if (!result.sshAgentSock) {
				details.push('💡 解决方案：\n');
				details.push('由于 Obsidian 无法访问终端的 ssh-agent，建议使用以下方法：\n');
				details.push('方法1 - 配置 SSH 使用指定密钥（推荐）：');
				details.push('   编辑 ~/.ssh/config 文件，添加：\n');
				details.push('   Host github.com');
				details.push('     HostName github.com');
				details.push('     User git');
				details.push('     IdentityFile ~/.ssh/id_ed25519');
				details.push('     IdentitiesOnly yes\n');
				details.push('方法2 - 使用 HTTPS 方式：');
				details.push('   在设置中切换认证方式为 HTTPS\n');
				details.push('方法3 - 启动独立的 ssh-agent：');
				details.push('   在 Obsidian 启动前运行：');
				details.push('   eval "$(ssh-agent -s)"');
				details.push('   ssh-add ~/.ssh/id_ed25519');
				details.push('   然后从同一终端启动 Obsidian\n');
			}

			result.details = details.join('\n');

		} catch (error: any) {
			result.details = `环境诊断出错: ${SafeExec.sanitizeErrorMessage(error.message)}`;
		}

		return result;
	}

	/**
	 * 检查 Git 凭据状态
	 */
	async checkCredentialStatus(): Promise<{
		hasCredentialHelper: boolean;
		credentialHelper: string;
		hasStoredCredentials: boolean;
		details: string;
	}> {
		const result = {
			hasCredentialHelper: false,
			credentialHelper: '',
			hasStoredCredentials: false,
			details: ''
		};

		try {
			try {
				const { stdout } = await SafeExec.execGit(['config', '--global', 'credential.helper'], this.vaultPath);
				result.credentialHelper = stdout.trim();
				result.hasCredentialHelper = !!result.credentialHelper;
			} catch (e) {
				result.hasCredentialHelper = false;
			}

			try {
				const testUrl = 'https://github.com';
				await SafeExec.execSafe(`echo "url=${testUrl}" | git credential fill`, this.vaultPath, ['git', 'echo']);
				result.hasStoredCredentials = true;
			} catch (e) {
				result.hasStoredCredentials = false;
			}

			const details: string[] = [];
			details.push('📊 Git 凭据状态：\n');

			if (result.hasCredentialHelper) {
				details.push(`✅ 已配置凭据管理器: ${result.credentialHelper}`);
			} else {
				details.push('❌ 未配置凭据管理器');
			}

			if (result.hasStoredCredentials) {
				details.push('✅ 检测到已存储的凭据');
			} else {
				details.push('ℹ️ 未检测到已存储的凭据（或凭据管理器不支持查询）');
			}

			details.push('\n💡 说明：');
			details.push('Git 凭据管理器会缓存你的登录信息，所以只需要输入一次密码。');
			details.push('如果你想测试没有凭据的情况，需要手动清除凭据：\n');

			if (Platform.isWin) {
				details.push('Windows 系统：');
				details.push('1. 打开控制面板 → 凭据管理器');
				details.push('2. 选择 "Windows 凭据"');
				details.push('3. 找到以 "git:" 开头的条目并删除');
				details.push('4. 或使用命令：git credential-manager reject https://github.com');
			} else if (Platform.isMacOS) {
				details.push('macOS 系统：');
				details.push('1. 打开 "钥匙串访问" 应用');
				details.push('2. 搜索 "github.com"');
				details.push('3. 删除相关的互联网密码');
				details.push('4. 或使用命令：git credential-osxkeychain erase');
			} else {
				details.push('Linux 系统：');
				details.push('1. 删除 ~/.git-credentials 文件');
				details.push('2. 或运行：git config --global --unset credential.helper');
			}

			result.details = details.join('\n');

		} catch (error: any) {
			result.details = `检查凭据状态出错: ${SafeExec.sanitizeErrorMessage(error.message)}`;
		}

		return result;
	}

	/**
	 * 清除 Git 凭据
	 */
	async clearCredentials(): Promise<{ success: boolean; message: string }> {
		try {
			if (Platform.isWin) {
				await SafeExec.execSafe('echo "protocol=https\nhost=github.com" | git credential-manager erase', this.vaultPath, ['git', 'echo', 'credential-manager']);
				return { success: true, message: '✅ 已清除 Windows 凭据管理器中的 Git 凭据' };
			} else if (Platform.isMacOS) {
				await SafeExec.execSafe('printf "protocol=https\nhost=github.com\n" | git credential-osxkeychain erase', this.vaultPath, ['git', 'printf', 'credential-osxkeychain']);
				return { success: true, message: '✅ 已清除 macOS 钥匙串中的 Git 凭据' };
			} else {
				await SafeExec.execSafe('rm -f ~/.git-credentials', this.vaultPath, ['rm']);
				return { success: true, message: '✅ 已清除 Git 凭据' };
			}
		} catch (error: any) {
			return { 
				success: true, 
				message: 'ℹ️ 凭据清除命令已执行（如果凭据存在则已被清除）\n\n如果仍有问题，请手动清除：\n' + this.getManualClearInstructions()
			};
		}
	}

	/**
	 * 获取手动清除凭据的说明
	 */
	private getManualClearInstructions(): string {
		if (Platform.isWin) {
			return 'Windows:\n1. 打开控制面板 → 凭据管理器\n2. 选择 "Windows 凭据"\n3. 找到以 "git:" 或 "github.com" 开头的条目\n4. 点击删除';
		} else if (Platform.isMacOS) {
			return 'macOS:\n1. 打开 "钥匙串访问" 应用\n2. 搜索 "github.com"\n3. 找到互联网密码条目\n4. 右键删除';
		} else {
			return 'Linux:\n1. 删除 ~/.git-credentials 文件\n2. 或运行: git config --global --unset credential.helper';
		}
	}

	/**
	 * 获取 SSH 配置指南
	 */
	getSSHGuide(platform: string): string {
		const guides: Record<string, string> = {
			github: `
## GitHub SSH 配置步骤：

1. **生成 SSH 密钥**（如果还没有）:
   \`\`\`bash
   ssh-keygen -t ed25519 -C "your@email.com"
   \`\`\`

2. **复制公钥**:
   \`\`\`bash
   cat ~/.ssh/id_ed25519.pub
   \`\`\`

3. **添加到 GitHub**:
   - 访问: https://github.com/settings/keys
   - 点击 "New SSH key"
   - 粘贴公钥内容

4. **测试连接**:
   \`\`\`bash
   ssh -T git@github.com
   \`\`\`
`,
			gitlab: `
## GitLab SSH 配置步骤：

1. **生成 SSH 密钥**:
   \`\`\`bash
   ssh-keygen -t ed25519 -C "your@email.com"
   \`\`\`

2. **复制公钥**:
   \`\`\`bash
   cat ~/.ssh/id_ed25519.pub
   \`\`\`

3. **添加到 GitLab**:
   - 访问: https://gitlab.com/-/profile/keys
   - 粘贴公钥内容

4. **测试连接**:
   \`\`\`bash
   ssh -T git@gitlab.com
   \`\`\`
`,
			gitee: `
## Gitee SSH 配置步骤：

1. **生成 SSH 密钥**:
   \`\`\`bash
   ssh-keygen -t ed25519 -C "your@email.com"
   \`\`\`

2. **复制公钥**:
   \`\`\`bash
   cat ~/.ssh/id_ed25519.pub
   \`\`\`

3. **添加到 Gitee**:
   - 访问: https://gitee.com/profile/sshkeys
   - 粘贴公钥内容

4. **测试连接**:
   \`\`\`bash
   ssh -T git@gitee.com
   \`\`\`
`
		};

		return guides[platform] || guides.github;
	}

	/**
	 * 将 HTTPS URL 转换为 SSH URL
	 */
	convertToSSH(httpsUrl: string): string | null {
		// 匹配 https://github.com/username/repo.git
		const match = httpsUrl.match(/https:\/\/(github|gitlab|gitee)\.com\/(.+)\.git/);
		if (match) {
			const [, platform, path] = match;
			return `git@${platform}.com:${path}.git`;
		}
		return null;
	}

	/**
	 * 获取凭据管理器状态信息
	 */
	async getCredentialHelperStatus(): Promise<{
		configured: boolean;
		helper?: string;
		platform: string;
	}> {
		try {
			const { stdout } = await SafeExec.execGit(['config', '--global', 'credential.helper'], this.vaultPath);
			const helper = stdout.trim();
			
			let platform = 'unknown';
			if (Platform.isWin) platform = 'windows';
			else if (Platform.isMacOS) platform = 'macos';
			else platform = 'linux';

			return {
				configured: helper.length > 0,
				helper,
				platform
			};
		} catch (error) {
			return {
				configured: false,
				platform: Platform.isWin ? 'windows' : Platform.isMacOS ? 'macos' : 'linux'
			};
		}
	}

	/**
	 * 测试与远程仓库的连接
	 * 支持所有认证方式
	 */
	async testConnection(remoteUrl: string, authMethod: AuthMethod): Promise<{
		success: boolean;
		message: string;
		details?: string;
	}> {
		// 如果没有配置远程仓库，返回错误
		if (!remoteUrl || remoteUrl.trim() === '') {
			return {
				success: false,
				message: '❌ 未配置远程仓库 URL',
				details: '请在设置中配置远程仓库地址'
			};
		}

		try {
			// 1. 首先测试网络连通性
			const host = this.extractHostFromUrl(remoteUrl);
			const networkTest = await this.testNetworkConnectivity(host);
			
			if (!networkTest.success) {
				return {
					success: false,
					message: '❌ 网络连接失败',
					details: `无法连接到 ${host}，请检查网络连接或代理设置`
				};
			}

			// 2. 根据认证方式测试 Git 连接
			if (authMethod === 'ssh' || remoteUrl.startsWith('git@')) {
				return await this.testSSHGitConnection(remoteUrl);
			} else {
				return await this.testHTTPSGitConnection(remoteUrl);
			}

		} catch (error: any) {
			return {
				success: false,
				message: '❌ 连接测试失败',
				details: error.message || '未知错误'
			};
		}
	}

	/**
	 * 测试网络连通性
	 */
	private async testNetworkConnectivity(host: string): Promise<{ success: boolean }> {
		try {
			if (Platform.isWin) {
				await SafeExec.execSafe(`ping -n 1 -w 5000 ${host}`, this.vaultPath, ['ping']);
			} else {
				await SafeExec.execSafe(`ping -c 1 -W 5 ${host}`, this.vaultPath, ['ping']);
			}
			return { success: true };
		} catch (error) {
			return { success: true };
		}
	}

	/**
	 * 测试 SSH Git 连接
	 */
	private async testSSHGitConnection(remoteUrl: string): Promise<{
		success: boolean;
		message: string;
		details?: string;
	}> {
		const host = this.extractHostFromUrl(remoteUrl);
		
		try {
			await SafeExec.execSafe(`ssh -T git@${host}`, this.vaultPath, ['ssh']);
			
			return {
				success: true,
				message: '✅ SSH 连接成功',
				details: `成功连接到 ${host}`
			};
		} catch (error: any) {
			const output = error.stdout || error.stderr || error.message || '';
			
			if (output.includes('successfully authenticated')) {
				return {
					success: true,
					message: '✅ SSH 认证成功',
					details: `成功认证到 ${host}`
				};
			}
			
			if (output.includes('Permission denied')) {
				return {
					success: false,
					message: '❌ SSH 认证失败',
					details: '权限被拒绝。请检查：\n1. SSH 密钥是否正确配置\n2. 公钥是否已添加到 Git 平台\n3. 私钥权限是否正确 (chmod 600)'
				};
			}
			
			if (output.includes('Could not resolve hostname')) {
				return {
					success: false,
					message: '❌ 无法解析主机名',
					details: `无法解析 ${host}，请检查网络连接或 DNS 设置`
				};
			}
			
			if (output.includes('Connection refused')) {
				return {
					success: false,
					message: '❌ 连接被拒绝',
					details: `${host} 拒绝了连接，可能是防火墙或代理问题`
				};
			}
			
			return {
				success: false,
				message: '❌ SSH 连接失败',
				details: SafeExec.sanitizeErrorMessage(output) || '请检查 SSH 密钥配置'
			};
		}
	}

	/**
	 * 测试 HTTPS Git 连接
	 */
	private async testHTTPSGitConnection(remoteUrl: string): Promise<{
		success: boolean;
		message: string;
		details?: string;
	}> {
		try {
			await SafeExec.execGit(['ls-remote', '--heads', remoteUrl], this.vaultPath, 30000);
			
			return {
				success: true,
				message: '✅ HTTPS 连接成功',
				details: '成功连接到远程仓库'
			};
		} catch (error: any) {
			const output = error.stderr || error.message || '';
			
			if (output.includes('Authentication failed')) {
				return {
					success: false,
					message: '❌ 认证失败',
					details: '用户名或密码错误。\n如果使用 Token，请确保 Token 有仓库访问权限\n如果使用凭据管理器，请尝试重新输入凭据'
				};
			}
			
			if (output.includes('could not resolve host') || output.includes('Could not resolve host')) {
				return {
					success: false,
					message: '❌ 无法解析主机',
					details: '无法解析远程仓库地址，请检查网络连接或 DNS 设置'
				};
			}
			
			if (output.includes('SSL certificate problem')) {
				return {
					success: false,
					message: '❌ SSL 证书问题',
					details: 'SSL 证书验证失败。可能是：\n1. 公司代理拦截了 SSL\n2. 系统时间不正确\n3. 证书确实有问题'
				};
			}
			
			if (output.includes('404')) {
				return {
					success: false,
					message: '❌ 仓库不存在',
					details: '远程仓库不存在或没有访问权限，请检查 URL 是否正确'
				};
			}
			
			// 检查连接被重置错误
			if (output.includes('Connection was reset') || 
			    output.includes('Recv failure') ||
			    output.includes('connection reset by peer') ||
			    output.includes('errno 10054') ||
			    output.includes('errno 104')) {
				return {
					success: false,
					message: '❌ 连接被重置',
					details: '网络连接被重置，通常由以下原因导致：\n\n1. **代理问题**（最常见）\n   - 检查 Git 代理设置：git config --global http.proxy\n   - 如果不需要代理，取消设置：\n     git config --global --unset http.proxy\n     git config --global --unset https.proxy\n\n2. **防火墙阻止**\n   - 检查系统防火墙或安全软件\n   - 尝试临时关闭防火墙测试\n\n3. **网络不稳定**\n   - 尝试切换网络（如使用手机热点）\n   - 重试几次\n\n4. **Git 缓冲区太小**\n   - 增大缓冲区：git config --global http.postBuffer 524288000\n\n5. **建议使用 SSH 方式**\n   - HTTPS 容易被防火墙干扰\n   - 切换到 SSH 方式更稳定'
				};
			}
			
			return {
				success: false,
				message: '❌ HTTPS 连接失败',
				details: output || '请检查远程仓库 URL 和凭据'
			};
		}
	}

	/**
	 * 从 URL 提取主机名
	 */
	extractHostFromUrl(url: string): string {
		// SSH 格式: git@github.com:username/repo.git
		if (url.startsWith('git@')) {
			const match = url.match(/git@([^:]+):/);
			return match ? match[1] : 'github.com';
		}
		
		// HTTPS 格式: https://github.com/username/repo.git
		try {
			const urlObj = new URL(url);
			return urlObj.hostname;
		} catch {
			return 'github.com';
		}
	}

	/**
	 * 检测 Git 主机
	 */
	detectGitHost(url: string): string {
		return this.extractHostFromUrl(url);
	}

	/**
	 * 诊断拉取失败的原因
	 * 提供更详细的错误分析和解决方案
	 */
	async diagnosePullFailure(remoteUrl: string, branch: string, errorMessage: string): Promise<{
		cause: string;
		solution: string;
		canAutoFix: boolean;
	}> {
		// 1. 检查是否是认证问题
		if (errorMessage.includes('Authentication failed') || 
		    errorMessage.includes('Permission denied') ||
		    errorMessage.includes('403') ||
		    errorMessage.includes('401')) {
			return {
				cause: '认证失败',
				solution: this.getAuthSolution(remoteUrl),
				canAutoFix: false
			};
		}

		// 2. 检查分支是否存在
		if (errorMessage.includes('Couldn\'t find remote ref') || 
		    errorMessage.includes('fatal: Couldn\'t find remote ref') ||
		    errorMessage.includes('Remote branch') && errorMessage.includes('not found')) {
			return {
				cause: '远程分支不存在',
				solution: `分支 "${branch}" 在远程仓库中不存在。\n\n解决方案：\n1. 检查分支名称是否拼写正确\n2. 确认分支是否已推送到远程\n3. 使用 "git branch -r" 查看所有远程分支\n4. 如果是新仓库，可能需要先推送初始提交`,
				canAutoFix: false
			};
		}

		// 3. 检查是否有冲突
		if (errorMessage.includes('CONFLICT') || 
		    errorMessage.includes('Merge conflict') ||
		    errorMessage.includes('would be overwritten by merge')) {
			return {
				cause: '合并冲突',
				solution: '本地更改与远程更改存在冲突。\n\n解决方案：\n1. 先提交或暂存本地更改：git add . && git commit -m "save local"\n2. 或者暂存更改：git stash\n3. 拉取远程更改：git pull\n4. 恢复暂存：git stash pop\n5. 解决冲突后提交',
				canAutoFix: false
			};
		}

		// 4. 检查是否是空仓库
		if (errorMessage.includes('refusing to merge unrelated histories') ||
		    errorMessage.includes('does not appear to be a git repository') ||
		    (errorMessage.includes('fatal:') && errorMessage.includes('empty'))) {
			return {
				cause: '仓库为空或未初始化',
				solution: '远程仓库可能是空的或没有提交。\n\n解决方案：\n1. 如果是新仓库，先推送初始提交\n2. 检查远程仓库 URL 是否正确\n3. 确认有权限访问该仓库',
				canAutoFix: false
			};
		}

		// 5. 检查连接被重置错误（在代理检查之前，因为这是更具体的问题）
		if (errorMessage.includes('Connection was reset') || 
		    errorMessage.includes('Recv failure') ||
		    errorMessage.includes('connection reset by peer') ||
		    errorMessage.includes('errno 10054') ||
		    errorMessage.includes('errno 104')) {
			return {
				cause: '网络连接被重置',
				solution: '网络连接被重置，通常由以下原因导致：\n\n**1. 代理问题（最常见）**\n   检查 Git 代理设置：\n   git config --global --get http.proxy\n   git config --global --get https.proxy\n   \n   如果不需要代理，取消设置：\n   git config --global --unset http.proxy\n   git config --global --unset https.proxy\n\n**2. 防火墙阻止**\n   - 检查系统防火墙或安全软件\n   - 尝试临时关闭防火墙测试\n   - 公司网络可能需要配置代理\n\n**3. Git 缓冲区太小**\n   增大缓冲区（自动修复可用）：\n   git config --global http.postBuffer 524288000\n   git config --global http.maxRequestBuffer 100M\n\n**4. 网络不稳定**\n   - 尝试切换网络（如使用手机热点）\n   - 重试几次\n\n**5. 建议使用 SSH 方式（推荐）**\n   - HTTPS 容易被防火墙干扰\n   - 切换到 SSH 方式更稳定\n   - 在设置中更改认证方式为 SSH',
				canAutoFix: true
			};
		}

		// 6. 检查代理问题
		if (errorMessage.includes('Proxy') || 
		    errorMessage.includes('proxy') ||
		    errorMessage.includes('tunneling') ||
		    errorMessage.includes('connect to proxy')) {
			return {
				cause: '代理配置问题',
				solution: '检测到代理配置问题。\n\n解决方案：\n1. 检查 Git 代理设置：\n   git config --global http.proxy\n   git config --global https.proxy\n2. 如果不需要代理，取消设置：\n   git config --global --unset http.proxy\n   git config --global --unset https.proxy\n3. 如果需要代理，正确配置：\n   git config --global http.proxy http://proxy.company.com:8080',
				canAutoFix: false
			};
		}

		// 6. 检查 SSL 问题
		if (errorMessage.includes('SSL') || 
		    errorMessage.includes('certificate') ||
		    errorMessage.includes('TLS')) {
			return {
				cause: 'SSL/TLS 证书问题',
				solution: 'SSL 证书验证失败。\n\n解决方案（选择其一）：\n\n方案1 - 临时跳过 SSL 验证（不推荐长期使用）：\n   git config --global http.sslVerify false\n\n方案2 - 配置公司证书：\n   git config --global http.sslCAInfo /path/to/company-cert.pem\n\n方案3 - 使用 SSH 方式代替 HTTPS\n\n方案4 - 检查系统时间是否正确',
				canAutoFix: true
			};
		}

		// 7. 检查超时问题
		if (errorMessage.includes('timeout') || 
		    errorMessage.includes('timed out') ||
		    errorMessage.includes('time out')) {
			return {
				cause: '连接超时',
				solution: '连接超时，可能是网络不稳定或仓库太大。\n\n解决方案：\n1. 检查网络连接\n2. 增加 Git 超时时间：\n   git config --global http.lowSpeedLimit 0\n   git config --global http.lowSpeedTime 999999\n3. 使用浅克隆：git pull --depth=1\n4. 检查是否有大文件，考虑使用 Git LFS',
				canAutoFix: false
			};
		}

		// 8. 检查是否有未提交的更改阻塞
		if (errorMessage.includes('untracked working tree files') ||
		    errorMessage.includes('would be overwritten by checkout') ||
		    errorMessage.includes('Please commit or stash')) {
			return {
				cause: '本地未提交更改',
				solution: '本地有未提交的更改会覆盖。\n\n解决方案：\n1. 提交本地更改：\n   git add .\n   git commit -m "save local changes"\n2. 或者暂存更改：\n   git stash\n   git pull\n   git stash pop\n3. 或者放弃本地更改（谨慎使用）：\n   git reset --hard HEAD',
				canAutoFix: false
			};
		}

		// 默认情况
		return {
			cause: '未知错误',
			solution: `发生未知错误：${errorMessage}\n\n建议：\n1. 检查网络连接\n2. 确认远程仓库 URL 正确\n3. 检查认证配置\n4. 查看详细错误日志\n5. 尝试在终端手动执行 git pull 查看详细错误`,
			canAutoFix: false
		};
	}

	/**
	 * 获取认证问题的解决方案
	 */
	private getAuthSolution(remoteUrl: string): string {
		if (remoteUrl.startsWith('git@')) {
			return 'SSH 认证失败。\n\n解决方案：\n1. 检查 SSH 密钥是否正确配置：\n   ssh -T git@github.com\n2. 确认公钥已添加到 Git 平台设置\n3. 检查私钥权限：chmod 600 ~/.ssh/id_ed25519\n4. 确保 SSH 代理已启动：\n   eval "$(ssh-agent -s)"\n   ssh-add ~/.ssh/id_ed25519';
		} else {
			return 'HTTPS 认证失败。\n\n解决方案：\n1. 如果使用 Token，检查 Token 是否过期\n2. 重新输入凭据：\n   git config --global --unset credential.helper\n   然后重新执行操作，输入用户名和 Token\n3. 检查 Token 权限（需要 repo 权限）\n4. 如果使用双因素认证，必须使用 Token 而不是密码\n5. 检查凭据管理器中的凭据是否正确';
		}
	}

	/**
	 * 执行自动修复
	 */
	async autoFix(remoteUrl: string, branch: string, errorMessage: string): Promise<{
		success: boolean;
		message: string;
	}> {
		if (errorMessage.includes('SSL') || errorMessage.includes('certificate')) {
			try {
				await SafeExec.execGit(['config', '--global', 'http.sslVerify', 'false'], this.vaultPath);
				return {
					success: true,
					message: '✅ 已临时禁用 SSL 验证，请重试拉取操作\n\n注意：这只是临时解决方案，建议配置正确的 SSL 证书'
				};
			} catch (error) {
				return {
					success: false,
					message: '❌ 自动修复失败，请手动配置'
				};
			}
		}

		if (errorMessage.includes('Connection was reset') || 
		    errorMessage.includes('Recv failure') ||
		    errorMessage.includes('connection reset by peer')) {
			try {
				await SafeExec.execGit(['config', '--global', 'http.postBuffer', '524288000'], this.vaultPath);
				await SafeExec.execGit(['config', '--global', 'http.maxRequestBuffer', '100M'], this.vaultPath);
				await SafeExec.execGit(['config', '--global', 'http.version', 'HTTP/1.1'], this.vaultPath);
				
				return {
					success: true,
					message: '✅ 已调整 Git 网络设置\n\n已执行以下优化：\n1. 增大 HTTP 缓冲区到 500MB\n2. 增大请求缓冲区到 100MB\n3. 使用 HTTP/1.1 协议（更稳定）\n\n请重试拉取操作。如果仍然失败，建议：\n1. 检查代理设置\n2. 尝试使用 SSH 方式'
				};
			} catch (error) {
				return {
					success: false,
					message: '❌ 自动修复失败，请按照诊断建议手动解决'
				};
			}
		}

		return {
			success: false,
			message: '❌ 此问题无法自动修复，请按照诊断建议手动解决'
		};
	}
}
