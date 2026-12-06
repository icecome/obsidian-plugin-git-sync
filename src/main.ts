import {
	Notice,
	Plugin,
	Platform,
	TFile,
	addIcon,
	setIcon,
} from 'obsidian';
import * as path from 'path';
import { GitSyncSettings, DEFAULT_SETTINGS } from './settings';
import { GitSyncSettingTab } from './settingsTab';
import { GitManager, PendingChange } from './gitManager';
import { AuthManager } from './authManager';
import { SafeExec, CancelToken, CancelledError, ProgressInfo } from './safeExec';
import { OperationLog, LogEntry } from './logger';
import { setLocale, detectLocale, t } from './i18n';
import { GitSyncStatusView, GIT_SYNC_VIEW_TYPE } from './statusView';
import {
	SyncModal,
	CommitPreviewModal,
	ConflictResolveModal,
	GitUserConfigModal,
	DiagnosisModal,
	HistoryModal,
	WizardModal,
	openFileHistory,
} from './modals';

const GIT_SYNC_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <circle cx="6" cy="6" r="2"/>
  <circle cx="18" cy="6" r="2"/>
  <circle cx="12" cy="18" r="2"/>
  <path d="M6 8v2a2 2 0 0 0 2 2h2l2 2"/>
  <path d="M18 8v2a2 2 0 0 1-2 2h-2l-2 2"/>
</svg>`;

const HTTPS_TOKEN_SECRET_ID = 'git-sync-https-token';
const MAX_SYNC_RETRIES = 2;

/** 运行期状态：不持久化，仅用于状态栏与面板展示 */
class RuntimeState {
	lastSyncAt: number | null = null;
	lastSyncResult: 'success' | 'failure' | 'cancelled' | null = null;
	lastError: string | null = null;
	ahead = 0;
	behind = 0;
	hasUpstream = false;

	markSuccess(): void {
		this.lastSyncAt = Date.now();
		this.lastSyncResult = 'success';
		this.lastError = null;
	}

	markFailure(message: string): void {
		this.lastSyncAt = Date.now();
		this.lastSyncResult = 'failure';
		this.lastError = message;
	}

	markCancelled(): void {
		this.lastSyncAt = Date.now();
		this.lastSyncResult = 'cancelled';
	}
}

export default class GitSyncPlugin extends Plugin {
	settings: GitSyncSettings;
	gitManager: GitManager;
	authManager: AuthManager;
	logger: OperationLog;

	statusBarItem: HTMLElement | null = null;
	autoPushInterval: number | null = null;
	autoCommitTimer: number | null = null;
	statusUpdateTimer: number | null = null;

	runtimeState: RuntimeState = new RuntimeState();
	private syncToken: CancelToken | null = null;
	private syncQueue: Promise<void> = Promise.resolve();
	private _isSyncing = false;
	private settingsTab: GitSyncSettingTab | null = null;

	get isSyncing(): boolean {
		return this._isSyncing;
	}

	async onload(): Promise<void> {
		await this.loadSettings();
		this.applyLocale();

		this.logger = new OperationLog(this.manifest.dir ?? this.app.vault.configDir);

		const repoPath = this.getSecureRepoPath();
		this.gitManager = new GitManager(repoPath);
		this.authManager = new AuthManager(repoPath);
		this.gitManager.setEnvProvider(() => this.authManager.buildGitEnv());
		await this.applyAuthSettings();

		addIcon('git-sync', GIT_SYNC_ICON);

		if (Platform.isDesktop) {
			this.statusBarItem = this.addStatusBarItem();
			void this.updateStatusBar();
		}

		const debouncedStatus = () => this.debouncedUpdateStatusBar();
		this.registerEvent(this.app.vault.on('create', debouncedStatus));
		this.registerEvent(this.app.vault.on('modify', debouncedStatus));
		this.registerEvent(this.app.vault.on('delete', debouncedStatus));
		this.registerEvent(this.app.vault.on('rename', debouncedStatus));

		this.registerView(GIT_SYNC_VIEW_TYPE, leaf => new GitSyncStatusView(leaf, this));

		// Ribbon 图标沿用旧版的弹窗入口：点空白处即可关闭，比侧边栏更轻
		this.addRibbonIcon('git-sync', t('command.openSyncModal'), () => {
			new SyncModal(this.app, this).open();
		});

		this.registerCommands();
		this.registerFileMenu();

		this.settingsTab = new GitSyncSettingTab(this.app, this);
		this.addSettingTab(this.settingsTab);

		this.startAutoPush();
		this.startAutoCommitWatcher();
		void this.checkPendingConflicts();
		void this.refreshTrackingState();
	}

	onunload(): void {
		this.stopAutoPush();
		this.stopAutoCommitWatcher();
		if (this.statusUpdateTimer !== null) {
			window.clearTimeout(this.statusUpdateTimer);
			this.statusUpdateTimer = null;
		}
		this.syncToken?.cancel();
	}

	private registerCommands(): void {
		this.addCommand({
			id: 'git-sync-now',
			name: t('command.syncNow'),
			callback: () => void this.syncNow(),
		});
		this.addCommand({
			id: 'git-pull',
			name: t('command.pull'),
			callback: () => void this.pullChanges(),
		});
		this.addCommand({
			id: 'git-push',
			name: t('command.push'),
			callback: () => void this.pushChanges(),
		});
		this.addCommand({
			id: 'git-status',
			name: t('command.status'),
			callback: () => void this.showStatus(),
		});
		this.addCommand({
			id: 'git-init',
			name: t('command.init'),
			callback: () => void this.initRepository(),
		});
		this.addCommand({
			id: 'git-sync-open-modal',
			name: t('command.openSyncModal'),
			callback: () => new SyncModal(this.app, this).open(),
		});
		this.addCommand({
			id: 'git-sync-open-panel',
			name: t('command.openPanel'),
			callback: () => void this.activatePanel(),
		});
		this.addCommand({
			id: 'git-sync-history',
			name: t('command.history'),
			callback: () => new HistoryModal(this.app, this).open(),
		});
		this.addCommand({
			id: 'git-sync-cancel',
			name: t('command.cancelSync'),
			callback: () => this.cancelCurrentSync(),
		});
		this.addCommand({
			id: 'git-sync-export-diagnostics',
			name: t('command.exportDiagnostics'),
			callback: () => void this.exportDiagnostics(),
		});
		this.addCommand({
			id: 'git-sync-wizard',
			name: t('command.setupWizard'),
			callback: () => new WizardModal(this.app, this).open(),
		});
	}

	private registerFileMenu(): void {
		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (!(file instanceof TFile)) return;
				menu.addItem(item => {
					item.setTitle(t('view.fileHistory'))
						.setIcon('history')
						.onClick(() => openFileHistory(this.app, this, file));
				});
			})
		);
	}

	// ---------- 设置 ----------

	async loadSettings(): Promise<void> {
		const data = (await this.loadData()) as Partial<GitSyncSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
		this.migrateSettings();
	}

	/**
	 * 兼容旧配置：autoSync 语义为「定时自动同步（提交 + 推送）」
	 */
	private migrateSettings(): void {
		if (this.settings.autoSync && !this.settings.autoPush) {
			this.settings.autoPush = true;
		}
		if (this.settings.autoPush) {
			this.settings.autoSync = true;
		}
		if (!this.settings.gitBranch) this.settings.gitBranch = 'main';
		if (!this.settings.pullStrategy) this.settings.pullStrategy = 'merge';
	}

	async saveSettings(): Promise<void> {
		this.settings.autoSync = this.settings.autoPush;
		await this.saveData(this.settings);
	}

	applyLocale(): void {
		if (this.settings.language === 'auto') {
			setLocale(detectLocale(window.localStorage.getItem('language')));
		} else {
			setLocale(this.settings.language);
		}
	}

	/**
	 * 把认证设置同步到 AuthManager（SSH 密钥路径 / HTTPS 凭据）
	 */
	async applyAuthSettings(): Promise<void> {
		if (this.settings.authMethod === 'ssh' && this.settings.sshKeyName) {
			this.authManager.setSshKeyPath(this.getSshKeyPath(this.settings.sshKeyName));
		} else {
			this.authManager.setSshKeyPath(null);
		}

		if (this.settings.authMethod === 'https' || this.settings.authMethod === 'token') {
			const token = this.getStoredToken();
			this.authManager.setHttpsCredential(
				token ? { username: this.settings.httpsUsername, token } : null
			);
			if (token) {
				const host = this.authManager.extractHostFromUrl(this.settings.gitRemoteUrl);
				try {
					await this.authManager.approveHttpsCredential(host, this.settings.httpsUsername, token);
				} catch {
					// 凭据写入失败不阻断加载，用户可在测试连接时看到错误
				}
			}
		} else {
			this.authManager.setHttpsCredential(null);
		}
	}

	private getSshKeyPath(keyName: string): string | null {
		if (!keyName) return null;
		const home = Platform.isWin ? process.env.USERPROFILE : process.env.HOME;
		if (!home) return null;
		return path.join(home, '.ssh', keyName);
	}

	// ---------- HTTPS 令牌（SecretStorage） ----------

	private get secretStorage(): { getSecret(id: string): string | null; setSecret(id: string, value: string): void } | null {
		const storage = (this.app as unknown as { secretStorage?: { getSecret(id: string): string | null; setSecret(id: string, value: string): void } }).secretStorage;
		return storage ?? null;
	}

	getStoredToken(): string {
		try {
			return this.secretStorage?.getSecret(HTTPS_TOKEN_SECRET_ID) ?? '';
		} catch {
			return '';
		}
	}

	setStoredToken(token: string): void {
		try {
			this.secretStorage?.setSecret(HTTPS_TOKEN_SECRET_ID, token);
		} catch {
			// SecretStorage 不可用时退化为不保存，避免明文落盘
		}
	}

	// ---------- 仓库路径 ----------

	private validateRepoPath(userPath: string, basePath: string): string {
		if (!userPath || userPath.trim() === '') return basePath;

		const normalized = path.normalize(userPath);
		if (normalized.includes('..')) throw new Error(t('error.pathTraversal'));

		const resolved = path.resolve(basePath, normalized);
		const resolvedBase = path.resolve(basePath);
		if (!resolved.startsWith(resolvedBase + path.sep) && resolved !== resolvedBase) {
			throw new Error(t('error.pathOutsideVault'));
		}
		return resolved;
	}

	private getSecureRepoPath(): string {
		const adapter = this.app.vault.adapter as unknown as { getBasePath?: () => string; basePath?: string };
		const basePath = adapter.getBasePath ? adapter.getBasePath() : adapter.basePath ?? '';
		try {
			return this.validateRepoPath(this.settings.repoRootPath, basePath);
		} catch (error: unknown) {
			const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
			new Notice(message);
			return basePath;
		}
	}

	reinitializeGitManager(): void {
		const repoPath = this.getSecureRepoPath();
		this.gitManager = new GitManager(repoPath);
		this.authManager = new AuthManager(repoPath);
		this.gitManager.setEnvProvider(() => this.authManager.buildGitEnv());
		void this.applyAuthSettings();
		void this.updateStatusBar();
	}

	// ---------- 状态栏 ----------

	private debouncedUpdateStatusBar(): void {
		if (this.statusUpdateTimer !== null) window.clearTimeout(this.statusUpdateTimer);
		this.statusUpdateTimer = window.setTimeout(() => {
			void this.updateStatusBar();
			this.statusUpdateTimer = null;
		}, 500);
	}

	async updateStatusBar(): Promise<void> {
		if (!this.statusBarItem) return;
		if (!this.settings.showStatusBar) {
			this.statusBarItem.style.display = 'none';
			return;
		}
		this.statusBarItem.style.display = 'block';

		try {
			const status = await this.gitManager.getStatus();
			if (!status.isRepo) {
				this.setStatusBarText(t('status.init'), t('status.initTooltip'), () => void this.initRepository());
				return;
			}

			const stats = status.hasChanges ? await this.gitManager.getChangeStats() : null;
			const parts: string[] = [`${status.currentBranch || t('common.unknown')}`];
			if (stats) {
				const detail: string[] = [];
				if (stats.added > 0) detail.push(`+${stats.added}`);
				if (stats.modified > 0) detail.push(`~${stats.modified}`);
				if (stats.deleted > 0) detail.push(`-${stats.deleted}`);
				if (stats.renamed > 0) detail.push(`R${stats.renamed}`);
				if (detail.length > 0) parts.push(`[${detail.join(' ')}]`);
			}
			if (this.runtimeState.hasUpstream) {
				parts.push(`${this.runtimeState.ahead}/${this.runtimeState.behind}`);
			}
			if (!status.hasRemote) parts.push(t('status.remoteMissingShort'));
			if (this.runtimeState.lastSyncResult === 'failure') parts.push(t('status.failed'));

			const tooltipLines = [
				t('status.branch', { branch: status.currentBranch || t('common.unknown') }),
				status.hasChanges && stats
					? t('status.changes', { added: stats.added, modified: stats.modified, deleted: stats.deleted })
					: t('status.noChanges'),
				status.hasRemote ? t('status.remote', { url: status.remoteUrl }) : t('status.remoteMissing'),
				this.runtimeState.hasUpstream
					? t('status.aheadBehind', { ahead: this.runtimeState.ahead, behind: this.runtimeState.behind })
					: '',
				this.runtimeState.lastSyncAt
					? t('status.lastSync', {
							time: new Date(this.runtimeState.lastSyncAt).toLocaleString(),
							result: this.runtimeState.lastSyncResult ?? '',
						})
					: t('status.lastSyncNever'),
				this.runtimeState.lastError ? `${t('view.errorTitle')}: ${this.runtimeState.lastError}` : '',
				t('status.clickToSync'),
			].filter(Boolean);

			this.setStatusBarText(parts.join(' '), tooltipLines.join('\n'), () => void this.syncNow());
		} catch (error: unknown) {
			const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
			this.setStatusBarText(t('status.syncError'), message, () => void this.syncNow());
		}
	}

	private setStatusBarText(text: string, tooltip: string, onClick: () => void): void {
		if (!this.statusBarItem) return;
		this.statusBarItem.empty();
		const icon = this.statusBarItem.createSpan({ cls: 'git-sync-icon' });
		setIcon(icon, 'git-sync');
		icon.style.marginRight = '4px';
		const label = this.statusBarItem.createSpan({ text, cls: 'git-sync-text' });
		label.style.fontFamily = 'var(--font-monospace)';
		label.style.fontSize = '12px';
		this.statusBarItem.setAttribute('aria-label', tooltip);
		this.statusBarItem.onclick = onClick;
	}

	updateStatusBarProgress(state: string, progress?: ProgressInfo): void {
		if (!this.statusBarItem) return;
		const names: Record<string, string> = {
			syncing: t('status.syncing'),
			pulling: t('status.pulling'),
			pushing: t('status.pushing'),
			committing: t('status.committing'),
			success: t('status.success'),
			failed: t('status.failed'),
			cancelled: t('status.cancelled'),
		};
		const name = names[state] ?? state;
		const text =
			progress && progress.total > 0
				? t('status.progress', {
						name,
						percent: progress.percent,
						current: progress.current,
						total: progress.total,
					})
				: name;
		this.setStatusBarText(text, text, () => void this.syncNow());
	}

	// ---------- 同步锁 / 队列 ----------

	/**
	 * 串行执行同步任务：排队而非丢弃，且任何异常/取消都会释放锁。
	 * handleErrors=false 时把异常抛回调用方（自动同步需要自行决定重试策略）。
	 */
	private enqueue<T>(task: () => Promise<T>, handleErrors = true): Promise<T | null> {
		if (this._isSyncing) {
			new Notice(t('notice.syncQueued'));
		}
		const run = this.syncQueue.then(async () => {
			this._isSyncing = true;
			this.syncToken = new CancelToken();
			try {
				return await task();
			} finally {
				this._isSyncing = false;
				this.syncToken = null;
			}
		});
		// 保证队列本身不会因异常中断
		this.syncQueue = run.then(
			() => undefined,
			() => undefined
		);
		if (!handleErrors) {
			return run.then(value => value);
		}
		return run.catch(error => {
			void this.handleFailure(error);
			return null;
		});
	}

	cancelCurrentSync(): void {
		if (!this.syncToken) {
			new Notice(t('notice.syncBusy'));
			return;
		}
		this.syncToken.cancel();
	}

	private isCancelled(error: unknown): boolean {
		return error instanceof CancelledError || (error instanceof Error && error.name === 'CancelledError');
	}

	// ---------- 同步流程 ----------

	async syncNow(): Promise<void> {
		await this.enqueue(async () => {
			this.updateStatusBarProgress('syncing');
			const notice = new Notice(t('notice.syncStart'), 0);
			const started = Date.now();

			try {
				const gitStatus = await this.gitManager.isGitInstalled();
				if (!gitStatus.installed) {
					new Notice(t('notice.gitMissing', { message: gitStatus.message }), 10000);
					throw new Error(gitStatus.message);
				}

				if (!(await this.gitManager.isGitRepository())) {
					new Notice(t('notice.notRepo'));
					throw new Error(t('error.notRepo'));
				}

				const userConfig = await this.gitManager.checkGitUserConfig();
				if (!userConfig.configured) {
					notice.hide();
					this.runtimeState.markFailure(t('error.noUserConfig'));
					new GitUserConfigModal(this.app, this, () => void this.syncNow()).open();
					return;
				}

				const special = await this.gitManager.getGitSpecialState();
				if (special.message) {
					notice.hide();
					new Notice(special.message, 8000);
					this.runtimeState.markFailure(special.message);
					void this.updateStatusBar();
					return;
				}

				const pending = await this.gitManager.getPendingChanges();
				if (pending.length > 0) {
					const committed = await this.previewAndCommit(pending, notice);
					if (!committed) return;
				}

				await this.continueSync(notice);
				this.logger.add('sync', 'success', 'completed', Date.now() - started);
			} catch (error: unknown) {
				notice.hide();
				if (this.isCancelled(error)) {
					this.runtimeState.markCancelled();
					new Notice(t('notice.syncCancelled'));
					this.logger.add('sync', 'cancelled');
					void this.updateStatusBar();
					return;
				}
				await this.handleFailure(error);
			} finally {
				notice.hide();
				void this.updateStatusBar();
				void this.refreshStatusView();
			}
		});
	}

	/**
	 * 提交预览。返回 true 表示已提交可继续同步；false 表示用户取消。
	 * 关键修复：模态框无论以何种方式关闭，都会 resolve，不再悬挂锁。
	 */
	private previewAndCommit(pending: PendingChange[], notice: Notice): Promise<boolean> {
		void this.warnLargeFiles();

		return new Promise<boolean>(resolve => {
			let settled = false;
			const finish = (value: boolean) => {
				if (settled) return;
				settled = true;
				resolve(value);
			};

			const modal = new CommitPreviewModal(
				this.app,
				this,
				pending,
				async (files, selected) => {
					try {
						await this.gitManager.resetStaged();
						await this.gitManager.addFiles(files, selected);
						const message = this.buildCommitMessage();
						await this.gitManager.commit(message);
						new Notice(t('notice.committed', { count: files.length }));
						finish(true);
					} catch (error: unknown) {
						finish(false);
						void this.handleFailure(error);
					}
				},
				() => {
					notice.hide();
					new Notice(t('notice.syncCancelled'));
					finish(false);
				}
			);
			modal.open();
		});
	}

	/** 同步前对大文件给出 LFS 提示（不阻断流程） */
	private async warnLargeFiles(): Promise<void> {
		try {
			const threshold = Math.max(1, this.settings.largeFileThresholdMB) * 1024 * 1024;
			const large = await this.gitManager.findLargeFiles(threshold);
			if (large.length === 0) return;
			new Notice(
				t("notice.largeFiles", {
					count: large.length,
					size: `${this.settings.largeFileThresholdMB} MB`,
				}),
				8000
			);
		} catch {
			// 大文件检测失败不影响同步
		}
	}

	private buildCommitMessage(): string {
		return this.settings.commitMessageTemplate.replace('{{date}}', new Date().toLocaleString());
	}

	async continueSync(notice: Notice): Promise<void> {
		try {
			const hasRemote = await this.gitManager.hasRemote();
			if (!hasRemote) {
				if (this.settings.gitRemoteUrl) {
					await this.gitManager.addRemote(this.settings.gitRemoteUrl);
					await this.gitManager.setUpstream(this.settings.gitBranch);
					new Notice(t('notice.remoteConfigured'));
				} else {
					this.runtimeState.markSuccess();
					new Notice(t('notice.manualOnlyLocal'));
					return;
				}
			} else {
				if (this.settings.pullBeforePush) {
					this.updateStatusBarProgress('pulling');
					await this.gitManager.pull(this.settings.gitBranch, this.settings.pullStrategy, {
						onProgress: progress => this.updateStatusBarProgress('pulling', progress),
						token: this.syncToken ?? undefined,
					});

					if (await this.gitManager.hasConflicts()) {
						notice.hide();
						await this.handleMergeConflicts();
						return;
					}
					new Notice(t('notice.pulled'));
				}

				this.updateStatusBarProgress('pushing');
				await this.gitManager.push(this.settings.gitBranch, {
					onProgress: progress => this.updateStatusBarProgress('pushing', progress),
					token: this.syncToken ?? undefined,
				});
				new Notice(t('notice.pushed'));
			}

			this.runtimeState.markSuccess();
			this.updateStatusBarProgress('success');
			new Notice(t('notice.syncDone'));
			await this.refreshTrackingState();
		} catch (error: unknown) {
			if (this.isCancelled(error)) {
				this.runtimeState.markCancelled();
				new Notice(t('notice.syncCancelled'));
				return;
			}
			throw error;
		} finally {
			notice.hide();
		}
	}

	async pullChanges(): Promise<void> {
		await this.enqueue(async () => {
			this.updateStatusBarProgress('pulling');
			const notice = new Notice(t('status.pulling'), 0);
			const started = Date.now();

			try {
				if (!(await this.gitManager.hasRemote())) {
					new Notice(t('notice.noRemote'));
					return;
				}

				await this.gitManager.pull(this.settings.gitBranch, this.settings.pullStrategy, {
					onProgress: progress => this.updateStatusBarProgress('pulling', progress),
					token: this.syncToken ?? undefined,
				});

				if (await this.gitManager.hasConflicts()) {
					notice.hide();
					await this.handleMergeConflicts();
					return;
				}

				this.runtimeState.markSuccess();
				this.updateStatusBarProgress('success');
				new Notice(t('notice.pulled'));
				this.logger.add('pull', 'success', undefined, Date.now() - started);
			} catch (error: unknown) {
				notice.hide();
				if (this.isCancelled(error)) {
					this.runtimeState.markCancelled();
					new Notice(t('notice.syncCancelled'));
					return;
				}
				await this.handleFailure(error);
			} finally {
				notice.hide();
				void this.updateStatusBar();
				await this.refreshTrackingState();
				void this.refreshStatusView();
			}
		});
	}

	async pushChanges(): Promise<void> {
		await this.enqueue(async () => {
			this.updateStatusBarProgress('pushing');
			const notice = new Notice(t('status.pushing'), 0);
			const started = Date.now();

			try {
				if (!(await this.gitManager.hasRemote())) {
					new Notice(t('notice.noRemote'));
					return;
				}

				const pending = await this.gitManager.getPendingChanges();
				if (pending.length > 0) {
					const committed = await this.previewAndCommit(pending, notice);
					if (!committed) return;
				}

				await this.gitManager.push(this.settings.gitBranch, {
					onProgress: progress => this.updateStatusBarProgress('pushing', progress),
					token: this.syncToken ?? undefined,
				});

				this.runtimeState.markSuccess();
				this.updateStatusBarProgress('success');
				new Notice(t('notice.pushed'));
				this.logger.add('push', 'success', undefined, Date.now() - started);
			} catch (error: unknown) {
				notice.hide();
				if (this.isCancelled(error)) {
					this.runtimeState.markCancelled();
					new Notice(t('notice.syncCancelled'));
					return;
				}
				await this.handleFailure(error);
			} finally {
				notice.hide();
				void this.updateStatusBar();
				await this.refreshTrackingState();
				void this.refreshStatusView();
			}
		});
	}

	// ---------- 冲突 ----------

	async checkPendingConflicts(): Promise<void> {
		try {
			if (!(await this.gitManager.isGitRepository())) return;
			if (!(await this.gitManager.isInMergeState())) return;

			const conflicts = await this.gitManager.getConflictedFiles();
			if (conflicts.length === 0) return;

			new Notice(t('notice.conflictDetectedOnLoad', { count: conflicts.length }), 8000);
			window.setTimeout(() => new ConflictResolveModal(this.app, this, conflicts).open(), 800);
		} catch (error: unknown) {
			this.logger.add('conflict-check', 'failure', String(error));
		}
	}

	async handleMergeConflicts(): Promise<void> {
		const conflicts = await this.gitManager.getConflictedFiles();
		if (conflicts.length === 0) {
			new Notice(t('notice.conflictStateWithoutFiles'));
			void this.updateStatusBar();
			return;
		}
		new Notice(t('notice.conflictFound', { count: conflicts.length }), 8000);
		new ConflictResolveModal(this.app, this, conflicts).open();
	}

	// ---------- 失败处理 ----------

	private async handleFailure(error: unknown): Promise<void> {
		// 优先使用 git 原始输出做诊断；界面提示用本地化文案
		const rawOutput = (error as { rawMessage?: string } | null)?.rawMessage;
		const raw = rawOutput ?? (error instanceof Error ? error.message : String(error));
		const message = this.localizeError(error instanceof Error ? error.message : String(error));

		this.runtimeState.markFailure(message);
		this.updateStatusBarProgress('failed');
		new Notice(message, 8000);
		this.logger.add('sync', 'failure', message);

		if (this.settings.notifyOnFailure) {
			this.sendSystemNotification(message);
		}

		try {
			const diagnosis = await this.authManager.diagnoseFailure(
				this.settings.gitRemoteUrl,
				this.settings.gitBranch,
				raw
			);
			new DiagnosisModal(this.app, this, diagnosis, message).open();
		} catch {
			// 诊断失败不覆盖原始错误
		}

		window.setTimeout(() => {
			void this.updateStatusBar();
		}, 3000);
	}

	/** 把底层英文错误映射为界面语言 */
	private localizeError(raw: string): string {
		if (!raw) return t('error.unknown');
		if (raw === 'timeout') return t('error.timeout');
		if (/not found$/.test(raw)) return t('error.gitNotInstalled');
		const keys = [
			'error.invalidUrl',
			'error.invalidBranch',
			'error.invalidCommit',
			'error.notRepo',
			'error.authFailed',
			'error.repoNotFound',
			'error.network',
			'error.localChanges',
			'error.mergeConflict',
			'error.pushRejected',
			'error.detachedHead',
			'error.permission',
			'error.noUserConfig',
			'error.nothingToCommit',
		];
		for (const key of keys) {
			const localized = t(key);
			if (raw === localized) return raw;
		}
		return SafeExec.sanitizeErrorMessage(raw);
	}

	private sendSystemNotification(message: string): void {
		try {
			const NotificationCtor = (window as unknown as { Notification?: typeof Notification }).Notification;
			if (NotificationCtor && NotificationCtor.permission === 'granted') {
				new NotificationCtor(t('plugin.name'), { body: message });
			}
		} catch {
			// 系统通知不可用时静默降级为 Notice
		}
	}

	// ---------- 自动同步 ----------

	startAutoPush(): void {
		this.stopAutoPush();
		if (!this.settings.autoPush) return;

		const intervalMs = Math.max(1, this.settings.autoSyncInterval) * 60 * 1000;
		this.autoPushInterval = window.setInterval(() => {
			void this.runAutoPush();
		}, intervalMs);
		this.registerInterval(this.autoPushInterval);
	}

	stopAutoPush(): void {
		if (this.autoPushInterval !== null) {
			window.clearInterval(this.autoPushInterval);
			this.autoPushInterval = null;
		}
	}

	/**
	 * 无人值守路径：不弹交互式模态框，直接提交后推送，失败自动退避重试
	 */
	private async runAutoPush(): Promise<void> {
		if (this._isSyncing) {
			this.logger.add("auto-sync", "cancelled", "skipped: another task is running");
			return;
		}

		for (let attempt = 0; attempt <= MAX_SYNC_RETRIES; attempt++) {
			try {
				await this.autoCommitAndPush();
				return;
			} catch (error: unknown) {
				if (attempt === MAX_SYNC_RETRIES) {
					const message = error instanceof Error ? error.message : String(error);
					new Notice(t('notice.autoSyncFailed', { message }), 8000);
					this.logger.add('auto-sync', 'failure', message);
					this.runtimeState.markFailure(message);
					if (this.settings.notifyOnFailure) this.sendSystemNotification(message);
					void this.updateStatusBar();
					return;
				}
				// 指数退避后重试；期间在状态栏给出可见反馈
				const next = attempt + 1;
				this.logger.add('auto-sync', 'cancelled', `retry ${next}/${MAX_SYNC_RETRIES}`);
				this.updateStatusBarProgress('syncing', {
					percent: 0,
					current: next,
					total: MAX_SYNC_RETRIES,
					speed: '',
				});
				await new Promise(resolve => window.setTimeout(resolve, 2000 * Math.pow(2, attempt)));
			}
		}
	}

	private async autoCommitAndPush(): Promise<void> {
		await this.enqueue(async () => {
			if (!(await this.gitManager.isGitRepository())) return;

			const userConfig = await this.gitManager.checkGitUserConfig();
			if (!userConfig.configured) {
				throw new Error(t('error.noUserConfig'));
			}

			const pending = await this.gitManager.getPendingChanges();
			if (pending.length > 0) {
				await this.gitManager.addAll();
				await this.gitManager.commit(this.buildCommitMessage());
			}

			if (!(await this.gitManager.hasRemote())) {
				this.runtimeState.markSuccess();
				return;
			}

			if (this.settings.pullBeforePush) {
				await this.gitManager.pull(this.settings.gitBranch, this.settings.pullStrategy, {
					token: this.syncToken ?? undefined,
				});
				if (await this.gitManager.hasConflicts()) {
					new Notice(t('notice.conflictFound', { count: (await this.gitManager.getConflictedFiles()).length }), 8000);
					return;
				}
			}

			await this.gitManager.push(this.settings.gitBranch, { token: this.syncToken ?? undefined });
			this.runtimeState.markSuccess();
			this.logger.add('auto-sync', 'success');
		}, false);
	}

	startAutoCommitWatcher(): void {
		this.stopAutoCommitWatcher();
		if (!this.settings.autoCommit) return;

		const handler = () => {
			if (!this.settings.autoCommit) return;
			if (this.autoCommitTimer !== null) window.clearTimeout(this.autoCommitTimer);
			const delay = Math.max(5, this.settings.autoCommitDelay) * 1000;
			this.autoCommitTimer = window.setTimeout(() => {
				void this.autoCommitOnce();
			}, delay);
		};

		this.registerEvent(this.app.vault.on('modify', handler));
		this.registerEvent(this.app.vault.on('create', handler));
		this.registerEvent(this.app.vault.on('delete', handler));
		this.registerEvent(this.app.vault.on('rename', handler));
	}

	stopAutoCommitWatcher(): void {
		if (this.autoCommitTimer !== null) {
			window.clearTimeout(this.autoCommitTimer);
			this.autoCommitTimer = null;
		}
	}

	private async autoCommitOnce(): Promise<void> {
		if (this._isSyncing) return;
		try {
			if (!(await this.gitManager.isGitRepository())) return;
			const userConfig = await this.gitManager.checkGitUserConfig();
			if (!userConfig.configured) return;

			const pending = await this.gitManager.getPendingChanges();
			if (pending.length === 0) return;

			await this.gitManager.addAll();
			await this.gitManager.commit(this.buildCommitMessage());
			this.logger.add('auto-commit', 'success', `${pending.length} files`);
			void this.updateStatusBar();
			void this.refreshStatusView();
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			this.logger.add('auto-commit', 'failure', message);
			void this.updateStatusBar();
		}
	}

	// ---------- 状态与面板 ----------

	async showStatus(): Promise<void> {
		const status = await this.gitManager.getStatus();
		if (!status.isRepo) {
			new Notice(t('notice.notGitRepo'));
			return;
		}

		const stats = await this.gitManager.getChangeStats();
		const lines = [
			t('status.branch', { branch: status.currentBranch }),
			status.hasRemote ? t('status.remote', { url: status.remoteUrl }) : t('status.remoteMissing'),
			stats.total > 0
				? t('status.changes', { added: stats.added, modified: stats.modified, deleted: stats.deleted })
				: t('status.noChanges'),
		];
		new Notice(lines.join('\n'), 8000);
	}

	async refreshTrackingState(): Promise<void> {
		if (!(await this.gitManager.isGitRepository())) return;
		const branch = this.settings.gitBranch;
		await this.gitManager.fetch();
		const tracking = await this.gitManager.getRemoteTrackingState(branch);
		this.runtimeState.hasUpstream = tracking.hasUpstream;
		this.runtimeState.ahead = tracking.ahead;
		this.runtimeState.behind = tracking.behind;
	}

	async activatePanel(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(GIT_SYNC_VIEW_TYPE);
		if (existing.length > 0) {
			await this.app.workspace.revealLeaf(existing[0]);
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf(true);
		await leaf.setViewState({ type: GIT_SYNC_VIEW_TYPE, active: true });
		await this.app.workspace.revealLeaf(leaf);
	}

	private async refreshStatusView(): Promise<void> {
		const leaves = this.app.workspace.getLeavesOfType(GIT_SYNC_VIEW_TYPE);
		for (const leaf of leaves) {
			const view = leaf.view;
			if (view instanceof GitSyncStatusView) await view.refresh();
		}
	}

	// ---------- 仓库操作 ----------

	async initRepository(): Promise<void> {
		try {
			if (await this.gitManager.isGitRepository()) {
				new Notice(t('notice.alreadyRepo'));
				return;
			}
			await this.gitManager.initRepository();
			if (this.settings.gitRemoteUrl) {
				await this.gitManager.addRemote(this.settings.gitRemoteUrl);
				new Notice(t('notice.initDoneWithRemote'));
			} else {
				new Notice(t('notice.initDone'));
			}
			this.logger.add('init', 'success');
			await this.updateStatusBar();
			await this.refreshStatusView();
		} catch (error: unknown) {
			const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
			new Notice(t('notice.initFailed', { message }));
			this.logger.add('init', 'failure', message);
		}
	}

	async ignorePath(relativePath: string): Promise<void> {
		await this.gitManager.addIgnorePath(relativePath);
		new Notice(t('notice.ignored', { path: relativePath }));
		await this.updateStatusBar();
	}

	async restoreFile(file: string, hash: string): Promise<void> {
		try {
			// 先快照当前内容，避免还原即丢失
			if (await this.gitManager.hasChanges()) {
				await this.gitManager.addAll();
				await this.gitManager.commit(`snapshot before restore: ${new Date().toLocaleString()}`);
			}
			await this.gitManager.restoreFileFromCommit(file, hash);
			new Notice(t('notice.restored', { file }));
			this.logger.add('restore', 'success', `${file}@${hash}`);
			await this.updateStatusBar();
			await this.refreshStatusView();
		} catch (error: unknown) {
			const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
			new Notice(t('notice.restoreFailed', { message }));
			this.logger.add('restore', 'failure', message);
		}
	}

	async exportDiagnostics(): Promise<void> {
		try {
			const status = await this.gitManager.getStatus();
			const stats = status.isRepo ? await this.gitManager.getChangeStats() : null;
			const payload = {
				generatedAt: new Date().toISOString(),
				pluginVersion: this.manifest.version,
				platform: Platform.isWin ? "windows" : Platform.isMacOS ? "macos" : "linux",
				settings: {
					...this.settings,
					gitRemoteUrl: SafeExec.sanitizeErrorMessage(this.settings.gitRemoteUrl),
				},
				status: {
					...status,
					remoteUrl: SafeExec.sanitizeErrorMessage(status.remoteUrl),
				},
				stats,
				runtime: this.runtimeState,
				log: this.logger.list(100),
			};

			const fileName = `git-sync-diagnostics-${Date.now()}.json`;
			const vaultRoot = this.getSecureRepoPath();
			const relativePath = path.join(this.settings.repoRootPath || '', fileName).split(path.sep).join('/');
			const adapter = this.app.vault.adapter;
			await adapter.write(relativePath, JSON.stringify(payload, null, 2));
			new Notice(t("notice.exported", { path: path.join(vaultRoot, fileName) }), 8000);
			this.logger.add("export", "success", relativePath);
		} catch (error: unknown) {
			const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : "");
			new Notice(t("notice.exportFailed", { message }));
		}
	}

	getLogEntries(): LogEntry[] {
		return this.logger.list(20);
	}

	clearLog(): void {
		this.logger.clear();
		new Notice(t('notice.logCleared'));
	}

}
