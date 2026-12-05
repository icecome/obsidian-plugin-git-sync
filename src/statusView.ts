import { ItemView, WorkspaceLeaf, Notice, TFile } from 'obsidian';
import type GitSyncPlugin from './main';
import { t, statusKeyToText } from './i18n';
import { SafeExec } from './safeExec';
import { DiffModal, HistoryModal } from './modals';

export const GIT_SYNC_VIEW_TYPE = 'git-sync-status-view';

/**
 * 常驻状态面板：承载分支、领先/落后、待提交更改、最近提交与最近错误。
 */
export class GitSyncStatusView extends ItemView {
	private plugin: GitSyncPlugin;
	private bodyEl: HTMLElement | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: GitSyncPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return GIT_SYNC_VIEW_TYPE;
	}

	getDisplayText(): string {
		return t('view.name');
	}

	getIcon(): string {
		return 'git-sync';
	}

	async onOpen(): Promise<void> {
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass('git-sync-view');
		this.bodyEl = container.createDiv();
		await this.render();
	}

	async refresh(): Promise<void> {
		await this.render();
	}

	private async render(): Promise<void> {
		if (!this.bodyEl) return;
		this.bodyEl.empty();

		const status = await this.plugin.gitManager.getStatus();
		if (!status.isRepo) {
			this.bodyEl.createEl('p', { text: t('notice.notGitRepo') });
			const initBtn = this.bodyEl.createEl('button', { text: t('modal.sync.init') });
			initBtn.classList.add('mod-cta');
			initBtn.onclick = () => void this.plugin.initRepository();
			return;
		}

		this.renderHeader(status);
		await this.renderActions(status);
		await this.renderChanges();
		await this.renderConflicts();
		await this.renderHistory();
		this.renderLastError();
	}

	private renderHeader(status: { currentBranch: string; hasRemote: boolean; remoteUrl: string }): void {
		if (!this.bodyEl) return;
		const header = this.bodyEl.createDiv('git-sync-view-header');

		const branchRow = header.createDiv();
		branchRow.createSpan({ text: `${t('view.branch')}: ` }).style.color = 'var(--text-muted)';
		const branch = branchRow.createSpan({ text: status.currentBranch || t('common.unknown') });
		branch.style.fontWeight = '600';

		const runtime = this.plugin.runtimeState;
		const syncRow = header.createDiv();
		syncRow.createSpan({ text: `${t('view.syncState')}: ` }).style.color = 'var(--text-muted)';
		syncRow.createSpan({
			text: runtime.hasUpstream
				? `${t('view.ahead')} ${runtime.ahead} / ${t('view.behind')} ${runtime.behind}`
				: t('common.none'),
		});

		const lastRow = header.createDiv();
		lastRow.createSpan({ text: `${t('view.lastSync')}: ` }).style.color = 'var(--text-muted)';
		lastRow.createSpan({
			text: runtime.lastSyncAt
				? `${new Date(runtime.lastSyncAt).toLocaleString()} (${runtime.lastSyncResult ?? ''})`
				: t('view.never'),
		});

		if (!status.hasRemote) {
			header.createEl('p', { text: t('status.remoteMissing') }).style.color = 'var(--text-warning)';
		}
	}

	private async renderActions(status: { hasRemote: boolean }): Promise<void> {
		if (!this.bodyEl) return;
		const actions = this.bodyEl.createDiv('git-sync-view-actions');
		actions.style.display = 'flex';
		actions.style.gap = '6px';
		actions.style.flexWrap = 'wrap';
		actions.style.margin = '10px 0';

		const make = (label: string, handler: () => void, disabled = false) => {
			const button = actions.createEl('button', { text: label });
			button.disabled = disabled;
			button.onclick = handler;
		};

		make(t('view.syncNow'), () => void this.plugin.syncNow());
		make(t('view.pull'), () => void this.plugin.pullChanges(), !status.hasRemote);
		make(t('view.push'), () => void this.plugin.pushChanges(), !status.hasRemote);
		if (this.plugin.isSyncing) {
			make(t('view.cancel'), () => this.plugin.cancelCurrentSync());
		}
	}

	private async renderChanges(): Promise<void> {
		if (!this.bodyEl) return;
		const changes = await this.plugin.gitManager.getPendingChanges();
		const section = this.bodyEl.createDiv('git-sync-view-changes');
		section.createEl('h4', { text: `${t('view.changes')} (${changes.length})` });

		if (changes.length === 0) {
			section.createEl('p', { text: t('view.noChanges'), cls: 'setting-item-description' });
			return;
		}

		const list = section.createDiv();
		list.style.maxHeight = '220px';
		list.style.overflow = 'auto';

		for (const change of changes.slice(0, 200)) {
			const row = list.createDiv();
			row.style.display = 'flex';
			row.style.alignItems = 'center';
			row.style.gap = '6px';
			row.style.padding = '2px 0';

			const badge = row.createSpan({ text: statusKeyToText(change.statusKey) });
			badge.style.fontSize = '10px';
			badge.style.padding = '0 4px';
			badge.style.borderRadius = '3px';
			badge.style.backgroundColor = 'var(--background-modifier-form-field)';

			const nameEl = row.createSpan({ text: change.path });
			nameEl.style.flex = '1';
			nameEl.style.fontSize = '0.82em';
			nameEl.style.wordBreak = 'break-all';
			nameEl.style.cursor = 'pointer';
			nameEl.onclick = () => {
				const file = this.app.vault.getAbstractFileByPath(change.path);
				if (file instanceof TFile) {
					void this.app.workspace.getLeaf(false).openFile(file);
				}
			};

			const diffBtn = row.createEl('button', { text: t('view.showDiff') });
			diffBtn.style.fontSize = '10px';
			diffBtn.onclick = async () => {
				const diff = await this.plugin.gitManager.getFileDiff(change.path, change);
				new DiffModal(this.app, change.path, diff.text, diff.binary).open();
			};

			const ignoreBtn = row.createEl('button', { text: t('view.ignorePath') });
			ignoreBtn.style.fontSize = '10px';
			ignoreBtn.onclick = async () => {
				try {
					await this.plugin.ignorePath(change.path);
					await this.refresh();
				} catch (error: unknown) {
					new Notice(SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : ''));
				}
			};
		}
	}

	private async renderConflicts(): Promise<void> {
		if (!this.bodyEl) return;
		const conflicts = await this.plugin.gitManager.getConflictedFiles();
		if (conflicts.length === 0) return;

		const section = this.bodyEl.createDiv();
		section.createEl('h4', { text: `${t('view.conflicts')} (${conflicts.length})` });
		for (const conflict of conflicts) {
			const row = section.createDiv({ text: conflict.file });
			row.style.fontSize = '0.82em';
			row.style.wordBreak = 'break-all';
		}
		const button = section.createEl('button', { text: t('modal.conflict.resolve') });
		button.classList.add('mod-cta');
		button.onclick = () => void this.plugin.handleMergeConflicts();
	}

	private async renderHistory(): Promise<void> {
		if (!this.bodyEl) return;
		const commits = await this.plugin.gitManager.getRecentCommits(5);
		const section = this.bodyEl.createDiv('git-sync-view-history');
		section.createEl('h4', { text: t('view.history') });

		if (commits.length === 0) {
			section.createEl('p', { text: t('view.noHistory'), cls: 'setting-item-description' });
			return;
		}

		for (const commit of commits) {
			const row = section.createDiv();
			row.style.fontSize = '0.8em';
			row.style.padding = '2px 0';
			row.style.wordBreak = 'break-all';
			const hash = row.createSpan({ text: `${commit.hash} ` });
			hash.style.fontFamily = 'var(--font-monospace)';
			hash.style.color = 'var(--text-muted)';
			row.createSpan({ text: commit.subject });
		}

		const more = section.createEl('button', { text: t('view.historyMore') });
		more.style.marginTop = '6px';
		more.onclick = () => new HistoryModal(this.app, this.plugin).open();
	}

	private renderLastError(): void {
		if (!this.bodyEl) return;
		const error = this.plugin.runtimeState.lastError;
		const section = this.bodyEl.createDiv('git-sync-view-error');
		section.createEl('h4', { text: t('view.errorTitle') });
		const text = section.createEl('p', { text: error || t('view.noError') });
		text.style.fontSize = '0.8em';
		text.style.color = error ? 'var(--text-error)' : 'var(--text-muted)';
		text.style.whiteSpace = 'pre-wrap';
		text.style.wordBreak = 'break-all';
	}

	async onClose(): Promise<void> {
		this.contentEl.empty();
	}
}
