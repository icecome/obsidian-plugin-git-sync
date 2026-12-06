import { App, Modal, Notice, Setting, TFile } from 'obsidian';
import type GitSyncPlugin from './main';
import type { PendingChange } from './gitManager';
import type { CommitEntry } from './statusParser';
import type { DiagnosisResult } from './authManager';
import { SafeExec } from './safeExec';
import { t, statusKeyToText, conflictCodeToText } from './i18n';

type StatusFilter = 'all' | 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'conflict';

/**
 * 同步入口弹窗：Ribbon 图标与命令的默认入口。
 * 用弹窗而不是侧边栏，是为了保留「点空白处即关闭」的轻量交互；
 * 需要常驻视图时再从弹窗里打开侧边栏面板。
 */
export class SyncModal extends Modal {
	private plugin: GitSyncPlugin;
	private statusEl: HTMLElement | null = null;

	constructor(app: App, plugin: GitSyncPlugin) {
		super(app);
		this.plugin = plugin;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('git-sync-modal');
		contentEl.createEl('h2', { text: t('modal.sync.title') });

		const actions: Array<{ label: string; run: () => void }> = [
			{ label: t('modal.sync.syncNow'), run: () => void this.plugin.syncNow() },
			{ label: t('modal.sync.pull'), run: () => void this.plugin.pullChanges() },
			{ label: t('modal.sync.push'), run: () => void this.plugin.pushChanges() },
			{ label: t('modal.sync.init'), run: () => void this.plugin.initRepository() },
		];

		for (const action of actions) {
			const button = contentEl.createEl('button', { text: action.label, cls: 'git-sync-modal-action' });
			button.onclick = () => {
				this.close();
				action.run();
			};
		}

		contentEl.createEl('hr');
		contentEl.createEl('h3', { text: t('modal.sync.repoStatus') });

		this.statusEl = contentEl.createDiv({ cls: 'git-sync-modal-status' });
		void this.updateStatus();

		const footer = contentEl.createDiv({ cls: 'git-sync-modal-footer' });

		const refreshButton = footer.createEl('button', { text: t('modal.sync.refresh') });
		refreshButton.onclick = () => void this.updateStatus();

		const panelButton = footer.createEl('button', { text: t('modal.sync.openPanel') });
		panelButton.onclick = () => {
			this.close();
			void this.plugin.activatePanel();
		};

		const hint = contentEl.createEl('p', { text: t('modal.sync.closeHint'), cls: 'git-sync-modal-hint' });
		hint.style.margin = '10px 0 0';
		hint.style.fontSize = '0.78em';
		hint.style.color = 'var(--text-muted)';
	}

	private async updateStatus(): Promise<void> {
		if (!this.statusEl) return;
		this.statusEl.empty();

		try {
			const status = await this.plugin.gitManager.getStatus();
			if (!status.isRepo) {
				this.statusEl.createEl('p', { text: t('modal.sync.notRepo') });
				return;
			}

			this.statusEl.createEl('p', {
				text: t('modal.sync.branch', {
					branch: status.currentBranch || t('modal.sync.branchUnset'),
				}),
			});
			this.statusEl.createEl('p', {
				text: status.hasRemote
					? t('modal.sync.remote', { url: status.remoteUrl })
					: t('modal.sync.remoteMissing'),
			});
			this.statusEl.createEl('p', {
				text: t('modal.sync.uncommitted', {
					value: status.hasChanges ? t('common.yes') : t('common.no'),
				}),
			});

			if (status.hasChanges) {
				const stats = await this.plugin.gitManager.getChangeStats();
				this.statusEl.createEl('p', {
					text: t('modal.sync.changesDetail', {
						added: stats.added,
						modified: stats.modified,
						deleted: stats.deleted,
					}),
				});
			}

			const runtime = this.plugin.runtimeState;
			if (runtime.hasUpstream) {
				this.statusEl.createEl('p', {
					text: t('status.aheadBehind', { ahead: runtime.ahead, behind: runtime.behind }),
				});
			}
			this.statusEl.createEl('p', {
				text: runtime.lastSyncAt
					? t('status.lastSync', {
							time: new Date(runtime.lastSyncAt).toLocaleString(),
							result: runtime.lastSyncResult ?? '',
						})
					: t('status.lastSyncNever'),
			});
		} catch (error: unknown) {
			const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
			this.statusEl.createEl('p', { text: t('modal.sync.statusFailed', { message }) });
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** 差异预览 */
export class DiffModal extends Modal {
	private title: string;
	private body: string;
	private binary: boolean;

	constructor(app: App, title: string, body: string, binary: boolean) {
		super(app);
		this.title = title;
		this.body = body;
		this.binary = binary;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: this.title });

		if (this.binary) {
			contentEl.createEl('p', { text: t('modal.diff.binary') });
		} else if (!this.body.trim()) {
			contentEl.createEl('p', { text: t('modal.diff.empty') });
		}

		if (this.body.trim()) {
			const pre = contentEl.createEl('pre', { text: this.body });
			pre.style.maxHeight = '60vh';
			pre.style.overflow = 'auto';
			pre.style.fontSize = '0.8em';
			pre.style.whiteSpace = 'pre-wrap';
			pre.style.wordBreak = 'break-all';
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** 提交前预览：支持搜索、状态筛选、diff、忽略、放弃 */
export class CommitPreviewModal extends Modal {
	private plugin: GitSyncPlugin;
	private allChanges: PendingChange[];
	private selected: Set<string>;
	private onConfirm: (files: string[], changes: PendingChange[]) => void;
	private onCancel: () => void;
	private settled = false;

	private filterText = '';
	private statusFilter: StatusFilter = 'all';

	private listEl: HTMLElement | null = null;
	private statsEl: HTMLElement | null = null;
	private confirmBtn: HTMLButtonElement | null = null;

	constructor(
		app: App,
		plugin: GitSyncPlugin,
		changes: PendingChange[],
		onConfirm: (files: string[], changes: PendingChange[]) => void,
		onCancel: () => void
	) {
		super(app);
		this.plugin = plugin;
		this.allChanges = changes;
		this.selected = new Set(changes.map(change => change.path));
		this.onConfirm = onConfirm;
		this.onCancel = onCancel;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: t('modal.preview.title') });
		contentEl.createEl('p', { text: t('modal.preview.desc'), cls: 'setting-item-description' });

		// 工具栏
		const toolbar = contentEl.createDiv('git-sync-preview-toolbar');
		toolbar.style.display = 'flex';
		toolbar.style.gap = '8px';
		toolbar.style.marginBottom = '10px';
		toolbar.style.flexWrap = 'wrap';

		const search = toolbar.createEl('input');
		search.type = 'search';
		search.placeholder = t('common.search');
		search.style.flex = '1';
		search.style.minWidth = '160px';
		search.oninput = () => {
			this.filterText = search.value.toLowerCase();
			this.renderList();
		};

		const filter = toolbar.createEl('select');
		const options: Array<{ value: StatusFilter; label: string }> = [
			{ value: 'all', label: t('common.all') },
			{ value: 'added', label: statusKeyToText('added') },
			{ value: 'modified', label: statusKeyToText('modified') },
			{ value: 'deleted', label: statusKeyToText('deleted') },
			{ value: 'renamed', label: statusKeyToText('renamed') },
			{ value: 'untracked', label: statusKeyToText('untracked') },
			{ value: 'conflict', label: statusKeyToText('conflict') },
		];
		for (const option of options) {
			const el = filter.createEl('option', { text: option.label });
			el.value = option.value;
		}
		filter.onchange = () => {
			this.statusFilter = filter.value as StatusFilter;
			this.renderList();
		};

		const selectAll = toolbar.createEl('button', { text: t('common.selectAll') });
		selectAll.onclick = () => {
			for (const change of this.visibleChanges()) this.selected.add(change.path);
			this.renderList();
		};

		const deselectAll = toolbar.createEl('button', { text: t('common.deselectAll') });
		deselectAll.onclick = () => {
			for (const change of this.visibleChanges()) this.selected.delete(change.path);
			this.renderList();
		};

		this.listEl = contentEl.createDiv('git-sync-preview-list');
		this.listEl.style.maxHeight = '320px';
		this.listEl.style.overflow = 'auto';
		this.listEl.style.border = '1px solid var(--background-modifier-border)';
		this.listEl.style.borderRadius = '5px';
		this.listEl.style.padding = '8px';

		this.statsEl = contentEl.createDiv('git-sync-preview-stats');
		this.statsEl.style.margin = '10px 0';
		this.statsEl.style.fontSize = '0.9em';
		this.statsEl.style.color = 'var(--text-muted)';

		const buttons = contentEl.createDiv();
		buttons.style.display = 'flex';
		buttons.style.gap = '10px';
		buttons.style.justifyContent = 'flex-end';

		const cancelBtn = buttons.createEl('button', { text: t('common.cancel') });
		cancelBtn.onclick = () => {
			this.cancelOnce();
			this.close();
		};

		this.confirmBtn = buttons.createEl('button', { text: t('modal.preview.commit', { count: this.selected.size }) });
		this.confirmBtn.classList.add('mod-cta');
		this.confirmBtn.onclick = () => {
			const files = this.allChanges.filter(change => this.selected.has(change.path)).map(change => change.path);
			if (files.length === 0) {
				new Notice(t('modal.preview.needOne'));
				return;
			}
			if (this.settled) return;
			this.settled = true;
			this.onConfirm(files, this.allChanges.filter(change => this.selected.has(change.path)));
			this.close();
		};

		this.renderList();
	}

	private visibleChanges(): PendingChange[] {
		return this.allChanges.filter(change => {
			if (this.filterText && !change.path.toLowerCase().includes(this.filterText)) return false;
			if (this.statusFilter === 'all') return true;
			if (this.statusFilter === 'untracked') return change.untracked;
			if (this.statusFilter === 'conflict') return change.conflicted;
			return change.statusKey === this.statusFilter;
		});
	}

	private renderList(): void {
		if (!this.listEl) return;
		this.listEl.empty();

		const changes = this.visibleChanges();
		if (changes.length === 0) {
			this.listEl.createEl('p', { text: t('modal.preview.empty'), cls: 'setting-item-description' });
		}

		for (const change of changes) {
			const row = this.listEl.createDiv('git-sync-preview-row');
			row.style.display = 'flex';
			row.style.alignItems = 'center';
			row.style.gap = '8px';
			row.style.padding = '4px 0';

			const checkbox = row.createEl('input');
			checkbox.type = 'checkbox';
			checkbox.checked = this.selected.has(change.path);
			checkbox.onchange = () => {
				if (checkbox.checked) this.selected.add(change.path);
				else this.selected.delete(change.path);
				this.updateStats();
			};

			const badge = row.createSpan({ text: change.statusText });
			badge.style.fontSize = '11px';
			badge.style.padding = '1px 6px';
			badge.style.borderRadius = '3px';
			badge.style.minWidth = '52px';
			badge.style.textAlign = 'center';
			badge.style.backgroundColor = 'var(--background-modifier-form-field)';

			const name = row.createSpan({ text: change.path });
			name.style.flex = '1';
			name.style.fontSize = '0.9em';
			name.style.wordBreak = 'break-all';
			if (change.origPath) {
				name.setAttribute('title', t('modal.preview.renamedFrom', { path: change.origPath }));
			}

			const diffBtn = row.createEl('button', { text: t('modal.preview.showDiff') });
			diffBtn.style.fontSize = '11px';
			diffBtn.onclick = async () => {
				const diff = await this.plugin.gitManager.getFileDiff(change.path, change);
				new DiffModal(
					this.app,
					t('modal.diff.title', { file: change.path }),
					diff.text,
					diff.binary
				).open();
			};

			const ignoreBtn = row.createEl('button', { text: t('modal.preview.ignore') });
			ignoreBtn.style.fontSize = '11px';
			ignoreBtn.onclick = async () => {
				try {
					await this.plugin.ignorePath(change.path);
					this.selected.delete(change.path);
					this.allChanges = this.allChanges.filter(item => item.path !== change.path);
					this.renderList();
				} catch (error: unknown) {
					const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
					new Notice(t('notice.ignoreFailed', { message }));
				}
			};

			if (!change.conflicted) {
				const discardBtn = row.createEl('button', { text: t('modal.preview.discard') });
				discardBtn.style.fontSize = '11px';
				discardBtn.onclick = async () => {
					try {
						await this.plugin.gitManager.discardChanges([change]);
						this.selected.delete(change.path);
						this.allChanges = this.allChanges.filter(item => item.path !== change.path);
						new Notice(t('notice.discarded', { count: 1 }));
						this.renderList();
					} catch (error: unknown) {
						const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
						new Notice(t('notice.restoreFailed', { message }));
					}
				};
			}
		}

		this.updateStats();
	}

	private updateStats(): void {
		if (!this.statsEl) return;
		const selectedChanges = this.allChanges.filter(change => this.selected.has(change.path));
		const added = selectedChanges.filter(c => c.statusKey === 'added' || c.untracked).length;
		const modified = selectedChanges.filter(c => c.statusKey === 'modified').length;
		const deleted = selectedChanges.filter(c => c.statusKey === 'deleted').length;

		this.statsEl.textContent = t('modal.preview.stats', {
			total: this.allChanges.length,
			selected: selectedChanges.length,
			added,
			modified,
			deleted,
		});

		if (this.confirmBtn) {
			this.confirmBtn.textContent = t('modal.preview.commit', { count: selectedChanges.length });
		}
	}

	private cancelOnce(): void {
		if (this.settled) return;
		this.settled = true;
		this.onCancel();
	}

	onClose(): void {
		// 关键：任何关闭路径（Esc / 点击遮罩 / 取消按钮）都必须释放同步锁
		this.cancelOnce();
		this.contentEl.empty();
	}
}

/** 冲突解决：默认无策略、必须逐项选择、提交前校验冲突标记 */
export class ConflictResolveModal extends Modal {
	private plugin: GitSyncPlugin;
	private conflicts: Array<{ file: string; status: string; code: string }>;
	private resolutions = new Map<string, 'ours' | 'theirs' | 'manual'>();
	private listEl: HTMLElement | null = null;
	private resolveBtn: HTMLButtonElement | null = null;
	private keydownHandler: (event: KeyboardEvent) => void;

	constructor(app: App, plugin: GitSyncPlugin, conflicts: Array<{ file: string; status: string; code: string }>) {
		super(app);
		this.plugin = plugin;
		this.conflicts = conflicts;

		this.keydownHandler = (event: KeyboardEvent) => {
			if (event.key === 'Enter') {
				event.preventDefault();
				event.stopPropagation();
				void this.resolveAll();
			} else if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				this.close();
				new Notice(t('notice.conflictUnresolved'), 6000);
			}
		};
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: t('modal.conflict.title') });
		contentEl.createEl('p', {
			text: t('modal.conflict.desc', { count: this.conflicts.length }),
			cls: 'setting-item-description',
		});

		const legend = contentEl.createDiv();
		legend.style.display = 'flex';
		legend.style.flexWrap = 'wrap';
		legend.style.gap = '12px';
		legend.style.padding = '8px';
		legend.style.marginBottom = '10px';
		legend.style.backgroundColor = 'var(--background-secondary)';
		legend.style.borderRadius = '5px';
		legend.style.fontSize = '0.85em';
		legend.createEl('span', { text: t('modal.conflict.legendLocal') });
		legend.createEl('span', { text: t('modal.conflict.legendRemote') });
		legend.createEl('span', { text: t('modal.conflict.legendManual') });

		// 批量设置（不设默认值，必须由用户显式选择）
		const bulk = contentEl.createDiv();
		bulk.style.display = 'flex';
		bulk.style.alignItems = 'center';
		bulk.style.gap = '8px';
		bulk.style.marginBottom = '10px';
		bulk.createEl('span', { text: t('modal.conflict.defaultLabel') });

		const makeBulk = (value: 'ours' | 'theirs' | 'manual', label: string) => {
			const button = bulk.createEl('button', { text: label });
			button.style.fontSize = '0.85em';
			button.onclick = () => {
				for (const conflict of this.conflicts) this.resolutions.set(conflict.file, value);
				this.renderList();
			};
		};
		makeBulk('ours', t('modal.conflict.local'));
		makeBulk('theirs', t('modal.conflict.remote'));
		makeBulk('manual', t('modal.conflict.manual'));

		this.listEl = contentEl.createDiv();
		this.listEl.style.maxHeight = '340px';
		this.listEl.style.overflow = 'auto';
		this.listEl.style.border = '1px solid var(--background-modifier-border)';
		this.listEl.style.borderRadius = '5px';
		this.listEl.style.padding = '8px';
		this.listEl.style.marginBottom = '12px';

		const buttons = contentEl.createDiv();
		buttons.style.display = 'flex';
		buttons.style.gap = '10px';
		buttons.style.justifyContent = 'space-between';

		const left = buttons.createDiv();
		left.style.display = 'flex';
		left.style.gap = '10px';

		const abortBtn = left.createEl('button', { text: t('modal.conflict.abort') });
		abortBtn.onclick = async () => {
			try {
				await this.plugin.gitManager.abortMerge();
				new Notice(t('notice.mergeAborted'));
				this.close();
				void this.plugin.updateStatusBar();
			} catch (error: unknown) {
				const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
				new Notice(t('notice.mergeAbortFailed', { message }));
			}
		};

		const right = buttons.createDiv();
		right.style.display = 'flex';
		right.style.gap = '10px';
		right.style.alignItems = 'center';

		const laterBtn = right.createEl('button', { text: t('modal.conflict.later') });
		laterBtn.onclick = () => {
			new Notice(t('notice.conflictUnresolved'), 6000);
			this.close();
		};

		this.resolveBtn = right.createEl('button', { text: t('modal.conflict.resolve') });
		this.resolveBtn.classList.add('mod-cta');
		this.resolveBtn.onclick = () => {
			void this.resolveAll();
		};

		this.renderList();
		document.addEventListener('keydown', this.keydownHandler);
	}

	private renderList(): void {
		if (!this.listEl) return;
		this.listEl.empty();

		for (const conflict of this.conflicts) {
			const row = this.listEl.createDiv();
			row.style.display = 'flex';
			row.style.alignItems = 'center';
			row.style.gap = '8px';
			row.style.padding = '8px 0';
			row.style.borderBottom = '1px solid var(--background-modifier-border-hover)';

			const statusSpan = row.createSpan({ text: conflictCodeToText(conflict.code) });
			statusSpan.style.fontSize = '11px';
			statusSpan.style.padding = '1px 6px';
			statusSpan.style.borderRadius = '3px';
			statusSpan.style.backgroundColor = 'var(--background-modifier-error)';
			statusSpan.style.color = 'var(--text-on-accent)';
			statusSpan.style.minWidth = '96px';
			statusSpan.style.textAlign = 'center';

			const nameSpan = row.createSpan({ text: conflict.file });
			nameSpan.style.flex = '1';
			nameSpan.style.fontSize = '0.9em';
			nameSpan.style.wordBreak = 'break-all';

			const current = this.resolutions.get(conflict.file);

			const makeChoice = (value: 'ours' | 'theirs' | 'manual', label: string) => {
				const button = row.createEl('button', { text: label });
				button.style.fontSize = '0.8em';
				button.style.padding = '2px 8px';
				if (current === value) {
					button.classList.add('mod-cta');
				}
				button.onclick = () => {
					this.resolutions.set(conflict.file, value);
					this.renderList();
				};
			};

			makeChoice('ours', t('modal.conflict.local'));
			makeChoice('theirs', t('modal.conflict.remote'));
			makeChoice('manual', t('modal.conflict.manual'));

			const compareBtn = row.createEl('button', { text: t('modal.conflict.compare') });
			compareBtn.style.fontSize = '0.8em';
			compareBtn.onclick = async () => {
				const versions = await this.plugin.gitManager.getConflictVersions(conflict.file);
				const body = [
					'=== LOCAL (ours) ===',
					versions.local || t('common.none'),
					'',
					'=== REMOTE (theirs) ===',
					versions.remote || t('common.none'),
				].join('\n');
				new DiffModal(this.app, conflict.file, body, false).open();
			};
		}

		if (this.resolveBtn) {
			const complete = this.conflicts.every(conflict => this.resolutions.has(conflict.file));
			this.resolveBtn.setAttribute('aria-disabled', complete ? 'false' : 'true');
			this.resolveBtn.style.opacity = complete ? '1' : '0.6';
		}
	}

	private async resolveAll(): Promise<void> {
		const unresolved = this.conflicts.filter(conflict => !this.resolutions.has(conflict.file));
		if (unresolved.length > 0) {
			new Notice(t('modal.conflict.needChoice'));
			return;
		}

		const notice = new Notice(t('modal.conflict.resolving'), 0);
		try {
			for (const conflict of this.conflicts) {
				const resolution = this.resolutions.get(conflict.file) ?? 'manual';
				await this.plugin.gitManager.resolveConflict(conflict.file, resolution);
			}

			// 手动解决的文件必须确认不再包含冲突标记
			const manualFiles = this.conflicts
				.filter(conflict => this.resolutions.get(conflict.file) === 'manual')
				.map(conflict => conflict.file);
			if (manualFiles.length > 0) {
				const stillMarked = await this.plugin.gitManager.findFilesWithConflictMarkers(manualFiles);
				if (stillMarked.length > 0) {
					notice.hide();
					new Notice(t('error.conflictMarkers', { files: stillMarked.join(', ') }), 10000);
					return;
				}
			}

			await this.plugin.gitManager.completeMerge();
			notice.hide();
			new Notice(t('notice.conflictResolved'));
			this.close();

			// 推送与提交分离，由用户二次确认
			const hasRemote = await this.plugin.gitManager.hasRemote();
			if (hasRemote) {
				new PushAfterResolveModal(this.app, this.plugin).open();
			}
			void this.plugin.updateStatusBar();
		} catch (error: unknown) {
			notice.hide();
			const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
			new Notice(message, 8000);
		}
	}

	onClose(): void {
		document.removeEventListener('keydown', this.keydownHandler);
		this.contentEl.empty();
	}
}

/** 冲突解决后的推送确认 */
class PushAfterResolveModal extends Modal {
	private plugin: GitSyncPlugin;

	constructor(app: App, plugin: GitSyncPlugin) {
		super(app);
		this.plugin = plugin;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: t('modal.conflict.pushTitle') });
		contentEl.createEl('p', { text: t('modal.conflict.pushDesc') });

		const buttons = contentEl.createDiv();
		buttons.style.display = 'flex';
		buttons.style.gap = '10px';
		buttons.style.justifyContent = 'flex-end';

		const later = buttons.createEl('button', { text: t('modal.conflict.pushLater') });
		later.onclick = () => this.close();

		const now = buttons.createEl('button', { text: t('modal.conflict.pushNow') });
		now.classList.add('mod-cta');
		now.onclick = () => {
			this.close();
			void this.plugin.pushChanges();
		};
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** Git 身份配置 */
export class GitUserConfigModal extends Modal {
	private plugin: GitSyncPlugin;
	private userName = '';
	private userEmail = '';
	private isGlobal = true;
	private onDone?: () => void;
	private keydownHandler: (event: KeyboardEvent) => void;

	constructor(app: App, plugin: GitSyncPlugin, onDone?: () => void) {
		super(app);
		this.plugin = plugin;
		this.onDone = onDone;

		this.keydownHandler = (event: KeyboardEvent) => {
			if (event.key === 'Enter') {
				event.preventDefault();
				event.stopPropagation();
				void this.save();
			} else if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				this.close();
			}
		};
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: t('modal.user.title') });
		contentEl.createEl('p', { text: t('modal.user.desc'), cls: 'setting-item-description' });

		new Setting(contentEl)
			.setName(t('modal.user.name'))
			.addText(text =>
				text
					.setPlaceholder(t('modal.user.namePlaceholder'))
					.setValue(this.userName)
					.onChange(value => {
						this.userName = value;
					})
			);

		new Setting(contentEl)
			.setName(t('modal.user.email'))
			.addText(text =>
				text
					.setPlaceholder(t('modal.user.emailPlaceholder'))
					.setValue(this.userEmail)
					.onChange(value => {
						this.userEmail = value;
					})
			);

		new Setting(contentEl).setName(t('modal.user.global')).addToggle(toggle =>
			toggle.setValue(this.isGlobal).onChange(value => {
				this.isGlobal = value;
			})
		);

		const buttons = contentEl.createDiv();
		buttons.style.display = 'flex';
		buttons.style.gap = '10px';
		buttons.style.justifyContent = 'flex-end';

		const cancel = buttons.createEl('button', { text: t('common.cancel') });
		cancel.onclick = () => this.close();

		const save = buttons.createEl('button', { text: t('modal.user.saveAndContinue') });
		save.classList.add('mod-cta');
		save.onclick = () => {
			void this.save();
		};

		document.addEventListener('keydown', this.keydownHandler);
	}

	private async save(): Promise<void> {
		if (!this.userName.trim()) {
			new Notice(t('modal.user.needName'));
			return;
		}
		if (!this.userEmail.trim()) {
			new Notice(t('modal.user.needEmail'));
			return;
		}
		if (!SafeExec.isValidEmail(this.userEmail)) {
			new Notice(t('modal.user.badEmail'));
			return;
		}

		try {
			await this.plugin.gitManager.setGitUserConfig(this.userName.trim(), this.userEmail.trim(), this.isGlobal);
			new Notice(t('modal.user.saved', { name: this.userName.trim(), email: this.userEmail.trim() }));
			this.close();
			if (this.onDone) this.onDone();
		} catch (error: unknown) {
			new Notice(SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : ''));
		}
	}

	onClose(): void {
		document.removeEventListener('keydown', this.keydownHandler);
		this.contentEl.empty();
	}
}

/** 失败诊断（所有 git 操作共用） */
export class DiagnosisModal extends Modal {
	private plugin: GitSyncPlugin;
	private diagnosis: DiagnosisResult;
	private originalError: string;

	constructor(app: App, plugin: GitSyncPlugin, diagnosis: DiagnosisResult, originalError: string) {
		super(app);
		this.plugin = plugin;
		this.diagnosis = diagnosis;
		this.originalError = originalError;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: t('modal.diagnosis.title') });

		const causeDiv = contentEl.createDiv();
		causeDiv.style.padding = '10px';
		causeDiv.style.marginBottom = '12px';
		causeDiv.style.borderRadius = '5px';
		causeDiv.style.backgroundColor = 'var(--background-modifier-error)';
		causeDiv.style.color = 'var(--text-on-accent)';
		causeDiv.createEl('h3', { text: t('modal.diagnosis.cause') });
		causeDiv.createEl('p', { text: this.diagnosis.cause });

		const solutionDiv = contentEl.createDiv();
		solutionDiv.style.padding = '10px';
		solutionDiv.style.marginBottom = '12px';
		solutionDiv.style.borderRadius = '5px';
		solutionDiv.style.backgroundColor = 'var(--background-secondary)';
		solutionDiv.createEl('h3', { text: t('modal.diagnosis.solution') });
		const solutionText = solutionDiv.createEl('pre', { text: this.diagnosis.solution });
		solutionText.style.whiteSpace = 'pre-wrap';
		solutionText.style.fontSize = '0.85em';

		contentEl.createEl('h4', { text: t('modal.diagnosis.original') });
		const errorPre = contentEl.createEl('pre', {
			text: this.originalError || t('modal.diagnosis.noDetail'),
		});
		errorPre.style.maxHeight = '140px';
		errorPre.style.overflow = 'auto';
		errorPre.style.fontSize = '0.8em';
		errorPre.style.whiteSpace = 'pre-wrap';
		errorPre.style.wordBreak = 'break-all';

		const buttons = contentEl.createDiv();
		buttons.style.display = 'flex';
		buttons.style.gap = '10px';
		buttons.style.marginTop = '16px';
		buttons.style.justifyContent = 'flex-end';

		if (this.diagnosis.canAutoFix) {
			const fixBtn = buttons.createEl('button', { text: t('modal.diagnosis.autoFix') });
			fixBtn.classList.add('mod-cta');
			fixBtn.onclick = async () => {
				fixBtn.disabled = true;
				fixBtn.textContent = t('modal.diagnosis.fixing');
				const result = await this.plugin.authManager.autoFix(this.diagnosis);
				if (result.success) {
					new Notice(t('modal.diagnosis.fixed', { message: result.message }), 6000);
					this.renderRevertButton(buttons);
				} else {
					new Notice(t('modal.diagnosis.fixFailed', { message: result.message }));
				}
				fixBtn.disabled = false;
				fixBtn.textContent = t('modal.diagnosis.autoFix');
			};
		}

		const copyBtn = buttons.createEl('button', { text: t('modal.diagnosis.copy') });
		copyBtn.onclick = async () => {
			const text = [
				`cause: ${this.diagnosis.cause}`,
				`solution: ${this.diagnosis.solution}`,
				`error: ${this.originalError}`,
			].join('\n\n');
			await navigator.clipboard.writeText(text);
			new Notice(t('common.copied'));
		};

		const closeBtn = buttons.createEl('button', { text: t('common.close') });
		closeBtn.onclick = () => this.close();
	}

	private renderRevertButton(container: HTMLElement): void {
		if (container.querySelector('.git-sync-revert-btn')) return;
		const revert = container.createEl('button', { text: t('modal.diagnosis.revert') });
		revert.classList.add('git-sync-revert-btn');
		revert.onclick = async () => {
			const result = await this.plugin.authManager.revertAutoFix(this.diagnosis);
			new Notice(result.message, 5000);
			if (result.success) revert.remove();
		};
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** 提交历史 / 文件历史 */
export class HistoryModal extends Modal {
	private plugin: GitSyncPlugin;
	private file: string | null;
	private commits: CommitEntry[] = [];
	private listEl: HTMLElement | null = null;

	constructor(app: App, plugin: GitSyncPlugin, file: string | null = null) {
		super(app);
		this.plugin = plugin;
		this.file = file;
	}

	async onOpen(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', {
			text: this.file ? t('modal.history.fileHistory', { file: this.file }) : t('modal.history.title'),
		});

		this.listEl = contentEl.createDiv();
		this.listEl.createEl('p', { text: t('modal.history.loading') });

		this.commits = this.file
			? await this.plugin.gitManager.getFileHistory(this.file, 50)
			: await this.plugin.gitManager.getRecentCommits(50);

		this.render();
	}

	private render(): void {
		if (!this.listEl) return;
		this.listEl.empty();

		if (this.commits.length === 0) {
			this.listEl.createEl('p', { text: t('modal.history.empty'), cls: 'setting-item-description' });
			return;
		}

		for (const commit of this.commits) {
			const row = this.listEl.createDiv();
			row.style.padding = '8px 0';
			row.style.borderBottom = '1px solid var(--background-modifier-border-hover)';

			const head = row.createDiv();
			head.style.display = 'flex';
			head.style.alignItems = 'center';
			head.style.gap = '8px';

			const hash = head.createSpan({ text: commit.hash });
			hash.style.fontFamily = 'var(--font-monospace)';
			hash.style.fontSize = '0.8em';
			hash.style.color = 'var(--text-muted)';

			const subject = head.createSpan({ text: commit.subject });
			subject.style.flex = '1';
			subject.style.fontSize = '0.9em';
			subject.style.wordBreak = 'break-all';

			const diffBtn = head.createEl('button', { text: t('modal.history.showDiff') });
			diffBtn.style.fontSize = '11px';
			diffBtn.onclick = async () => {
				const body = await this.plugin.gitManager.getCommitDiff(commit.hash);
				new DiffModal(this.app, commit.hash, body, false).open();
			};

			if (this.file) {
				const restoreBtn = head.createEl('button', { text: t('modal.history.restoreFile') });
				restoreBtn.style.fontSize = '11px';
				restoreBtn.onclick = async () => {
					await this.plugin.restoreFile(this.file as string, commit.hash);
				};
			}

			const meta = row.createDiv({ text: `${commit.author} · ${commit.date}` });
			meta.style.fontSize = '0.78em';
			meta.style.color = 'var(--text-muted)';
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** 首次配置向导 */
export class WizardModal extends Modal {
	private plugin: GitSyncPlugin;
	private step = 0;
	private steps: string[];
	private bodyEl: HTMLElement | null = null;
	private footerEl: HTMLElement | null = null;

	constructor(app: App, plugin: GitSyncPlugin) {
		super(app);
		this.plugin = plugin;
		this.steps = [
			t('modal.wizard.stepInit'),
			t('modal.wizard.stepRemote'),
			t('modal.wizard.stepAuth'),
			t('modal.wizard.stepIdentity'),
			t('modal.wizard.stepTest'),
			t('modal.wizard.stepDone'),
		];
	}

	async onOpen(): Promise<void> {
		await this.render();
	}

	private async render(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: t('modal.wizard.title') });
		contentEl.createEl('p', {
			text: t('modal.wizard.progress', { current: this.step + 1, total: this.steps.length }),
			cls: 'setting-item-description',
		});

		const tabs = contentEl.createDiv();
		tabs.style.display = 'flex';
		tabs.style.flexWrap = 'wrap';
		tabs.style.gap = '6px';
		tabs.style.marginBottom = '14px';
		this.steps.forEach((label, index) => {
			const chip = tabs.createSpan({ text: `${index + 1}. ${label}` });
			chip.style.fontSize = '0.78em';
			chip.style.padding = '2px 8px';
			chip.style.borderRadius = '10px';
			chip.style.backgroundColor =
				index === this.step ? 'var(--interactive-accent)' : 'var(--background-modifier-form-field)';
			chip.style.color = index === this.step ? 'var(--text-on-accent)' : 'var(--text-muted)';
		});

		this.bodyEl = contentEl.createDiv();
		this.footerEl = contentEl.createDiv();
		this.footerEl.style.display = 'flex';
		this.footerEl.style.gap = '10px';
		this.footerEl.style.justifyContent = 'space-between';
		this.footerEl.style.marginTop = '16px';

		await this.renderStep();
	}

	private async renderStep(): Promise<void> {
		if (!this.bodyEl || !this.footerEl) return;
		this.bodyEl.empty();
		this.footerEl.empty();

		switch (this.step) {
			case 0:
				await this.renderInitStep();
				break;
			case 1:
				this.renderRemoteStep();
				break;
			case 2:
				this.renderAuthStep();
				break;
			case 3:
				await this.renderIdentityStep();
				break;
			case 4:
				await this.renderTestStep();
				break;
			default:
				this.renderDoneStep();
		}

		const left = this.footerEl.createDiv();
		left.style.display = 'flex';
		left.style.gap = '10px';

		const skip = left.createEl('button', { text: t('modal.wizard.skip') });
		skip.onclick = () => {
			this.close();
			new Notice(t('notice.wizardSkipped'));
		};

		const right = this.footerEl.createDiv();
		right.style.display = 'flex';
		right.style.gap = '10px';

		if (this.step > 0) {
			const back = right.createEl('button', { text: t('modal.wizard.back') });
			back.onclick = () => {
				this.step -= 1;
				void this.render();
			};
		}

		const next = right.createEl('button', {
			text: this.step === this.steps.length - 1 ? t('modal.wizard.finish') : t('modal.wizard.next'),
		});
		next.classList.add('mod-cta');
		next.onclick = () => {
			if (this.step === this.steps.length - 1) {
				this.close();
				return;
			}
			this.step += 1;
			void this.render();
		};
	}

	private async renderInitStep(): Promise<void> {
		if (!this.bodyEl) return;
		const isRepo = await this.plugin.gitManager.isGitRepository();
		this.bodyEl.createEl('p', {
			text: isRepo ? t('modal.wizard.initDone') : t('modal.wizard.initNeeded'),
		});
		if (!isRepo) {
			const button = this.bodyEl.createEl('button', { text: t('modal.sync.init') });
			button.classList.add('mod-cta');
			button.onclick = async () => {
				await this.plugin.initRepository();
				void this.render();
			};
		}
	}

	private renderRemoteStep(): void {
		if (!this.bodyEl) return;
		this.bodyEl.createEl('p', { text: t('modal.wizard.remoteNeeded') });

		new Setting(this.bodyEl)
			.setName(t('settings.remoteUrl'))
			.setDesc(t('settings.remoteUrlDesc'))
			.addText(text =>
				text
					.setPlaceholder(t('settings.remoteUrlPlaceholder'))
					.setValue(this.plugin.settings.gitRemoteUrl)
					.onChange(async value => {
						this.plugin.settings.gitRemoteUrl = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(this.bodyEl).setName(t('settings.branch')).addText(text =>
			text
				.setPlaceholder('main')
				.setValue(this.plugin.settings.gitBranch)
				.onChange(async value => {
					this.plugin.settings.gitBranch = value.trim() || 'main';
					await this.plugin.saveSettings();
				})
		);
	}

	private renderAuthStep(): void {
		if (!this.bodyEl) return;
		new Setting(this.bodyEl)
			.setName(t('settings.authMethod'))
			.setDesc(t('settings.authMethodDesc'))
			.addDropdown(dropdown =>
				dropdown
					.addOption('credential-helper', t('settings.authCredentialHelper'))
					.addOption('ssh', t('settings.authSsh'))
					.addOption('https', t('settings.authHttps'))
					.setValue(this.plugin.settings.authMethod)
					.onChange(async (value: 'credential-helper' | 'ssh' | 'https' | 'token') => {
						this.plugin.settings.authMethod = value;
						await this.plugin.saveSettings();
						await this.plugin.applyAuthSettings();
						void this.render();
					})
			);
	}

	private async renderIdentityStep(): Promise<void> {
		if (!this.bodyEl) return;
		const config = await this.plugin.gitManager.checkGitUserConfig();
		this.bodyEl.createEl('p', {
			text: config.configured
				? `${t('modal.wizard.identityDone')}: ${config.name} <${config.email}>`
				: t('modal.wizard.identityNeeded'),
		});
		if (!config.configured) {
			const button = this.bodyEl.createEl('button', { text: t('modal.user.title') });
			button.classList.add('mod-cta');
			button.onclick = () => {
				new GitUserConfigModal(this.app, this.plugin, () => {
					void this.render();
				}).open();
			};
		}
	}

	private async renderTestStep(): Promise<void> {
		if (!this.bodyEl) return;
		const resultEl = this.bodyEl.createDiv();
		const button = this.bodyEl.createEl('button', { text: t('modal.wizard.testRun') });
		button.classList.add('mod-cta');
		button.onclick = async () => {
			button.disabled = true;
			button.textContent = t('modal.wizard.testing');
			const result = await this.plugin.authManager.testConnection(
				this.plugin.settings.gitRemoteUrl,
				this.plugin.settings.authMethod
			);
			resultEl.empty();
			resultEl.createEl('p', {
				text: result.success ? t('modal.wizard.testSuccess') : t('modal.wizard.testFailed'),
			});
			if (result.details) {
				const detail = resultEl.createEl('pre', { text: result.details });
				detail.style.fontSize = '0.8em';
				detail.style.whiteSpace = 'pre-wrap';
			}
			button.disabled = false;
			button.textContent = t('modal.wizard.testRun');
		};
	}

	private renderDoneStep(): void {
		if (!this.bodyEl) return;
		this.bodyEl.createEl('p', { text: t('modal.wizard.doneHint') });
		const button = this.bodyEl.createEl('button', { text: t('view.syncNow') });
		button.classList.add('mod-cta');
		button.onclick = () => {
			this.close();
			void this.plugin.syncNow();
		};
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** 在文件右键菜单中提供「文件历史」入口（供 main 调用） */
export function openFileHistory(app: App, plugin: GitSyncPlugin, file: TFile): void {
	new HistoryModal(app, plugin, file.path).open();
}
