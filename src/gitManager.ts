import { Notice } from 'obsidian';
import * as path from 'path';
import * as fs from 'fs';
import { SafeExec } from './safeExec';

export class GitManager {
	private vaultPath: string;
	private gitPath: string;

	constructor(vaultPath: string) {
		this.vaultPath = vaultPath;
		this.gitPath = path.join(vaultPath, '.git');
	}

	/**
	 * 检查 Git 是否已安装
	 */
	async isGitInstalled(): Promise<{ installed: boolean; version: string; message: string }> {
		try {
			const { stdout } = await SafeExec.execGit(['--version'], this.vaultPath, 10000);
			const versionMatch = stdout.match(/git version (\d+\.\d+\.\d+)/i);
			const version = versionMatch ? versionMatch[1] : stdout.trim();
			
			return {
				installed: true,
				version,
				message: `Git 已安装 (版本 ${version})`
			};
		} catch (error: any) {
			const errorMessage = error.message || '';
			
			if (errorMessage.includes('not found') || 
				errorMessage.includes('not recognized') ||
				errorMessage.includes('ENOENT') ||
				errorMessage.includes('spawn git ENOENT')) {
				return {
					installed: false,
					version: '',
					message: 'Git 未安装。请先安装 Git:\n• Windows: https://git-scm.com/download/win\n• macOS: brew install git\n• Linux: sudo apt install git'
				};
			}
			
			return {
				installed: false,
				version: '',
				message: '无法检测 Git 安装状态: ' + errorMessage
			};
		}
	}

	/**
	 * 检查 vault 是否是 git 仓库
	 */
	async isGitRepository(): Promise<boolean> {
		try {
			await SafeExec.execGit(['rev-parse', '--git-dir'], this.vaultPath);
			return true;
		} catch (error) {
			return false;
		}
	}

	/**
	 * 初始化 git 仓库
	 */
	async initRepository(): Promise<void> {
		try {
			await SafeExec.execGit(['init'], this.vaultPath);
			new Notice('Git 仓库初始化成功');
		} catch (error) {
			console.error('Git init error:', error);
			throw new Error('初始化 Git 仓库失败');
		}
	}

	/**
	 * 检查是否有未提交的更改
	 */
	async hasChanges(): Promise<boolean> {
		try {
			const { stdout } = await SafeExec.execGit(['status', '--porcelain'], this.vaultPath);
			return stdout.trim().length > 0;
		} catch (error) {
			console.error('Git status error:', error);
			return false;
		}
	}

	/**
	 * 检查 Git 用户配置
	 */
	async checkGitUserConfig(): Promise<{ configured: boolean; name: string; email: string; message: string }> {
		try {
			let name = '';
			let email = '';
			
			try {
				const { stdout } = await SafeExec.execGit(['config', 'user.name'], this.vaultPath);
				name = stdout.trim();
			} catch (e) {
				// 未配置
			}
			
			try {
				const { stdout } = await SafeExec.execGit(['config', 'user.email'], this.vaultPath);
				email = stdout.trim();
			} catch (e) {
				// 未配置
			}
			
			if (name && email) {
				return {
					configured: true,
					name,
					email,
					message: `Git 用户已配置: ${name} <${email}>`
				};
			}
			
			return {
				configured: false,
				name,
				email,
				message: `未配置 Git 用户信息。请在下方输入您的名字和邮箱。`
			};
		} catch (error: any) {
			return {
				configured: false,
				name: '',
				email: '',
				message: '检查 Git 配置失败: ' + (error.message || '未知错误')
			};
		}
	}

	/**
	 * 设置 Git 用户信息
	 * @param name 用户名
	 * @param email 邮箱
	 * @param global 是否设置为全局配置
	 */
	async setGitUserConfig(name: string, email: string, global: boolean = true): Promise<void> {
		if (!name || name.trim() === '') {
			throw new Error('用户名不能为空');
		}
		if (!email || email.trim() === '') {
			throw new Error('邮箱不能为空');
		}
		
		const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
		if (!emailPattern.test(email)) {
			throw new Error('邮箱格式不正确');
		}
		
		const scope = global ? '--global' : '--local';
		
		try {
			await SafeExec.execGit(['config', scope, 'user.name', name], this.vaultPath);
			await SafeExec.execGit(['config', scope, 'user.email', email], this.vaultPath);
		} catch (error: any) {
			throw new Error('设置 Git 用户信息失败: ' + (error.message || '未知错误'));
		}
	}

	/**
	 * 获取未提交更改的统计
	 * Git status --porcelain 格式说明:
	 * XY PATH
	 * X 是暂存区状态, Y 是工作区状态
	 * ?? = 未跟踪文件
	 * A  = 新增到暂存区
	 * M  = 修改
	 * D  = 删除
	 */
	async getChangeStats(): Promise<{ added: number; modified: number; deleted: number }> {
		try {
			// 使用 -z 参数避免编码问题
			const { stdout } = await SafeExec.execGit(['status', '--porcelain', '-z'], this.vaultPath);
			const entries = stdout.split('\0');
			
			let added = 0;
			let modified = 0;
			let deleted = 0;

			for (const entry of entries) {
				if (!entry || entry.length < 2) continue;
				
				const indexStatus = entry.charAt(0);
				const workTreeStatus = entry.charAt(1);
				
				if (indexStatus === '?' && workTreeStatus === '?') {
					added++;
				} else if (indexStatus === 'A' || workTreeStatus === 'A') {
					added++;
				} else if (indexStatus === 'D' || workTreeStatus === 'D') {
					deleted++;
				} else if (indexStatus === 'M' || workTreeStatus === 'M') {
					modified++;
				} else if (indexStatus === 'R' || workTreeStatus === 'R') {
					modified++;
				} else if (indexStatus === 'C' || workTreeStatus === 'C') {
					modified++;
				}
			}

			return { added, modified, deleted };
		} catch (error) {
			return { added: 0, modified: 0, deleted: 0 };
		}
	}

	/**
	 * 添加所有文件到暂存区
	 */
	async addAll(): Promise<void> {
		try {
			await SafeExec.execGit(['add', '-A'], this.vaultPath);
		} catch (error: any) {
			console.error('Git add error:', error);
			const errorMsg = error.stderr || error.message || '';
			
			if (errorMsg.includes('Permission denied') || errorMsg.includes('permission')) {
				throw new Error('文件权限不足，请检查文件是否被其他程序占用');
			}
			
			if (errorMsg.includes('not a git repository')) {
				throw new Error('当前目录不是 Git 仓库，请先初始化');
			}
			
			throw new Error('添加文件到暂存区失败: ' + errorMsg);
		}
	}

	/**
	 * 提交更改
	 */
	async commit(message: string): Promise<void> {
		// 验证提交信息
		if (!SafeExec.isValidCommitMessage(message)) {
			throw new Error('提交信息无效或包含非法字符');
		}

		try {
			await SafeExec.execGit(['commit', '-m', message], this.vaultPath);
		} catch (error: any) {
			console.error('Git commit error:', error);
			const errorMessage = error.stderr || error.message || '';
			
			if (errorMessage.includes('Author identity unknown') || 
				errorMessage.includes('Please tell me who you are') ||
				errorMessage.includes('user.name') || 
				errorMessage.includes('user.email')) {
				throw new Error('未配置 Git 用户信息。请在终端运行:\ngit config --global user.name "你的名字"\ngit config --global user.email "你的邮箱"');
			}
			
			if (errorMessage.includes('nothing to commit')) {
				throw new Error('没有更改需要提交');
			}
			
			if (errorMessage.includes('pre-commit') || errorMessage.includes('hook')) {
				throw new Error('Git hook 执行失败: ' + errorMessage);
			}
			
			throw new Error('提交失败: ' + errorMessage);
		}
	}

	/**
	 * 添加远程仓库
	 */
	async addRemote(url: string): Promise<void> {
		// 验证 URL
		if (!SafeExec.isValidGitUrl(url)) {
			throw new Error('无效的 Git URL 格式');
		}

		try {
			// 检查是否已有远程仓库
			const { stdout } = await SafeExec.execGit(['remote'], this.vaultPath);
			if (stdout.includes('origin')) {
				await SafeExec.execGit(['remote', 'remove', 'origin'], this.vaultPath);
			}
			await SafeExec.execGit(['remote', 'add', 'origin', url], this.vaultPath);
		} catch (error) {
			console.error('Git remote error:', error);
			throw new Error('添加远程仓库失败');
		}
	}

	/**
	 * 拉取远程更改
	 * 设置 10 分钟超时，防止大仓库拉取时超时
	 */
	async pull(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			// 使用 --allow-unrelated-histories 允许合并不相关的历史
			// 设置 10 分钟超时（600000 毫秒）
			await SafeExec.execGit(
				['pull', 'origin', branch, '--allow-unrelated-histories'], 
				this.vaultPath,
				600000
			);
		} catch (error: any) {
			console.error('Git pull error:', error);
			const errorMsg = error.stderr || error.message || '';
			
			// 认证失败
			if (errorMsg.includes('Permission denied') || 
				errorMsg.includes('Authentication failed') ||
				errorMsg.includes('403')) {
				throw new Error('认证失败，请检查 SSH 密钥或 HTTPS 凭据配置');
			}
			
			// 远程仓库不存在
			if (errorMsg.includes('repository not found') ||
				errorMsg.includes('does not exist') ||
				errorMsg.includes('404')) {
				throw new Error('远程仓库不存在，请检查仓库 URL');
			}
			
			// 网络问题
			if (errorMsg.includes('Could not resolve host') ||
				errorMsg.includes('Network is unreachable') ||
				errorMsg.includes('Connection refused') ||
				errorMsg.includes('timed out')) {
				throw new Error('网络连接失败，请检查网络设置');
			}
			
			// 本地有未提交的更改
			if (errorMsg.includes('local changes would be overwritten') ||
				errorMsg.includes('Please commit your changes')) {
				throw new Error('本地有未提交的更改，请先提交或暂存');
			}
			
			// 合并冲突
			if (errorMsg.includes('CONFLICT') || 
				errorMsg.includes('Merge conflict')) {
				throw new Error('合并冲突，请解决冲突后继续');
			}
			
			throw new Error('拉取失败: ' + errorMsg);
		}
	}

	/**
	 * 拉取远程更改（带进度回调）
	 * 用于实时显示拉取进度
	 */
	async pullWithProgress(
		branch: string, 
		onProgress: (progress: { percent: number; current: number; total: number; speed: string }) => void
	): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			// 使用 --progress 强制显示进度，使用 --allow-unrelated-histories 允许合并不相关的历史
			await SafeExec.execGitWithProgress(
				['pull', '--progress', 'origin', branch, '--allow-unrelated-histories'], 
				this.vaultPath,
				onProgress,
				600000
			);
		} catch (error: any) {
			console.error('Git pull error:', error);
			const errorMessage = error.message || '';
			throw new Error(`拉取失败: ${errorMessage}`);
		}
	}

	/**
	 * 获取详细的拉取错误信息
	 */
	async getPullErrorDetails(branch: string): Promise<string> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			return '无效的分支名称';
		}

		try {
			await SafeExec.execGit(['pull', 'origin', branch], this.vaultPath);
			return '';
		} catch (error: any) {
			return error.stderr || error.message || '未知错误';
		}
	}

	/**
	 * 推送到远程仓库
	 * 设置 10 分钟超时
	 */
	async push(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			// 设置 10 分钟超时（600000 毫秒）
			await SafeExec.execGit(
				['push', 'origin', branch], 
				this.vaultPath,
				600000
			);
		} catch (error: any) {
			console.error('Git push error:', error);
			const errorMsg = error.stderr || error.message || '';
			
			// 认证失败
			if (errorMsg.includes('Permission denied') || 
				errorMsg.includes('Authentication failed') ||
				errorMsg.includes('403')) {
				throw new Error('认证失败，请检查 SSH 密钥或 HTTPS 凭据配置');
			}
			
			// 远程仓库不存在
			if (errorMsg.includes('repository not found') ||
				errorMsg.includes('does not exist') ||
				errorMsg.includes('404')) {
				throw new Error('远程仓库不存在，请检查仓库 URL');
			}
			
			// 网络问题
			if (errorMsg.includes('Could not resolve host') ||
				errorMsg.includes('Network is unreachable') ||
				errorMsg.includes('Connection refused') ||
				errorMsg.includes('timed out')) {
				throw new Error('网络连接失败，请检查网络设置');
			}
			
			// 远程有新提交，需要先拉取
			if (errorMsg.includes('Updates were rejected') ||
				errorMsg.includes('non-fast-forward') ||
				errorMsg.includes('fetch first')) {
				throw new Error('远程仓库有新提交，请先拉取最新更改');
			}
			
			// detached HEAD 状态
			if (errorMsg.includes('detached HEAD')) {
				throw new Error('当前处于 detached HEAD 状态，请先切换到有效分支');
			}
			
			throw new Error('推送失败: ' + errorMsg);
		}
	}

	/**
	 * 设置上游分支
	 */
	async setUpstream(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			await SafeExec.execGit(['push', '-u', 'origin', branch], this.vaultPath);
		} catch (error) {
			console.error('Git set upstream error:', error);
			throw new Error('设置上游分支失败');
		}
	}

	/**
	 * 设置当前分支（如果不存在则创建）
	 */
	async setBranch(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			// 检查分支是否存在
			const { stdout } = await SafeExec.execGit(['branch', '--list', branch], this.vaultPath);
			
			if (stdout.trim()) {
				// 分支存在，切换到该分支
				await SafeExec.execGit(['checkout', branch], this.vaultPath);
			} else {
				// 分支不存在，创建并切换
				await SafeExec.execGit(['checkout', '-b', branch], this.vaultPath);
			}
		} catch (error) {
			console.error('Git set branch error:', error);
			throw new Error('设置分支失败');
		}
	}

	/**
	 * 获取当前分支
	 */
	async getCurrentBranch(): Promise<string> {
		try {
			const { stdout } = await SafeExec.execGit(['branch', '--show-current'], this.vaultPath);
			return stdout.trim();
		} catch (error) {
			return 'main';
		}
	}

	/**
	 * 创建并切换到分支
	 */
	async createBranch(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			await SafeExec.execGit(['checkout', '-b', branch], this.vaultPath);
		} catch (error) {
			console.error('Git create branch error:', error);
			throw new Error('创建分支失败');
		}
	}

	/**
	 * 切换到分支
	 */
	async checkoutBranch(branch: string): Promise<void> {
		// 验证分支名称
		if (!SafeExec.isValidBranchName(branch)) {
			throw new Error('无效的分支名称');
		}

		try {
			await SafeExec.execGit(['checkout', branch], this.vaultPath);
		} catch (error) {
			console.error('Git checkout error:', error);
			throw new Error('切换分支失败');
		}
	}

	/**
	 * 获取远程仓库 URL
	 */
	async getRemoteUrl(): Promise<string> {
		try {
			const { stdout } = await SafeExec.execGit(['remote', 'get-url', 'origin'], this.vaultPath);
			return stdout.trim();
		} catch (error) {
			return '';
		}
	}

	/**
	 * 获取最近的提交历史
	 */
	async getRecentCommits(count: number = 5): Promise<Array<{ hash: string; message: string; date: string }>> {
		// 验证数量
		if (count < 1 || count > 100) {
			count = 5;
		}

		try {
			const { stdout } = await SafeExec.execGit(
				['log', '--oneline', `--pretty=format:%h|%s|%ci`, '-n', count.toString()],
				this.vaultPath
			);
			
			return stdout.trim().split('\n').filter((line: string) => line).map((line: string) => {
				const [hash, message, date] = line.split('|');
				return { hash, message, date };
			});
		} catch (error) {
			return [];
		}
	}

	/**
	 * 获取待提交的更改文件列表
	 */
	async getPendingChanges(): Promise<Array<{ status: string; file: string; statusText: string }>> {
		try {
			// 使用 -z 参数获取 null 分隔的输出，避免编码问题
			const { stdout } = await SafeExec.execGit(['status', '--porcelain', '-z'], this.vaultPath);
			
			const statusMap: { [key: string]: string } = {
				'A': '新增',
				'M': '修改',
				'D': '删除',
				'?': '未跟踪',
				'R': '重命名',
				'C': '复制'
			};
			
			const results: Array<{ status: string; file: string; statusText: string }> = [];
			const entries = stdout.split('\0');
			
			for (let i = 0; i < entries.length; i++) {
				const entry = entries[i];
				if (!entry || entry.length < 3) continue;
				
				// git status --porcelain -z 格式: XY FILENAME
				// XY 是 2 字符状态码，后面可能有空格
				const statusCode = entry.substring(0, 2);
				let file = entry.substring(2).trimStart();
				
				// 处理重命名情况，下一个 entry 是新文件名
				if (statusCode.startsWith('R') && i + 1 < entries.length) {
					// 重命名格式: R  old\0new，下一个 entry 是新文件名
					const nextEntry = entries[++i];
					if (nextEntry && nextEntry.length > 0) {
						file = nextEntry;
					}
				}
				
				// 获取状态文本
				const statusKey = statusCode.trim().charAt(0);
				const statusText = statusMap[statusKey] || '更改';
				
				results.push({
					status: statusCode,
					file: file,
					statusText: statusText
				});
			}
			
			return results;
		} catch (error) {
			return [];
		}
	}

	/**
	 * 添加指定文件到暂存区
	 */
	async addFiles(files: string[]): Promise<void> {
		if (files.length === 0) return;
		
		const failedFiles: string[] = [];
		const errors: string[] = [];
		
		for (const file of files) {
			try {
				await SafeExec.execGit(['add', '--', file], this.vaultPath);
			} catch (error: any) {
				console.error(`Git add file error (${file}):`, error);
				failedFiles.push(file);
				const errorMsg = error.stderr || error.message || '';
				if (errorMsg && !errors.includes(errorMsg)) {
					errors.push(errorMsg);
				}
			}
		}
		
		if (failedFiles.length > 0) {
			const errorMsg = errors.length > 0 ? errors[0] : '未知错误';
			
			if (errorMsg.includes('Permission denied') || errorMsg.includes('permission')) {
				throw new Error(`文件权限不足，无法添加: ${failedFiles[0]}\n请检查文件是否被其他程序占用`);
			}
			
			if (errorMsg.includes('not a git repository')) {
				throw new Error('当前目录不是 Git 仓库，请先初始化');
			}
			
			if (errorMsg.includes('did not match any files')) {
				const fileList = failedFiles.slice(0, 5).map(f => `"${f}"`).join(', ');
				throw new Error(`以下文件不存在或已被删除:\n${fileList}${failedFiles.length > 5 ? `\n... 还有 ${failedFiles.length - 5} 个文件` : ''}\n请刷新后重试`);
			}
			
			throw new Error(`添加文件失败 (${failedFiles.length} 个):\n${errorMsg}\n失败文件: ${failedFiles.slice(0, 3).join(', ')}`);
		}
	}

	/**
	 * 重置暂存区（取消所有暂存）
	 */
	async resetStaged(): Promise<void> {
		try {
			await SafeExec.execGit(['reset'], this.vaultPath);
		} catch (error) {
			console.error('Git reset error:', error);
			throw new Error('重置暂存区失败');
		}
	}

	/**
	 * 检查是否有远程仓库
	 */
	async hasRemote(): Promise<boolean> {
		try {
			const { stdout } = await SafeExec.execGit(['remote'], this.vaultPath);
			return stdout.trim().length > 0;
		} catch (error) {
			return false;
		}
	}

	/**
	 * 获取仓库状态摘要
	 */
	async getStatus(): Promise<{
		isRepo: boolean;
		hasRemote: boolean;
		currentBranch: string;
		hasChanges: boolean;
		remoteUrl: string;
	}> {
		const isRepo = await this.isGitRepository();
		if (!isRepo) {
			return {
				isRepo: false,
				hasRemote: false,
				currentBranch: '',
				hasChanges: false,
				remoteUrl: ''
			};
		}

		const [hasRemote, currentBranch, hasChanges, remoteUrl] = await Promise.all([
			this.hasRemote(),
			this.getCurrentBranch(),
			this.hasChanges(),
			this.getRemoteUrl()
		]);

		return {
			isRepo,
			hasRemote,
			currentBranch,
			hasChanges,
			remoteUrl
		};
	}

	/**
	 * 检测是否存在合并冲突
	 */
	async hasConflicts(): Promise<boolean> {
		try {
			// 使用 -z 参数避免编码问题
			const { stdout } = await SafeExec.execGit(['status', '--porcelain', '-z'], this.vaultPath);
			const entries = stdout.split('\0');
			
			for (const entry of entries) {
				if (!entry || entry.length < 2) continue;
				
				const statusCode = entry.substring(0, 2);
				
				// UU = 双方修改, AA = 双方添加, DD = 双方删除
				// AU/UA/DU/UD = 各种冲突组合
				if (statusCode.includes('U') || 
					statusCode === 'AA' || 
					statusCode === 'DD') {
					return true;
				}
			}
			return false;
		} catch (error) {
			console.error('Git conflict check error:', error);
			return false;
		}
	}

	/**
	 * 获取冲突文件列表
	 */
	async getConflictedFiles(): Promise<Array<{ file: string; status: string }>> {
		try {
			// 使用 -z 参数获取 null 分隔的输出，避免编码问题
			const { stdout } = await SafeExec.execGit(['status', '--porcelain', '-z'], this.vaultPath);
			const entries = stdout.split('\0');
			const conflictedFiles: Array<{ file: string; status: string }> = [];
			
			const conflictStatusMap: { [key: string]: string } = {
				'UU': '双方修改',
				'AA': '双方添加',
				'DD': '双方删除',
				'AU': '本地添加/远程修改',
				'UA': '本地修改/远程添加',
				'DU': '本地删除/远程修改',
				'UD': '本地修改/远程删除'
			};
			
			for (let i = 0; i < entries.length; i++) {
				const entry = entries[i];
				if (!entry || entry.length < 3) continue;
				
				const statusCode = entry.substring(0, 2);
				let file = entry.substring(2).trimStart();
				
				// 检查是否是冲突状态
				if (statusCode.includes('U') || 
					statusCode === 'AA' || 
					statusCode === 'DD') {
					conflictedFiles.push({
						file: file,
						status: conflictStatusMap[statusCode] || '冲突'
					});
				}
			}
			
			return conflictedFiles;
		} catch (error) {
			console.error('Git get conflicted files error:', error);
			return [];
		}
	}

	/**
	 * 中止当前合并操作
	 */
	async abortMerge(): Promise<void> {
		try {
			await SafeExec.execGit(['merge', '--abort'], this.vaultPath);
		} catch (error) {
			console.error('Git abort merge error:', error);
			throw new Error('中止合并失败');
		}
	}

	/**
	 * 解决单个文件的冲突
	 * @param file 文件路径
	 * @param resolution 解决策略: 'ours' (使用本地版本), 'theirs' (使用远程版本), 'manual' (标记为已手动解决)
	 */
	async resolveConflict(file: string, resolution: 'ours' | 'theirs' | 'manual'): Promise<void> {
		try {
			if (resolution === 'ours') {
				await SafeExec.execGit(['checkout', '--ours', file], this.vaultPath);
				await SafeExec.execGit(['add', file], this.vaultPath);
			} else if (resolution === 'theirs') {
				await SafeExec.execGit(['checkout', '--theirs', file], this.vaultPath);
				await SafeExec.execGit(['add', file], this.vaultPath);
			} else {
				await SafeExec.execGit(['add', file], this.vaultPath);
			}
		} catch (error) {
			console.error('Git resolve conflict error:', error);
			throw new Error(`解决冲突失败: ${file}`);
		}
	}

	/**
	 * 完成合并提交
	 */
	async completeMerge(message?: string): Promise<void> {
		try {
			const commitMessage = message || `Merge: 解决冲突 ${new Date().toLocaleString()}`;
			await SafeExec.execGit(['commit', '-m', commitMessage], this.vaultPath);
		} catch (error) {
			console.error('Git complete merge error:', error);
			throw new Error('完成合并提交失败');
		}
	}

	/**
	 * 检查是否处于合并状态
	 */
	async isInMergeState(): Promise<boolean> {
		try {
			const mergeHeadPath = path.join(this.gitPath, 'MERGE_HEAD');
			return fs.existsSync(mergeHeadPath);
		} catch (error) {
			return false;
		}
	}

	/**
	 * 检查是否处于 rebase 状态
	 */
	async isInRebaseState(): Promise<boolean> {
		try {
			const rebaseMergePath = path.join(this.gitPath, 'rebase-merge');
			const rebaseApplyPath = path.join(this.gitPath, 'rebase-apply');
			return fs.existsSync(rebaseMergePath) || fs.existsSync(rebaseApplyPath);
		} catch (error) {
			return false;
		}
	}

	/**
	 * 检查是否处于 cherry-pick 状态
	 */
	async isInCherryPickState(): Promise<boolean> {
		try {
			const cherryPickPath = path.join(this.gitPath, 'CHERRY_PICK_HEAD');
			return fs.existsSync(cherryPickPath);
		} catch (error) {
			return false;
		}
	}

	/**
	 * 检查是否处于 detached HEAD 状态
	 */
	async isDetachedHead(): Promise<boolean> {
		try {
			const { stdout } = await SafeExec.execGit(['symbolic-ref', '-q', 'HEAD'], this.vaultPath);
			return false;
		} catch (error) {
			return true;
		}
	}

	/**
	 * 获取 Git 仓库的特殊状态
	 * 返回所有需要用户注意的特殊状态
	 */
	async getGitSpecialState(): Promise<{
		isMerge: boolean;
		isRebase: boolean;
		isCherryPick: boolean;
		isDetached: boolean;
		hasConflicts: boolean;
		message: string;
	}> {
		const [isMerge, isRebase, isCherryPick, isDetached, hasConflicts] = await Promise.all([
			this.isInMergeState(),
			this.isInRebaseState(),
			this.isInCherryPickState(),
			this.isDetachedHead(),
			this.hasConflicts()
		]);

		const messages: string[] = [];
		
		if (isDetached) {
			messages.push('当前处于 detached HEAD 状态');
		}
		if (isRebase) {
			messages.push('正在进行 rebase 操作');
		}
		if (isMerge) {
			messages.push('正在进行合并操作');
		}
		if (isCherryPick) {
			messages.push('正在进行 cherry-pick 操作');
		}
		if (hasConflicts) {
			messages.push('存在未解决的冲突');
		}

		return {
			isMerge,
			isRebase,
			isCherryPick,
			isDetached,
			hasConflicts,
			message: messages.join('；')
		};
	}
}
