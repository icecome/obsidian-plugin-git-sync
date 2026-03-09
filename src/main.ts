import { App, Editor, MarkdownView, Modal, Notice, Plugin, TFile, addIcon, Platform } from 'obsidian';
import { GitSyncSettings, DEFAULT_SETTINGS } from './settings';
import { GitSyncSettingTab } from './settingsTab';
import { GitManager } from './gitManager';
import { AuthManager } from './authManager';
import { SafeExec } from './safeExec';
import * as path from 'path';
import * as crypto from 'crypto';

// 自定义图标 - 更大的 Git 同步图标，更醒目
const GIT_SYNC_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
  <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8z" fill="currentColor" fill-opacity="0.1"/>
  <circle cx="12" cy="12" r="3" fill="currentColor" fill-opacity="0.3"/>
  <circle cx="6" cy="7" r="2" fill="currentColor"/>
  <circle cx="18" cy="7" r="2" fill="currentColor"/>
  <circle cx="12" cy="17" r="2" fill="currentColor"/>
  <path d="M6 9v2c0 1.1.9 2 2 2h2l3 3v3"/>
  <path d="M18 9v2c0 1.1-.9 2-2 2h-2l-3 3v3"/>
  <path d="M12 14V9"/>
</svg>`;

export default class GitSyncPlugin extends Plugin {
	settings: GitSyncSettings;
	gitManager: GitManager;
	authManager: AuthManager;
	statusBarItem: HTMLElement;
	autoSyncInterval: number;
	private syncLock: Promise<void> = Promise.resolve();
	private _isSyncing: boolean = false;
	private statusUpdateTimer: number | null = null;
	
	get isSyncing(): boolean {
		return this._isSyncing;
	}
	
	set isSyncing(value: boolean) {
		this._isSyncing = value;
	}

	private debouncedUpdateStatusBar(): void {
		if (this.statusUpdateTimer !== null) {
			window.clearTimeout(this.statusUpdateTimer);
		}
		this.statusUpdateTimer = window.setTimeout(() => {
			this.updateStatusBar();
			this.statusUpdateTimer = null;
		}, 500);
	}

	async onload() {
		await this.loadSettings();

		const repoPath = this.getSecureRepoPath();
		this.gitManager = new GitManager(repoPath);
		this.authManager = new AuthManager(repoPath);

		// 添加自定义图标
		addIcon('git-sync', GIT_SYNC_ICON);

		// 添加状态栏
		if (Platform.isDesktop) {
			this.statusBarItem = this.addStatusBarItem();
			this.updateStatusBar();
		}

		this.registerEvent(this.app.vault.on('create', () => {
			this.debouncedUpdateStatusBar();
		}));
		this.registerEvent(this.app.vault.on('modify', () => {
			this.debouncedUpdateStatusBar();
		}));
		this.registerEvent(this.app.vault.on('delete', () => {
			this.debouncedUpdateStatusBar();
		}));
		this.registerEvent(this.app.vault.on('rename', () => {
			this.debouncedUpdateStatusBar();
		}));

		this.addRibbonIcon('git-sync', 'Git Sync', () => {
			this.openSyncModal();
		});

		// 添加命令
		this.addCommand({
			id: 'git-sync-now',
			name: '立即同步',
			callback: () => {
				this.syncNow();
			}
		});

		this.addCommand({
			id: 'git-pull',
			name: '拉取远程更改',
			callback: () => {
				this.pullChanges();
			}
		});

		this.addCommand({
			id: 'git-push',
			name: '推送到远程',
			callback: () => {
				this.pushChanges();
			}
		});

		this.addCommand({
			id: 'git-status',
			name: '查看仓库状态',
			callback: () => {
				this.showStatus();
			}
		});

		this.addCommand({
			id: 'git-init',
			name: '初始化 Git 仓库',
			callback: () => {
				this.initRepository();
			}
		});

		// 添加设置标签页
		this.addSettingTab(new GitSyncSettingTab(this.app, this));

		// 启动自动同步
		if (this.settings.autoSync) {
			this.startAutoSync();
		}

		// 检测是否有未解决的合并冲突
		this.checkPendingConflicts();

		console.log('Git Sync 插件已加载');
	}

	/**
	 * 检测是否有未解决的合并冲突
	 */
	async checkPendingConflicts(): Promise<void> {
		try {
			const isRepo = await this.gitManager.isGitRepository();
			if (!isRepo) return;

			const isInMerge = await this.gitManager.isInMergeState();
			if (!isInMerge) return;

			const hasConflicts = await this.gitManager.hasConflicts();
			if (hasConflicts) {
				const conflictedFiles = await this.gitManager.getConflictedFiles();
				if (conflictedFiles.length > 0) {
					new Notice(`⚠️ 检测到 ${conflictedFiles.length} 个未解决的冲突文件`, 8000);
					setTimeout(() => {
						this.handleMergeConflicts();
					}, 1000);
				}
			}
		} catch (error) {
			console.error('Check pending conflicts error:', error);
		}
	}

	onunload() {
		this.stopAutoSync();
		if (this.statusUpdateTimer !== null) {
			window.clearTimeout(this.statusUpdateTimer);
			this.statusUpdateTimer = null;
		}
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	/**
	 * 验证仓库路径，防止路径遍历攻击
	 */
	private validateRepoPath(userPath: string, basePath: string): string {
		if (!userPath || userPath.trim() === '') {
			return basePath;
		}
		
		const normalizedUserPath = path.normalize(userPath);
		const resolvedPath = path.resolve(basePath, normalizedUserPath);
		const resolvedBasePath = path.resolve(basePath);
		
		if (!resolvedPath.startsWith(resolvedBasePath + path.sep) && resolvedPath !== resolvedBasePath) {
			throw new Error('仓库路径不能超出 vault 目录范围');
		}
		
		if (normalizedUserPath.includes('..')) {
			throw new Error('仓库路径不能包含 ".." 目录遍历字符');
		}
		
		return resolvedPath;
	}

	/**
	 * 获取安全的仓库路径
	 */
	private getSecureRepoPath(): string {
		const basePath = (this.app.vault.adapter as any).basePath || (this.app.vault.adapter as any).path || '';
		try {
			return this.validateRepoPath(this.settings.repoRootPath, basePath);
		} catch (error: any) {
			new Notice('❌ ' + SafeExec.sanitizeErrorMessage(error.message));
			return basePath;
		}
	}

	/**
	 * 重新初始化 Git 管理器（当仓库路径改变时）
	 */
	reinitializeGitManager(): void {
		const repoPath = this.getSecureRepoPath();
		this.gitManager = new GitManager(repoPath);
		this.authManager = new AuthManager(repoPath);
		this.updateStatusBar();
	}

	/**
	 * 更新状态栏
	 */
	async updateStatusBar() {
		if (!this.settings.showStatusBar || !this.statusBarItem) {
			if (this.statusBarItem) {
				this.statusBarItem.style.display = 'none';
			}
			return;
		}

		this.statusBarItem.style.display = 'block';
		
		try {
			const status = await this.gitManager.getStatus();
			
			if (!status.isRepo) {
				this.statusBarItem.setText('⚠️ Git 未初始化');
				this.statusBarItem.setAttribute('aria-label', '点击初始化 Git 仓库');
				this.statusBarItem.onclick = () => this.initRepository();
				return;
			}

			let text = `🌿 ${status.currentBranch}`;
			let tooltip = `分支: ${status.currentBranch}\n`;
			
			if (status.hasChanges) {
				const stats = await this.gitManager.getChangeStats();
				const parts: string[] = [];
				if (stats.added > 0) parts.push(`+${stats.added}`);
				if (stats.modified > 0) parts.push(`~${stats.modified}`);
				if (stats.deleted > 0) parts.push(`-${stats.deleted}`);
				
				if (parts.length > 0) {
					text += ` [${parts.join(' ')}]`;
				} else {
					text += ' ●';
				}
				tooltip += `更改: 新增 ${stats.added}, 修改 ${stats.modified}, 删除 ${stats.deleted}\n`;
			} else {
				tooltip += '更改: 无\n';
			}
			
			if (!status.hasRemote) {
				text += ' ⚠️';
				tooltip += '远程: 未配置\n';
			} else {
				tooltip += '远程: 已配置\n';
			}
			
			tooltip += '点击同步';

			this.statusBarItem.setText(text);
			this.statusBarItem.setAttribute('aria-label', tooltip);
			this.statusBarItem.onclick = () => this.syncNow();
		} catch (error: any) {
			this.statusBarItem.setText('❌ Git 错误');
			this.statusBarItem.setAttribute('aria-label', 'Git 错误: ' + SafeExec.sanitizeErrorMessage(error.message || '未知错误'));
		}
	}

	/**
	 * 打开同步模态框
	 */
	openSyncModal() {
		new SyncModal(this.app, this).open();
	}

	/**
	 * 记录审计日志
	 */
	private logAudit(operation: string, status: 'success' | 'failure', details?: string): void {
		const timestamp = new Date().toISOString();
		const message = `[${timestamp}] ${operation}: ${status}${details ? ' - ' + details : ''}`;
		// 只在开发模式下输出到控制台，生产环境不输出敏感信息
		if (process.env.NODE_ENV === 'development') {
			console.log(message);
		}
	}

	/**
	 * 使用锁机制执行同步操作，防止并发
	 */
	private async withSyncLock<T>(fn: () => Promise<T>): Promise<T | null> {
		if (this._isSyncing) {
			new Notice('同步正在进行中...');
			return null;
		}
		
		this._isSyncing = true;
		try {
			return await fn();
		} finally {
			this._isSyncing = false;
		}
	}

	/**
	 * 立即同步
	 */
	async syncNow(): Promise<void> {
		await this.withSyncLock(async () => {
			this.updateStatusBarProgress('syncing');
			const notice = new Notice('🔄 正在同步...', 0);
			this.logAudit('sync', 'success', 'started');

			try {
				// 首先检查 Git 是否安装
				const gitStatus = await this.gitManager.isGitInstalled();
				if (!gitStatus.installed) {
					new Notice('❌ ' + gitStatus.message, 10000);
					this.updateStatusBarProgress('error');
					setTimeout(() => this.updateStatusBar(), 5000);
					return;
				}

				const isRepo = await this.gitManager.isGitRepository();
				if (!isRepo) {
					new Notice('❌ 请先初始化 Git 仓库');
					this.updateStatusBarProgress('error');
					setTimeout(() => this.updateStatusBar(), 3000);
					return;
				}

				// 检查 Git 用户配置
				const gitUserConfig = await this.gitManager.checkGitUserConfig();
				if (!gitUserConfig.configured) {
					notice.hide();
					new GitUserConfigModal(this.app, this).open();
					return;
				}

				// 检查 Git 特殊状态（detached HEAD, rebase, cherry-pick 等）
				const specialState = await this.gitManager.getGitSpecialState();
				if (specialState.message) {
					new Notice(`⚠️ ${specialState.message}`, 8000);
					this.updateStatusBarProgress('warning');
					setTimeout(() => this.updateStatusBar(), 5000);
					return;
				}

				const pendingChanges = await this.gitManager.getPendingChanges();
				
				if (pendingChanges.length > 0) {
					return new Promise<void>((resolve) => {
						new CommitPreviewModal(
							this.app,
							this,
							pendingChanges,
							async (selectedFiles) => {
								try {
									await this.gitManager.resetStaged();
									await this.gitManager.addFiles(selectedFiles);
									const commitMessage = this.settings.commitMessageTemplate.replace(
										'{{date}}', 
										new Date().toLocaleString()
									);
									await this.gitManager.commit(commitMessage);
									new Notice(`✅ 已提交 ${selectedFiles.length} 个文件`);
									await this.continueSync(notice);
									resolve(undefined);
								} catch (error: any) {
									console.error('Commit error:', error);
									this.updateStatusBarProgress('error');
									const errorMsg = SafeExec.sanitizeErrorMessage(error.message || '未知错误');
									new Notice('❌ ' + errorMsg, 8000);
									setTimeout(() => this.updateStatusBar(), 5000);
									notice.hide();
									resolve(undefined);
								}
							},
							() => {
								new Notice('❌ 同步已取消');
								notice.hide();
								this.updateStatusBar();
								resolve(undefined);
							}
						).open();
					});
				} else {
					await this.continueSync(notice);
				}
			} catch (error: any) {
				console.error('Sync error:', error);
				this.updateStatusBarProgress('error');
				const errorMsg = SafeExec.sanitizeErrorMessage(error.message || '同步失败');
				new Notice('❌ ' + errorMsg, 8000);
				setTimeout(() => this.updateStatusBar(), 5000);
				notice.hide();
			}
		});
	}
	
	/**
	 * 继续同步流程（拉取和推送）
	 */
	async continueSync(notice: Notice): Promise<void> {
		try {
			const hasRemote = await this.gitManager.hasRemote();
			if (hasRemote) {
				if (this.settings.pullBeforePush) {
					this.updateStatusBarProgress('pulling');
					try {
						await this.gitManager.pull(this.settings.gitBranch);
						
						const hasConflicts = await this.gitManager.hasConflicts();
						if (hasConflicts) {
							notice.hide();
							await this.handleMergeConflicts();
							return;
						}
						
						new Notice('✅ 已拉取远程更改');
					} catch (pullError: any) {
						const hasConflicts = await this.gitManager.hasConflicts();
						if (hasConflicts) {
							notice.hide();
							await this.handleMergeConflicts();
							return;
						}
						throw pullError;
					}
				}
				
				this.updateStatusBarProgress('pushing');
				await this.gitManager.push(this.settings.gitBranch);
				new Notice('✅ 已推送到远程仓库');
			} else if (this.settings.gitRemoteUrl) {
				await this.gitManager.addRemote(this.settings.gitRemoteUrl);
				await this.gitManager.setUpstream(this.settings.gitBranch);
				new Notice('✅ 远程仓库已配置并推送');
			}

			this.updateStatusBarProgress('success');
			new Notice('🎉 同步完成！');
			
			this.logAudit('sync', 'success', 'completed');
			
			setTimeout(() => this.updateStatusBar(), 3000);
		} catch (error: any) {
			console.error('Sync error:', error);
			
			this.logAudit('sync', 'failure');
			
			this.updateStatusBarProgress('error');
			const errorMsg = SafeExec.sanitizeErrorMessage(error.message || '同步失败');
			new Notice('❌ ' + errorMsg, 8000);
			
			setTimeout(() => this.updateStatusBar(), 5000);
		} finally {
			notice.hide();
		}
	}

	/**
	 * 处理合并冲突
	 */
	async handleMergeConflicts(): Promise<void> {
		const conflictedFiles = await this.gitManager.getConflictedFiles();
		
		if (conflictedFiles.length === 0) {
			new Notice('⚠️ 检测到冲突状态但没有找到冲突文件');
			this.updateStatusBar();
			return;
		}

		this.updateStatusBarProgress('error');
		new Notice(`⚠️ 发现 ${conflictedFiles.length} 个文件存在冲突，请解决冲突`);
		
		new ConflictResolveModal(this.app, this, conflictedFiles).open();
	}

	/**
	 * 格式化字节数为可读格式
	 */
	private formatBytes(bytes: number): string {
		if (bytes === 0) return '0 B';
		const k = 1024;
		const sizes = ['B', 'KiB', 'MiB', 'GiB'];
		const i = Math.floor(Math.log(bytes) / Math.log(k));
		return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
	}

	/**
	 * 更新状态栏进度显示 - 简洁纯文本风格
	 * 格式: 🌿 拉取 或 ⬇️ 拉取中... 10% (902/8780)
	 */
	updateStatusBarProgress(
		status: string, 
		current: number = 0, 
		total: number = 0,
		transferredBytes: number = 0,
		speedBytesPerSecond: number = 0
	): void {
		if (!this.statusBarItem) return;
		
		// 清空状态栏
		this.statusBarItem.empty();
		
		// 状态图标映射
		const statusIcons: Record<string, string> = {
			'pulling': '⬇️',
			'pushing': '⬆️',
			'syncing': '🔄',
			'success': '✓',
			'error': '✗',
			'idle': '🌿'
		};
		
		// 状态名称映射
		const statusNames: Record<string, string> = {
			'pulling': '拉取中',
			'pushing': '推送中',
			'syncing': '同步中',
			'success': '完成',
			'error': '失败'
		};
		
		const icon = statusIcons[status] || '🌿';
		const statusName = statusNames[status] || this.settings.gitBranch || 'main';
		
		// 创建纯文本显示
		const container = this.statusBarItem.createSpan('git-sync-status-bar');
		
		// 图标
		const iconSpan = container.createSpan('git-sync-icon');
		iconSpan.textContent = icon + ' ';
		
		// 状态文本
		const textSpan = container.createSpan('git-sync-text');
		
		// 如果正在进行中且有进度信息，显示进度
		if ((status === 'pulling' || status === 'pushing' || status === 'syncing') && total > 0) {
			const percentage = Math.min(100, Math.max(0, (current / total) * 100));
			textSpan.textContent = `${statusName} ${percentage.toFixed(0)}% (${current}/${total})`;
		} else {
			textSpan.textContent = statusName;
		}
		
		// 添加点击事件
		this.statusBarItem.onclick = () => this.syncNow();
	}
	
	/**
	 * 更新进度数值
	 */
	updateProgress(
		current: number, 
		total: number, 
		status: string,
		transferredBytes: number = 0,
		speedBytesPerSecond: number = 0
	): void {
		this.updateStatusBarProgress(status, current, total, transferredBytes, speedBytesPerSecond);
	}

	/**
	 * 拉取远程更改
	 */
	async pullChanges(): Promise<void> {
		await this.withSyncLock(async () => {
			this.updateStatusBarProgress('pulling');
			const notice = new Notice('🔄 正在拉取...', 0);

			try {
				const hasRemote = await this.gitManager.hasRemote();
				if (!hasRemote) {
					new Notice('❌ 未配置远程仓库');
					this.updateStatusBarProgress('error');
					setTimeout(() => this.updateStatusBar(), 3000);
					return;
				}

				try {
					await this.gitManager.pullWithProgress(
						this.settings.gitBranch,
						(progress) => {
							this.updateStatusBarProgress(
								'pulling',
								progress.current,
								progress.total,
								0,
								0
							);
						}
					);
					
					const hasConflicts = await this.gitManager.hasConflicts();
					if (hasConflicts) {
						notice.hide();
						await this.handleMergeConflicts();
						return;
					}
					
					this.updateStatusBarProgress('success');
					new Notice('✅ 拉取完成');
					setTimeout(() => this.updateStatusBar(), 3000);
				} catch (pullError: any) {
					const hasConflicts = await this.gitManager.hasConflicts();
					if (hasConflicts) {
						notice.hide();
						await this.handleMergeConflicts();
						return;
					}
					throw pullError;
				}
			} catch (error: any) {
				console.error('Pull error');
				this.updateStatusBarProgress('error');
				
				const errorMessage = SafeExec.sanitizeErrorMessage(error.message || '');
				const remoteUrl = this.settings.gitRemoteUrl;
				const branch = this.settings.gitBranch;
				
				const diagnosis = await this.authManager.diagnosePullFailure(remoteUrl, branch, errorMessage);
				
				new Notice('❌ 拉取失败: ' + diagnosis.cause, 5000);
				this.openDiagnosisModal(diagnosis, errorMessage);
				setTimeout(() => this.updateStatusBar(), 5000);
			} finally {
				notice.hide();
			}
		});
	}

	/**
	 * 打开诊断模态框
	 */
	openDiagnosisModal(diagnosis: { cause: string; solution: string; canAutoFix: boolean }, originalError: string) {
		new DiagnosisModal(this.app, this, diagnosis, originalError).open();
	}

	/**
	 * 推送到远程
	 */
	async pushChanges(): Promise<void> {
		await this.withSyncLock(async () => {
			this.updateStatusBarProgress('pushing');
			const notice = new Notice('🔄 正在推送...', 0);

			try {
				const hasRemote = await this.gitManager.hasRemote();
				if (!hasRemote) {
					new Notice('❌ 未配置远程仓库');
					this.updateStatusBarProgress('error');
					setTimeout(() => this.updateStatusBar(), 3000);
					return;
				}

				const hasChanges = await this.gitManager.hasChanges();
				if (hasChanges) {
					await this.gitManager.addAll();
					const commitMessage = this.settings.commitMessageTemplate.replace(
						'{{date}}', 
						new Date().toLocaleString()
					);
					await this.gitManager.commit(commitMessage);
				}

				await this.gitManager.push(this.settings.gitBranch);
				
				this.updateStatusBarProgress('success');
				new Notice('✅ 推送完成');
				setTimeout(() => this.updateStatusBar(), 3000);
			} catch (error: any) {
				console.error('Push error:', error);
				this.updateStatusBarProgress('error');
				const errorMsg = SafeExec.sanitizeErrorMessage(error.message || '未知错误');
				new Notice('❌ ' + errorMsg, 8000);
				setTimeout(() => this.updateStatusBar(), 5000);
			} finally {
				notice.hide();
			}
		});
	}

	/**
	 * 显示仓库状态
	 */
	async showStatus(): Promise<void> {
		try {
			const status = await this.gitManager.getStatus();
			
			if (!status.isRepo) {
				new Notice('⚠️ 当前 vault 不是 Git 仓库');
				return;
			}

			let message = `分支: ${status.currentBranch}\n`;
			message += `远程: ${status.hasRemote ? '已配置' : '未配置'}\n`;
			message += `更改: ${status.hasChanges ? '有未提交更改' : '无更改'}`;

			new Notice(message, 5000);
		} catch (error) {
			new Notice('❌ 获取状态失败，请检查 Git 配置');
		}
	}

	/**
	 * 初始化仓库
	 */
	async initRepository(): Promise<void> {
		try {
			const isRepo = await this.gitManager.isGitRepository();
			if (isRepo) {
				new Notice('✅ 已经是 Git 仓库');
				return;
			}

			await this.gitManager.initRepository();
			
			// 如果有配置远程仓库，添加它
			if (this.settings.gitRemoteUrl) {
				await this.gitManager.addRemote(this.settings.gitRemoteUrl);
				new Notice('✅ Git 仓库已初始化，远程仓库已配置');
			} else {
				new Notice('✅ Git 仓库已初始化');
			}
			
			this.updateStatusBar();
		} catch (error: any) {
			new Notice('❌ 初始化失败: ' + SafeExec.sanitizeErrorMessage(error.message || '未知错误'));
		}
	}

	/**
	 * 启动自动同步
	 */
	startAutoSync(): void {
		this.stopAutoSync();
		
		if (!this.settings.autoSync) {
			return;
		}

		const intervalMs = this.settings.autoSyncInterval * 60 * 1000;
		this.autoSyncInterval = window.setInterval(() => {
			this.syncNow();
		}, intervalMs);
	}

	/**
	 * 停止自动同步
	 */
	stopAutoSync(): void {
		if (this.autoSyncInterval) {
			window.clearInterval(this.autoSyncInterval);
			this.autoSyncInterval = undefined;
			console.log('自动同步已停止');
		}
	}
}

/**
 * 同步模态框
 */
class SyncModal extends Modal {
	plugin: GitSyncPlugin;

	constructor(app: App, plugin: GitSyncPlugin) {
		super(app);
		this.plugin = plugin;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();

		contentEl.createEl('h2', { text: 'Git Sync' });

		// 同步按钮
		const syncButton = contentEl.createEl('button', { text: '🔄 立即同步' });
		syncButton.style.width = '100%';
		syncButton.style.marginBottom = '10px';
		syncButton.onclick = () => {
			this.close();
			this.plugin.syncNow();
		};

		// 拉取按钮
		const pullButton = contentEl.createEl('button', { text: '⬇️ 拉取远程更改' });
		pullButton.style.width = '100%';
		pullButton.style.marginBottom = '10px';
		pullButton.onclick = () => {
			this.close();
			this.plugin.pullChanges();
		};

		// 推送按钮
		const pushButton = contentEl.createEl('button', { text: '⬆️ 推送到远程' });
		pushButton.style.width = '100%';
		pushButton.style.marginBottom = '10px';
		pushButton.onclick = () => {
			this.close();
			this.plugin.pushChanges();
		};

		// 初始化按钮
		const initButton = contentEl.createEl('button', { text: '🔧 初始化 Git 仓库' });
		initButton.style.width = '100%';
		initButton.style.marginBottom = '10px';
		initButton.onclick = () => {
			this.close();
			this.plugin.initRepository();
		};

		// 状态显示
		contentEl.createEl('hr');
		contentEl.createEl('h3', { text: '仓库状态' });
		
		const statusDiv = contentEl.createDiv();
		this.updateStatus(statusDiv);

		// 刷新按钮
		const refreshButton = contentEl.createEl('button', { text: '🔄 刷新状态' });
		refreshButton.style.width = '100%';
		refreshButton.style.marginTop = '10px';
		refreshButton.onclick = () => {
			this.updateStatus(statusDiv);
		};
	}

	async updateStatus(container: HTMLElement) {
		container.empty();
		
		try {
			const status = await this.plugin.gitManager.getStatus();
			
			if (!status.isRepo) {
				container.createEl('p', { text: '⚠️ 当前 vault 不是 Git 仓库' });
				return;
			}

			container.createEl('p', { text: `✅ 当前分支: ${status.currentBranch || '未设置'}` });
			container.createEl('p', { text: `📡 远程仓库: ${status.hasRemote ? status.remoteUrl : '未配置'}` });
			container.createEl('p', { text: `📝 未提交更改: ${status.hasChanges ? '有' : '无'}` });

			if (status.hasChanges) {
				const stats = await this.plugin.gitManager.getChangeStats();
				container.createEl('p', { 
					text: `   新增: ${stats.added}, 修改: ${stats.modified}, 删除: ${stats.deleted}`
				});
			}
		} catch (error: any) {
			container.createEl('p', { text: '❌ 获取状态失败: ' + SafeExec.sanitizeErrorMessage(error.message || '未知错误') });
		}
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}

/**
 * 冲突解决模态框 - 显示冲突文件并允许用户选择解决策略
 */
class ConflictResolveModal extends Modal {
	plugin: GitSyncPlugin;
	conflictedFiles: Array<{ file: string; status: string }>;
	resolutions: Map<string, 'ours' | 'theirs' | 'manual'> = new Map();
	private defaultResolution: 'ours' | 'theirs' | 'manual' = 'ours';
	private keydownHandler: (e: KeyboardEvent) => void;

	constructor(
		app: App, 
		plugin: GitSyncPlugin, 
		conflictedFiles: Array<{ file: string; status: string }>
	) {
		super(app);
		this.plugin = plugin;
		this.conflictedFiles = conflictedFiles;
		
		const savedDefault = localStorage.getItem('git-sync-default-resolution') as 'ours' | 'theirs' | 'manual' | null;
		if (savedDefault && ['ours', 'theirs', 'manual'].includes(savedDefault)) {
			this.defaultResolution = savedDefault;
		}
		
		conflictedFiles.forEach(f => this.resolutions.set(f.file, this.defaultResolution));
		
		this.keydownHandler = (e: KeyboardEvent) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				e.stopPropagation();
				this.resolveAllConflicts();
			} else if (e.key === 'Escape') {
				e.preventDefault();
				e.stopPropagation();
				this.close();
				new Notice('⚠️ 冲突尚未解决，请尽快处理');
			}
		};
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();

		contentEl.createEl('h2', { text: '⚠️ 合并冲突' });
		
		const descEl = contentEl.createEl('p', {
			text: `检测到 ${this.conflictedFiles.length} 个文件存在冲突。请为每个文件选择解决策略：`,
			cls: 'setting-item-description'
		});
		descEl.style.marginBottom = '15px';

		const legendDiv = contentEl.createDiv('conflict-legend');
		legendDiv.style.display = 'flex';
		legendDiv.style.flexWrap = 'wrap';
		legendDiv.style.gap = '15px';
		legendDiv.style.marginBottom = '15px';
		legendDiv.style.padding = '10px';
		legendDiv.style.backgroundColor = 'var(--background-secondary)';
		legendDiv.style.borderRadius = '5px';
		legendDiv.style.fontSize = '0.85em';
		
		legendDiv.createEl('span', { text: '🏠 本地版本 = 使用您的更改' });
		legendDiv.createEl('span', { text: '☁️ 远程版本 = 使用远程更改' });
		legendDiv.createEl('span', { text: '✏️ 手动解决 = 您已手动编辑文件' });

		const defaultSettingDiv = contentEl.createDiv('default-resolution-setting');
		defaultSettingDiv.style.display = 'flex';
		defaultSettingDiv.style.alignItems = 'center';
		defaultSettingDiv.style.gap = '10px';
		defaultSettingDiv.style.marginBottom = '15px';
		defaultSettingDiv.style.padding = '8px 12px';
		defaultSettingDiv.style.backgroundColor = 'var(--background-modifier-form-field)';
		defaultSettingDiv.style.borderRadius = '5px';
		
		defaultSettingDiv.createEl('span', { text: '默认策略：' });
		
		const createDefaultBtn = (value: 'ours' | 'theirs' | 'manual', label: string, icon: string) => {
			const btn = defaultSettingDiv.createEl('button', { text: `${icon} ${label}` });
			btn.style.padding = '4px 10px';
			btn.style.fontSize = '0.85em';
			btn.style.cursor = 'pointer';
			btn.style.borderRadius = '3px';
			btn.style.border = this.defaultResolution === value 
				? '2px solid var(--interactive-accent)' 
				: '1px solid var(--background-modifier-border)';
			btn.style.backgroundColor = this.defaultResolution === value 
				? 'var(--interactive-accent)' 
				: 'var(--background-modifier-form-field)';
			btn.style.color = this.defaultResolution === value 
				? 'var(--text-on-accent)' 
				: 'var(--text-normal)';
			
			btn.onclick = () => {
				this.defaultResolution = value;
				localStorage.setItem('git-sync-default-resolution', value);
				this.resolutions.clear();
				this.conflictedFiles.forEach(f => this.resolutions.set(f.file, value));
				this.onOpen();
			};
		};
		
		createDefaultBtn('ours', '本地', '🏠');
		createDefaultBtn('theirs', '远程', '☁️');
		createDefaultBtn('manual', '手动', '✏️');

		const filesContainer = contentEl.createDiv('conflict-files-container');
		filesContainer.style.maxHeight = '350px';
		filesContainer.style.overflow = 'auto';
		filesContainer.style.border = '1px solid var(--background-modifier-border)';
		filesContainer.style.borderRadius = '5px';
		filesContainer.style.padding = '10px';
		filesContainer.style.marginBottom = '15px';

		this.renderConflictFiles(filesContainer);

		const buttonContainer = contentEl.createDiv('button-container');
		buttonContainer.style.display = 'flex';
		buttonContainer.style.gap = '10px';
		buttonContainer.style.justifyContent = 'space-between';

		const leftButtons = buttonContainer.createDiv();
		leftButtons.style.display = 'flex';
		leftButtons.style.gap = '10px';

		const abortBtn = leftButtons.createEl('button', { text: '❌ 中止合并' });
		abortBtn.onclick = async () => {
			try {
				await this.plugin.gitManager.abortMerge();
				new Notice('✅ 已中止合并，恢复到合并前状态');
				this.close();
				this.plugin.updateStatusBar();
			} catch (error: any) {
				new Notice('❌ 中止合并失败: ' + SafeExec.sanitizeErrorMessage(error.message));
			}
		};

		const rightButtons = buttonContainer.createDiv();
		rightButtons.style.display = 'flex';
		rightButtons.style.gap = '10px';
		rightButtons.style.alignItems = 'center';

		const cancelBtn = rightButtons.createEl('button', { text: '稍后处理 (Esc)' });
		cancelBtn.onclick = () => {
			new Notice('⚠️ 冲突尚未解决，请尽快处理');
			this.close();
		};

		const resolveBtn = rightButtons.createEl('button', { text: '✅ 解决冲突 (Enter)' });
		resolveBtn.classList.add('mod-cta');
		resolveBtn.onclick = async () => {
			await this.resolveAllConflicts();
		};
		
		document.addEventListener('keydown', this.keydownHandler);
	}

	renderConflictFiles(container: HTMLElement) {
		container.empty();

		this.conflictedFiles.forEach((conflict, index) => {
			const fileRow = container.createDiv('conflict-file-row');
			fileRow.style.display = 'flex';
			fileRow.style.alignItems = 'center';
			fileRow.style.gap = '10px';
			fileRow.style.padding = '10px';
			fileRow.style.borderBottom = index < this.conflictedFiles.length - 1 
				? '1px solid var(--background-modifier-border-hover)' 
				: 'none';

			const statusSpan = fileRow.createSpan('conflict-status');
			statusSpan.textContent = conflict.status;
			statusSpan.style.fontSize = '11px';
			statusSpan.style.padding = '2px 8px';
			statusSpan.style.borderRadius = '3px';
			statusSpan.style.backgroundColor = 'var(--background-modifier-error)';
			statusSpan.style.color = 'var(--text-on-accent)';
			statusSpan.style.minWidth = '80px';
			statusSpan.style.textAlign = 'center';

			const fileSpan = fileRow.createSpan('conflict-file-name');
			fileSpan.textContent = conflict.file;
			fileSpan.style.flex = '1';
			fileSpan.style.fontSize = '0.9em';
			fileSpan.style.wordBreak = 'break-all';

			const selectContainer = fileRow.createDiv('resolution-select');
			selectContainer.style.display = 'flex';
			selectContainer.style.gap = '5px';

			const currentResolution = this.resolutions.get(conflict.file) || this.defaultResolution;

			const createRadioBtn = (value: 'ours' | 'theirs' | 'manual', label: string, icon: string) => {
				const btn = selectContainer.createEl('button', { text: icon });
				btn.style.padding = '4px 8px';
				btn.style.fontSize = '0.85em';
				btn.style.cursor = 'pointer';
				btn.style.borderRadius = '3px';
				btn.style.border = currentResolution === value 
					? '2px solid var(--interactive-accent)' 
					: '1px solid var(--background-modifier-border)';
				btn.style.backgroundColor = currentResolution === value 
					? 'var(--interactive-accent)' 
					: 'var(--background-modifier-form-field)';
				btn.style.color = currentResolution === value 
					? 'var(--text-on-accent)' 
					: 'var(--text-normal)';
				btn.title = label;
				
				btn.onclick = () => {
					this.resolutions.set(conflict.file, value);
					this.renderConflictFiles(container);
				};
			};

			createRadioBtn('ours', '使用本地版本', '🏠');
			createRadioBtn('theirs', '使用远程版本', '☁️');
			createRadioBtn('manual', '手动解决', '✏️');
		});
	}

	async resolveAllConflicts() {
		const notice = new Notice('🔄 正在解决冲突...', 0);
		
		try {
			for (const conflict of this.conflictedFiles) {
				const resolution = this.resolutions.get(conflict.file) || this.defaultResolution;
				await this.plugin.gitManager.resolveConflict(conflict.file, resolution);
			}

			await this.plugin.gitManager.completeMerge();
			
			notice.hide();
			new Notice('✅ 冲突已解决，正在继续同步...');
			this.close();

			const hasRemote = await this.plugin.gitManager.hasRemote();
			if (hasRemote) {
				this.plugin.updateStatusBarProgress('pushing');
				try {
					await this.plugin.gitManager.push(this.plugin.settings.gitBranch);
					this.plugin.updateStatusBarProgress('success');
					new Notice('🎉 同步完成！');
				} catch (pushError: any) {
					this.plugin.updateStatusBarProgress('error');
					new Notice('❌ 推送失败: ' + SafeExec.sanitizeErrorMessage(pushError.message));
				}
			}
			
			setTimeout(() => this.plugin.updateStatusBar(), 3000);
		} catch (error: any) {
			notice.hide();
			new Notice('❌ 解决冲突失败: ' + SafeExec.sanitizeErrorMessage(error.message));
		}
	}

	onClose() {
		document.removeEventListener('keydown', this.keydownHandler);
		const { contentEl } = this;
		contentEl.empty();
	}
}

/**
 * Git 用户配置模态框 - 配置 Git 用户名和邮箱
 */
class GitUserConfigModal extends Modal {
	plugin: GitSyncPlugin;
	private userName: string = '';
	private userEmail: string = '';
	private isGlobal: boolean = true;
	private keydownHandler: (e: KeyboardEvent) => void;

	constructor(app: App, plugin: GitSyncPlugin) {
		super(app);
		this.plugin = plugin;
		
		this.keydownHandler = (e: KeyboardEvent) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				e.stopPropagation();
				this.saveConfig();
			} else if (e.key === 'Escape') {
				e.preventDefault();
				e.stopPropagation();
				this.close();
			}
		};
	}

	async onOpen() {
		const { contentEl } = this;
		contentEl.empty();

		contentEl.createEl('h2', { text: '⚙️ Git 用户配置' });
		
		const descEl = contentEl.createEl('p', {
			text: 'Git 需要配置用户名和邮箱才能进行提交操作。请填写以下信息：',
			cls: 'setting-item-description'
		});
		descEl.style.marginBottom = '20px';

		// 用户名输入
		const nameContainer = contentEl.createDiv('git-config-field');
		nameContainer.style.marginBottom = '15px';
		
		const nameLabel = nameContainer.createEl('label', { text: '用户名' });
		nameLabel.style.display = 'block';
		nameLabel.style.marginBottom = '5px';
		nameLabel.style.fontWeight = 'bold';
		
		const nameInput = nameContainer.createEl('input');
		nameInput.type = 'text';
		nameInput.placeholder = '例如: Zhang San';
		nameInput.style.width = '100%';
		nameInput.style.padding = '8px';
		nameInput.style.borderRadius = '4px';
		nameInput.style.border = '1px solid var(--background-modifier-border)';
		nameInput.style.backgroundColor = 'var(--background-modifier-form-field)';
		nameInput.style.color = 'var(--text-normal)';
		nameInput.value = this.userName;
		nameInput.oninput = () => {
			this.userName = nameInput.value;
		};

		// 邮箱输入
		const emailContainer = contentEl.createDiv('git-config-field');
		emailContainer.style.marginBottom = '15px';
		
		const emailLabel = emailContainer.createEl('label', { text: '邮箱' });
		emailLabel.style.display = 'block';
		emailLabel.style.marginBottom = '5px';
		emailLabel.style.fontWeight = 'bold';
		
		const emailInput = emailContainer.createEl('input');
		emailInput.type = 'email';
		emailInput.placeholder = '例如: your@email.com';
		emailInput.style.width = '100%';
		emailInput.style.padding = '8px';
		emailInput.style.borderRadius = '4px';
		emailInput.style.border = '1px solid var(--background-modifier-border)';
		emailInput.style.backgroundColor = 'var(--background-modifier-form-field)';
		emailInput.style.color = 'var(--text-normal)';
		emailInput.value = this.userEmail;
		emailInput.oninput = () => {
			this.userEmail = emailInput.value;
		};

		// 全局/本地配置切换
		const scopeContainer = contentEl.createDiv('git-config-scope');
		scopeContainer.style.marginBottom = '20px';
		scopeContainer.style.display = 'flex';
		scopeContainer.style.alignItems = 'center';
		scopeContainer.style.gap = '10px';
		
		const scopeCheckbox = scopeContainer.createEl('input');
		scopeCheckbox.type = 'checkbox';
		scopeCheckbox.checked = this.isGlobal;
		scopeCheckbox.id = 'git-config-global';
		scopeCheckbox.onchange = () => {
			this.isGlobal = scopeCheckbox.checked;
		};
		
		const scopeLabel = scopeContainer.createEl('label', { text: '设为全局配置（推荐）' });
		scopeLabel.setAttribute('for', 'git-config-global');
		scopeLabel.style.cursor = 'pointer';
		scopeLabel.style.fontSize = '0.9em';
		scopeLabel.style.color = 'var(--text-muted)';

		// 按钮容器
		const buttonContainer = contentEl.createDiv('button-container');
		buttonContainer.style.display = 'flex';
		buttonContainer.style.gap = '10px';
		buttonContainer.style.justifyContent = 'flex-end';

		const cancelBtn = buttonContainer.createEl('button', { text: '取消 (Esc)' });
		cancelBtn.onclick = () => {
			this.close();
		};

		const saveBtn = buttonContainer.createEl('button', { text: '保存并继续 (Enter)' });
		saveBtn.classList.add('mod-cta');
		saveBtn.onclick = () => {
			this.saveConfig();
		};
		
		// 聚焦到用户名输入框
		nameInput.focus();
		
		document.addEventListener('keydown', this.keydownHandler);
	}

	async saveConfig() {
		if (!this.userName.trim()) {
			new Notice('❌ 请输入用户名');
			return;
		}
		
		if (!this.userEmail.trim()) {
			new Notice('❌ 请输入邮箱');
			return;
		}
		
		const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
		if (!emailPattern.test(this.userEmail)) {
			new Notice('❌ 邮箱格式不正确');
			return;
		}

		try {
			await this.plugin.gitManager.setGitUserConfig(
				this.userName.trim(),
				this.userEmail.trim(),
				this.isGlobal
			);
			
			new Notice(`✅ Git 用户配置已保存: ${this.userName} <${this.userEmail}>`);
			this.close();
			
			// 继续同步流程
			this.plugin.syncNow();
		} catch (error: any) {
			new Notice('❌ ' + SafeExec.sanitizeErrorMessage(error.message || '保存失败'));
		}
	}

	onClose() {
		document.removeEventListener('keydown', this.keydownHandler);
		const { contentEl } = this;
		contentEl.empty();
	}
}

/**
 * 提交预览模态框 - 显示待提交文件列表并允许排除
 */
class CommitPreviewModal extends Modal {
	plugin: GitSyncPlugin;
	pendingChanges: Array<{ status: string; file: string; statusText: string }>;
	selectedFiles: Set<string> = new Set();
	onConfirm: (files: string[]) => void;
	onCancel: () => void;

	constructor(app: App, plugin: GitSyncPlugin, pendingChanges: Array<{ status: string; file: string; statusText: string }>, onConfirm: (files: string[]) => void, onCancel: () => void) {
		super(app);
		this.plugin = plugin;
		this.pendingChanges = pendingChanges;
		this.onConfirm = onConfirm;
		this.onCancel = onCancel;
		
		// 默认全选所有文件
		pendingChanges.forEach(change => this.selectedFiles.add(change.file));
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();

		contentEl.createEl('h2', { text: '📝 提交前预览' });
		
		// 说明文字
		const descEl = contentEl.createEl('p', { 
			text: '以下文件将被提交到 Git 仓库。取消勾选不需要提交的文件。',
			cls: 'setting-item-description'
		});
		descEl.style.marginBottom = '15px';

		// 文件列表容器
		const filesContainer = contentEl.createDiv('files-container');
		filesContainer.style.maxHeight = '300px';
		filesContainer.style.overflow = 'auto';
		filesContainer.style.border = '1px solid var(--background-modifier-border)';
		filesContainer.style.borderRadius = '5px';
		filesContainer.style.padding = '10px';
		filesContainer.style.marginBottom = '15px';

		// 全选/取消全选按钮
		const selectAllContainer = contentEl.createDiv();
		selectAllContainer.style.display = 'flex';
		selectAllContainer.style.gap = '10px';
		selectAllContainer.style.marginBottom = '10px';
		
		const selectAllBtn = selectAllContainer.createEl('button', { text: '✓ 全选' });
		selectAllBtn.onclick = () => {
			this.pendingChanges.forEach(change => this.selectedFiles.add(change.file));
			this.refreshFileList(filesContainer);
		};
		
		const deselectAllBtn = selectAllContainer.createEl('button', { text: '✗ 取消全选' });
		deselectAllBtn.onclick = () => {
			this.selectedFiles.clear();
			this.refreshFileList(filesContainer);
		};

		// 渲染文件列表
		this.renderFileList(filesContainer);

		// 统计信息
		const statsDiv = contentEl.createDiv('stats-container');
		statsDiv.style.marginBottom = '15px';
		statsDiv.style.fontSize = '0.9em';
		statsDiv.style.color = 'var(--text-muted)';
		this.updateStats(statsDiv);

		// 按钮容器
		const buttonContainer = contentEl.createDiv('button-container');
		buttonContainer.style.display = 'flex';
		buttonContainer.style.gap = '10px';
		buttonContainer.style.justifyContent = 'flex-end';

		// 取消按钮
		const cancelBtn = buttonContainer.createEl('button', { text: '取消' });
		cancelBtn.onclick = () => {
			this.onCancel();
			this.close();
		};

		// 确认提交按钮
		const confirmBtn = buttonContainer.createEl('button', { text: `提交 (${this.selectedFiles.size} 个文件)` });
		confirmBtn.classList.add('mod-cta');
		confirmBtn.onclick = () => {
			if (this.selectedFiles.size === 0) {
				new Notice('❌ 请至少选择一个文件');
				return;
			}
			this.onConfirm(Array.from(this.selectedFiles));
			this.close();
		};
	}

	renderFileList(container: HTMLElement) {
		container.empty();
		
		if (this.pendingChanges.length === 0) {
			container.createEl('p', { text: '没有待提交的文件', cls: 'setting-item-description' });
			return;
		}

		this.pendingChanges.forEach(change => {
			const fileRow = container.createDiv('file-row');
			fileRow.style.display = 'flex';
			fileRow.style.alignItems = 'center';
			fileRow.style.gap = '10px';
			fileRow.style.padding = '5px 0';
			fileRow.style.borderBottom = '1px solid var(--background-modifier-border-hover)';

			// 复选框
			const checkbox = fileRow.createEl('input');
			checkbox.type = 'checkbox';
			checkbox.checked = this.selectedFiles.has(change.file);
			checkbox.onchange = () => {
				if (checkbox.checked) {
					this.selectedFiles.add(change.file);
				} else {
					this.selectedFiles.delete(change.file);
				}
				this.updateStats(container.parentElement?.querySelector('.stats-container') as HTMLElement);
				// 更新确认按钮文本
				const confirmBtn = container.parentElement?.querySelector('.mod-cta') as HTMLButtonElement;
				if (confirmBtn) {
					confirmBtn.textContent = `提交 (${this.selectedFiles.size} 个文件)`;
				}
			};

			// 状态标签
			const statusSpan = fileRow.createSpan('file-status');
			statusSpan.textContent = change.statusText;
			statusSpan.style.fontSize = '11px';
			statusSpan.style.padding = '2px 6px';
			statusSpan.style.borderRadius = '3px';
			statusSpan.style.minWidth = '50px';
			statusSpan.style.textAlign = 'center';
			
			// 根据状态设置颜色
			if (change.statusText === '新增') {
				statusSpan.style.backgroundColor = 'var(--background-modifier-success)';
				statusSpan.style.color = 'var(--text-on-accent)';
			} else if (change.statusText === '修改') {
				statusSpan.style.backgroundColor = 'var(--background-modifier-warning)';
				statusSpan.style.color = 'var(--text-on-accent)';
			} else if (change.statusText === '删除') {
				statusSpan.style.backgroundColor = 'var(--background-modifier-error)';
				statusSpan.style.color = 'var(--text-on-accent)';
			} else {
				statusSpan.style.backgroundColor = 'var(--background-modifier-form-field)';
			}

			// 文件名
			const fileSpan = fileRow.createSpan('file-name');
			fileSpan.textContent = change.file;
			fileSpan.style.flex = '1';
			fileSpan.style.fontSize = '0.9em';
			fileSpan.style.wordBreak = 'break-all';
		});
	}

	refreshFileList(container: HTMLElement) {
		this.renderFileList(container);
		this.updateStats(container.parentElement?.querySelector('.stats-container') as HTMLElement);
		// 更新确认按钮
		const confirmBtn = container.parentElement?.querySelector('.mod-cta') as HTMLButtonElement;
		if (confirmBtn) {
			confirmBtn.textContent = `提交 (${this.selectedFiles.size} 个文件)`;
		}
	}

	updateStats(container: HTMLElement) {
		if (!container) return;
		
		const total = this.pendingChanges.length;
		const selected = this.selectedFiles.size;
		
		const added = this.pendingChanges.filter(c => c.statusText === '新增' && this.selectedFiles.has(c.file)).length;
		const modified = this.pendingChanges.filter(c => c.statusText === '修改' && this.selectedFiles.has(c.file)).length;
		const deleted = this.pendingChanges.filter(c => c.statusText === '删除' && this.selectedFiles.has(c.file)).length;
		
		container.textContent = `共 ${total} 个文件，已选择 ${selected} 个（新增 ${added}，修改 ${modified}，删除 ${deleted}）`;
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}

/**
 * 诊断模态框 - 显示拉取失败的详细诊断信息
 */
class DiagnosisModal extends Modal {
	plugin: GitSyncPlugin;
	diagnosis: { cause: string; solution: string; canAutoFix: boolean };
	originalError: string;

	constructor(app: App, plugin: GitSyncPlugin, diagnosis: { cause: string; solution: string; canAutoFix: boolean }, originalError: string) {
		super(app);
		this.plugin = plugin;
		this.diagnosis = diagnosis;
		this.originalError = originalError;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();

		contentEl.createEl('h2', { text: '🔍 拉取失败诊断' });

		// 错误原因
		const causeDiv = contentEl.createDiv('diagnosis-cause');
		causeDiv.style.padding = '10px';
		causeDiv.style.marginBottom = '15px';
		causeDiv.style.backgroundColor = 'var(--background-modifier-error)';
		causeDiv.style.borderRadius = '5px';
		causeDiv.style.color = 'var(--text-on-accent)';
		
		causeDiv.createEl('h3', { text: '❌ 错误原因', cls: 'setting-item-heading' });
		causeDiv.createEl('p', { text: this.diagnosis.cause });

		// 解决方案
		const solutionDiv = contentEl.createDiv('diagnosis-solution');
		solutionDiv.style.padding = '10px';
		solutionDiv.style.marginBottom = '15px';
		solutionDiv.style.backgroundColor = 'var(--background-secondary)';
		solutionDiv.style.borderRadius = '5px';
		solutionDiv.style.borderLeft = '3px solid var(--interactive-accent)';

		solutionDiv.createEl('h3', { text: '💡 解决方案', cls: 'setting-item-heading' });
		const solutionContent = solutionDiv.createDiv();
		solutionContent.style.whiteSpace = 'pre-wrap';
		solutionContent.style.fontSize = '0.9em';
		solutionContent.style.lineHeight = '1.6';
		solutionContent.textContent = this.diagnosis.solution;

		// 原始错误信息（可折叠）
		contentEl.createEl('h4', { text: '📋 原始错误信息', cls: 'setting-item-heading' });
		const errorDiv = contentEl.createDiv('original-error');
		errorDiv.style.padding = '10px';
		errorDiv.style.backgroundColor = 'var(--background-modifier-form-field)';
		errorDiv.style.borderRadius = '5px';
		errorDiv.style.fontFamily = 'monospace';
		errorDiv.style.fontSize = '0.8em';
		errorDiv.style.maxHeight = '150px';
		errorDiv.style.overflow = 'auto';
		errorDiv.style.whiteSpace = 'pre-wrap';
		errorDiv.style.wordBreak = 'break-all';
		errorDiv.textContent = this.originalError || '无详细错误信息';

		// 操作按钮
		const buttonContainer = contentEl.createDiv('button-container');
		buttonContainer.style.display = 'flex';
		buttonContainer.style.gap = '10px';
		buttonContainer.style.marginTop = '20px';
		buttonContainer.style.justifyContent = 'flex-end';

		// 自动修复按钮（如果可用）
		if (this.diagnosis.canAutoFix) {
			const autoFixBtn = buttonContainer.createEl('button', { text: '🔧 自动修复' });
			autoFixBtn.classList.add('mod-cta');
			autoFixBtn.onclick = async () => {
				autoFixBtn.disabled = true;
				autoFixBtn.textContent = '修复中...';
				
				const result = await this.plugin.authManager.autoFix(
					this.plugin.settings.gitRemoteUrl,
					this.plugin.settings.gitBranch,
					this.originalError
				);
				
				if (result.success) {
					new Notice(result.message, 5000);
					this.close();
				} else {
					new Notice(result.message);
					autoFixBtn.disabled = false;
					autoFixBtn.textContent = '🔧 自动修复';
				}
			};
		}

		// 复制错误按钮
		const copyBtn = buttonContainer.createEl('button', { text: '📋 复制错误' });
		copyBtn.onclick = () => {
			const textToCopy = `错误: ${this.diagnosis.cause}\n\n解决方案:\n${this.diagnosis.solution}\n\n原始错误:\n${this.originalError}`;
			navigator.clipboard.writeText(textToCopy);
			new Notice('✅ 已复制到剪贴板');
		};

		// 关闭按钮
		const closeBtn = buttonContainer.createEl('button', { text: '关闭' });
		closeBtn.onclick = () => this.close();
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}
