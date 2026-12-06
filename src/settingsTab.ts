import { App, PluginSettingTab, Setting, Notice, Modal } from 'obsidian';
import type GitSyncPlugin from './main';
import { AuthMethod } from './authManager';
import { PullStrategy } from './gitManager';
import { SafeExec } from './safeExec';
import { WizardModal } from './modals';
import { t, detectLocale, setLocale, LocaleCode } from './i18n';

export class GitSyncSettingTab extends PluginSettingTab {
	plugin: GitSyncPlugin;

	constructor(app: App, plugin: GitSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	private containsCredentials(url: string): boolean {
		if (!url) return false;
		return /https?:\/\/[^/\s]+@/.test(url);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl('h2', { text: t('settings.title') });

		new Setting(containerEl)
			.setName(t('command.setupWizard'))
			.setDesc(t('modal.wizard.doneHint'))
			.addButton(button =>
				button.setButtonText(t('command.setupWizard')).setCta().onClick(() => {
					new WizardModal(this.app, this.plugin).open();
				})
			);

		this.renderAuthSection(containerEl);
		this.renderRepoSection(containerEl);
		this.renderRemoteSection(containerEl);
		this.renderAutoSyncSection(containerEl);
		this.renderIgnoreSection(containerEl);
		this.renderNotificationSection(containerEl);
		this.renderLanguageSection(containerEl);
	}

	// ---------- 认证 ----------

	private renderAuthSection(containerEl: HTMLElement): void {
		containerEl.createEl('h3', { text: t('settings.authSection') });

		new Setting(containerEl)
			.setName(t('settings.authMethod'))
			.setDesc(t('settings.authMethodDesc'))
			.addDropdown(dropdown =>
				dropdown
					.addOption('credential-helper', t('settings.authCredentialHelper'))
					.addOption('ssh', t('settings.authSsh'))
					.addOption('https', t('settings.authHttps'))
					.setValue(this.plugin.settings.authMethod)
					.onChange(async (value: AuthMethod) => {
						this.plugin.settings.authMethod = value;
						await this.plugin.saveSettings();
						await this.plugin.applyAuthSettings();
						this.display();
					})
			);

		// 认证状态摘要
		const statusDiv = containerEl.createDiv();
		statusDiv.style.padding = '8px 10px';
		statusDiv.style.marginBottom = '12px';
		statusDiv.style.borderRadius = '5px';
		statusDiv.style.backgroundColor = 'var(--background-modifier-form-field)';
		statusDiv.style.fontSize = '0.9em';

		void (async () => {
			const hasSSH = await this.plugin.authManager.hasSSHKey();
			const helper = await this.plugin.authManager.hasCredentialHelper();
			statusDiv.empty();
			if (hasSSH) statusDiv.createEl('p', { text: t('auth.sshDetected'), cls: 'credential-status-ok' });
			if (helper) {
				statusDiv.createEl('p', {
					text: t('auth.credConfigured', { helper: 'credential.helper' }),
					cls: 'credential-status-ok',
				});
			}
			if (!hasSSH && !helper) {
				statusDiv.createEl('p', { text: t('auth.tip'), cls: 'credential-status-warning' });
			}
		})();

		switch (this.plugin.settings.authMethod) {
			case 'ssh':
				this.renderSshSettings(containerEl);
				break;
			case 'https':
			case 'token':
				this.renderHttpsSettings(containerEl);
				break;
			default:
				this.renderCredentialHelperSettings(containerEl);
		}

		this.renderConnectionTest(containerEl);
	}

	private renderSshSettings(containerEl: HTMLElement): void {
		void (async () => {
			const keys = await this.plugin.authManager.getSSHKeys();

			if (keys.length > 0) {
				new Setting(containerEl)
					.setName(t('auth.selectKey'))
					.setDesc(t('auth.selectKeyDesc'))
					.addDropdown(dropdown => {
						for (const key of keys) {
							dropdown.addOption(key.name, key.name + (key.hasPublic ? ` ${t('auth.keyWithPublic')}` : ''));
						}
						const current = this.plugin.settings.sshKeyName || keys[0].name;
						return dropdown.setValue(current).onChange(async value => {
							this.plugin.settings.sshKeyName = value;
							await this.plugin.saveSettings();
							await this.plugin.applyAuthSettings();
							this.display();
						});
					});

				const selected = keys.find(key => key.name === (this.plugin.settings.sshKeyName || keys[0].name));
				if (selected?.hasPublic) {
					void (async () => {
						const publicKey = await this.plugin.authManager.getSSHPublicKey(selected.name);
						if (!publicKey) return;
						const info = containerEl.createDiv();
						info.style.padding = '10px';
						info.style.marginTop = '8px';
						info.style.borderRadius = '5px';
						info.style.backgroundColor = 'var(--background-secondary)';
						info.createEl('h4', { text: t('auth.publicKeyTitle') });
						const pre = info.createEl('pre', { text: publicKey });
						pre.style.fontSize = '0.78em';
						pre.style.whiteSpace = 'pre-wrap';
						pre.style.wordBreak = 'break-all';
						const copyBtn = info.createEl('button', { text: t('auth.copyPublicKey') });
						copyBtn.onclick = async () => {
							await navigator.clipboard.writeText(publicKey);
							new Notice(t('auth.publicKeyCopied'));
						};
					})();
				}
			}

			new Setting(containerEl)
				.setName(t('auth.generateKey'))
				.setDesc(t('auth.generateKeyDesc'))
				.addButton(button =>
					button.setButtonText(t('auth.generateBtn')).setCta().onClick(() => {
						new GenerateSSHKeyModal(this.app, this.plugin).open();
					})
				);

			const sshTestContainer = containerEl.createDiv();
			sshTestContainer.style.marginTop = '8px';

			new Setting(sshTestContainer)
				.setName(t('auth.testSsh'))
				.setDesc(t('auth.testSshDesc'))
				.addButton(button =>
					button.setButtonText(t('auth.testSshBtn')).onClick(async () => {
						const host = this.plugin.authManager.detectGitHost(this.plugin.settings.gitRemoteUrl);
						button.setDisabled(true);
						button.setButtonText(t('settings.testing'));

						const previous = sshTestContainer.querySelector('.git-sync-ssh-result');
						if (previous) previous.remove();

						const result = await this.plugin.authManager.probeSsh(host);

						const resultDiv = sshTestContainer.createDiv({
							cls: 'git-sync-ssh-result connection-test-result',
						});
						resultDiv.classList.add(
							result.success ? 'connection-test-success' : 'connection-test-failed'
						);

						resultDiv.createEl('h4', {
							text: this.plugin.authManager.describeSshProbe(result, host),
						});

						const detailLines = [
							result.keyFingerprint
								? t('auth.keyFingerprint', { fp: result.keyFingerprint })
								: '',
							result.resolvedHost && result.resolvedHost !== host
								? t('auth.resolvedHost', { host: result.resolvedHost })
								: '',
							result.output,
						].filter(Boolean);

						if (detailLines.length > 0) {
							const pre = resultDiv.createEl('pre', { text: detailLines.join('\n\n') });
							pre.style.whiteSpace = 'pre-wrap';
							pre.style.fontSize = '0.8em';
							pre.style.wordBreak = 'break-all';

							const copyBtn = resultDiv.createEl('button', { text: t('modal.diagnosis.copy') });
							copyBtn.style.marginTop = '8px';
							copyBtn.onclick = async () => {
								await navigator.clipboard.writeText(detailLines.join('\n\n'));
								new Notice(t('common.copied'));
							};
						}

						button.setDisabled(false);
						button.setButtonText(t('auth.testSshBtn'));
					})
				);
		})();
	}

	private renderHttpsSettings(containerEl: HTMLElement): void {
		let username = this.plugin.settings.httpsUsername;
		let token = '';

		new Setting(containerEl)
			.setName(t('settings.httpsUser'))
			.setDesc(t('settings.httpsUserDesc'))
			.addText(text =>
				text.setValue(username).onChange(async value => {
					username = value;
					this.plugin.settings.httpsUsername = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName(t('settings.httpsToken'))
			.setDesc(t('settings.httpsTokenDesc'))
			.addText(text => {
				text.inputEl.type = 'password';
				text.setPlaceholder(this.plugin.getStoredToken() ? '••••••••' : 'ghp_xxx').onChange(value => {
					token = value;
				});
				return text;
			})
			.addButton(button =>
				button
					.setButtonText(t('settings.httpsSave'))
					.setCta()
					.onClick(async () => {
						if (!token) {
							new Notice(t('settings.httpsNeedToken'));
							return;
						}
						this.plugin.setStoredToken(token);
						this.plugin.settings.httpsUsername = username;
						await this.plugin.saveSettings();
						await this.plugin.applyAuthSettings();
						new Notice(t('settings.httpsSaved'));
						this.display();
					})
			)
			.addButton(button =>
				button.setButtonText(t('settings.clearCredentialBtn')).onClick(async () => {
					this.plugin.setStoredToken('');
					await this.plugin.applyAuthSettings();
					const host = this.plugin.authManager.extractHostFromUrl(this.plugin.settings.gitRemoteUrl);
					try {
						await this.plugin.authManager.rejectHttpsCredential(host);
					} catch {
						// 凭据管理器不支持清理时忽略
					}
					new Notice(t('settings.httpsCleared'));
					this.display();
				})
			);
	}

	private renderCredentialHelperSettings(containerEl: HTMLElement): void {
		void (async () => {
			const hasHelper = await this.plugin.authManager.hasCredentialHelper();

			if (!hasHelper) {
				new Setting(containerEl)
					.setName(t('auth.helperSetup'))
					.setDesc(t('auth.helperSetupDesc'))
					.addButton(button =>
						button.setButtonText(t('auth.helperSetupBtn')).setCta().onClick(async () => {
							await this.plugin.authManager.setupCredentialHelper();
							new Notice(t('auth.helperSetupDone'));
							this.display();
						})
					);
			}

			new Setting(containerEl)
				.setName(t('settings.checkCredential'))
				.setDesc(t('settings.checkCredentialDesc'))
				.addButton(button =>
					button.setButtonText(t('settings.checkCredentialBtn')).onClick(async () => {
						button.setDisabled(true);
						button.setButtonText(t('settings.checking'));
						const status = await this.plugin.authManager.checkCredentialStatus();
						const modal = new Modal(this.app);
						modal.contentEl.createEl('h3', { text: t('settings.checkCredential') });
						const body = modal.contentEl.createEl('pre', { text: status.details });
						body.style.whiteSpace = 'pre-wrap';
						body.style.fontSize = '0.85em';
						const closeBtn = modal.contentEl.createEl('button', { text: t('common.close') });
						closeBtn.style.marginTop = '12px';
						closeBtn.onclick = () => modal.close();
						modal.open();
						button.setDisabled(false);
						button.setButtonText(t('settings.checkCredentialBtn'));
					})
				);

			new Setting(containerEl)
				.setName(t('settings.clearCredential'))
				.setDesc(t('settings.clearCredentialDesc'))
				.addButton(button =>
					button.setButtonText(t('settings.clearCredentialBtn')).setWarning().onClick(async () => {
						const result = await this.plugin.authManager.clearCredentials();
						new Notice(result.message, result.success ? 5000 : 8000);
					})
				);
		})();
	}

	private renderConnectionTest(containerEl: HTMLElement): void {
		const container = containerEl.createDiv();
		container.style.marginTop = '10px';
		container.style.marginBottom = '15px';

		new Setting(container)
			.setName(t('settings.testConnection'))
			.setDesc(t('settings.testConnectionDesc'))
			.addButton(button =>
				button.setButtonText(t('settings.startTest')).setCta().onClick(async () => {
					button.setDisabled(true);
					button.setButtonText(t('settings.testing'));

					const previous = container.querySelector('.git-sync-test-result');
					if (previous) previous.remove();

					const result = await this.plugin.authManager.testConnection(
						this.plugin.settings.gitRemoteUrl,
						this.plugin.settings.authMethod
					);

					const resultDiv = container.createDiv({ cls: 'git-sync-test-result connection-test-result' });
					resultDiv.classList.add(result.success ? 'connection-test-success' : 'connection-test-failed');
					resultDiv.createEl('h4', { text: result.message });
					if (result.details) {
						const pre = resultDiv.createEl('pre', { text: result.details });
						pre.style.whiteSpace = 'pre-wrap';
						pre.style.fontSize = '0.82em';
					}

					button.setDisabled(false);
					button.setButtonText(t('settings.startTest'));
				})
			);
	}

	// ---------- 仓库 ----------

	private renderRepoSection(containerEl: HTMLElement): void {
		containerEl.createEl('h3', { text: t('settings.repoSection') });

		new Setting(containerEl)
			.setName(t('settings.repoRoot'))
			.setDesc(t('settings.repoRootDesc'))
			.addText(text => {
				text.setPlaceholder(t('settings.repoRootPlaceholder'))
					.setValue(this.plugin.settings.repoRootPath)
					.onChange(async value => {
						this.plugin.settings.repoRootPath = value;
						await this.plugin.saveSettings();
					});
				// 失焦时应用新路径，避免逐字符触发重初始化
				text.inputEl.addEventListener('blur', () => {
					this.plugin.reinitializeGitManager();
				});
				return text;
			})
			.addButton(button =>
				button
					.setButtonText(t('settings.repoApply'))
					.setTooltip(t('settings.repoApplyTooltip'))
					.setCta()
					.onClick(() => {
						this.plugin.reinitializeGitManager();
						new Notice(t('settings.repoApplied'));
						this.display();
					})
			);

		const infoDiv = containerEl.createDiv();
		infoDiv.style.padding = '10px';
		infoDiv.style.marginTop = '10px';
		infoDiv.style.borderRadius = '5px';
		infoDiv.style.backgroundColor = 'var(--background-modifier-form-field)';
		infoDiv.style.fontSize = '0.9em';

		const currentPath = this.plugin.settings.repoRootPath || t('settings.repoVaultRoot');
		infoDiv.createEl('p', { text: t('settings.repoCurrent', { path: currentPath }) });

		void (async () => {
			const isRepo = await this.plugin.gitManager.isGitRepository();
			if (!isRepo) {
				const warn = infoDiv.createEl('p', { text: t('settings.repoNotRepo') });
				warn.style.color = 'var(--text-warning)';
				const initBtn = infoDiv.createEl('button', { text: t('modal.sync.init') });
				initBtn.onclick = async () => {
					await this.plugin.initRepository();
					this.display();
				};
				return;
			}

			const ok = infoDiv.createEl('p', { text: t('settings.repoIsRepo') });
			ok.style.color = 'var(--text-success)';

			const branch = await this.plugin.gitManager.getCurrentBranch();
			const remote = await this.plugin.gitManager.getRemoteUrl();
			const stats = await this.plugin.gitManager.getChangeStats();

			infoDiv.createEl('p', { text: t('settings.repoBranch', { branch: branch || t('common.unknown') }) });
			infoDiv.createEl('p', {
				text: remote ? t('settings.repoRemote', { url: remote }) : t('settings.repoNoRemote'),
			});
			infoDiv.createEl('p', {
				text:
					stats.total > 0
						? t('settings.repoPending', {
								added: stats.added,
								modified: stats.modified,
								deleted: stats.deleted,
							})
						: t('settings.repoClean'),
			});
		})();
	}

	// ---------- 远程 ----------

	private renderRemoteSection(containerEl: HTMLElement): void {
		containerEl.createEl('hr');

		void (async () => {
			const currentRemote = await this.plugin.gitManager.getRemoteUrl();
			if (currentRemote) {
				const info = containerEl.createDiv();
				info.style.padding = '10px';
				info.style.marginBottom = '12px';
				info.style.borderRadius = '5px';
				info.style.backgroundColor = 'var(--background-modifier-form-field)';
				info.createEl('p', { text: t('settings.currentRemote') });
				const code = info.createEl('code', { text: currentRemote });
				code.style.wordBreak = 'break-all';
				code.style.fontSize = '0.85em';
				if (this.plugin.settings.gitRemoteUrl && currentRemote !== this.plugin.settings.gitRemoteUrl) {
					const warn = info.createEl('p', { text: t('settings.remoteMismatch') });
					warn.style.color = 'var(--text-warning)';
				}
			}
		})();

		new Setting(containerEl)
			.setName(t('settings.remoteUrl'))
			.setDesc(t('settings.remoteUrlDesc'))
			.addText(text =>
				text
					.setPlaceholder(t('settings.remoteUrlPlaceholder'))
					.setValue(this.plugin.settings.gitRemoteUrl)
					.onChange(async value => {
						this.plugin.settings.gitRemoteUrl = value.trim();
						await this.plugin.saveSettings();
						if (this.containsCredentials(value)) {
							new Notice(t('settings.credentialWarningBody'), 8000);
						}
					})
			)
			.addButton(button =>
				button
					.setButtonText(t('settings.applyRemote'))
					.setTooltip(t('settings.applyRemoteTooltip'))
					.setCta()
					.onClick(async () => {
						if (!this.plugin.settings.gitRemoteUrl) {
							new Notice(t('settings.needUrl'));
							return;
						}
						try {
							if (!(await this.plugin.gitManager.isGitRepository())) {
								new Notice(t('settings.repoNotRepo'));
								return;
							}
							await this.plugin.gitManager.addRemote(this.plugin.settings.gitRemoteUrl);
							await this.plugin.gitManager.setBranch(this.plugin.settings.gitBranch);
							new Notice(t('settings.remoteApplied'));
							this.display();
						} catch (error: unknown) {
							const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
							new Notice(t('settings.remoteFailed', { message }));
						}
					})
			);

		if (this.containsCredentials(this.plugin.settings.gitRemoteUrl)) {
			const warning = containerEl.createDiv();
			warning.style.padding = '10px';
			warning.style.marginTop = '8px';
			warning.style.borderRadius = '5px';
			warning.style.backgroundColor = 'var(--background-modifier-warning)';
			warning.createEl('strong', { text: t('settings.credentialWarningTitle') });
			const body = warning.createEl('p', { text: t('settings.credentialWarningBody') });
			body.style.whiteSpace = 'pre-wrap';
		}

		if (this.plugin.settings.authMethod === 'ssh' && this.plugin.settings.gitRemoteUrl.startsWith('https://')) {
			// 协议与认证方式不匹配：拉取/推送仍走 HTTPS，SSH 密钥不会生效
			const mismatch = containerEl.createDiv();
			mismatch.style.padding = '10px';
			mismatch.style.marginTop = '8px';
			mismatch.style.borderRadius = '5px';
			mismatch.style.backgroundColor = 'var(--background-modifier-warning)';
			const mismatchText = mismatch.createEl('p', { text: t('settings.schemeMismatch') });
			mismatchText.style.margin = '0';
			mismatchText.style.whiteSpace = 'pre-wrap';

			new Setting(containerEl)
				.setName(t('settings.convertSsh'))
				.setDesc(t('settings.convertSshDesc'))
				.addButton(button =>
					button.setButtonText(t('settings.convert')).setCta().onClick(async () => {
						const sshUrl = this.plugin.authManager.convertToSSH(this.plugin.settings.gitRemoteUrl);
						if (!sshUrl) {
							new Notice(t('settings.convertFailed'));
							return;
						}
						this.plugin.settings.gitRemoteUrl = sshUrl;
						await this.plugin.saveSettings();
						new Notice(t('settings.convertDone'));
						this.display();
					})
				);
		}

		new Setting(containerEl)
			.setName(t('settings.branch'))
			.setDesc(t('settings.branchDesc'))
			.addText(text =>
				text
					.setPlaceholder('main')
					.setValue(this.plugin.settings.gitBranch)
					.onChange(async value => {
						this.plugin.settings.gitBranch = value.trim() || 'main';
						await this.plugin.saveSettings();
					})
			);
	}

	// ---------- 自动同步 ----------

	private renderAutoSyncSection(containerEl: HTMLElement): void {
		containerEl.createEl('hr');
		containerEl.createEl('h3', { text: t('settings.autoSyncSection') });

		new Setting(containerEl)
			.setName(t('settings.autoCommit'))
			.setDesc(t('settings.autoCommitDesc'))
			.addToggle(toggle =>
				toggle.setValue(this.plugin.settings.autoCommit).onChange(async value => {
					this.plugin.settings.autoCommit = value;
					await this.plugin.saveSettings();
					this.plugin.startAutoCommitWatcher();
					this.display();
				})
			);

		if (this.plugin.settings.autoCommit) {
			new Setting(containerEl)
				.setName(t('settings.autoCommitDelay'))
				.setDesc(t('settings.autoCommitDelayDesc'))
				.addSlider(slider =>
					slider
						.setLimits(5, 300, 5)
						.setValue(this.plugin.settings.autoCommitDelay)
						.setDynamicTooltip()
						.onChange(async value => {
							this.plugin.settings.autoCommitDelay = value;
							await this.plugin.saveSettings();
							this.plugin.startAutoCommitWatcher();
						})
				);
		}

		new Setting(containerEl)
			.setName(t('settings.autoPush'))
			.setDesc(t('settings.autoPushDesc'))
			.addToggle(toggle =>
				toggle.setValue(this.plugin.settings.autoPush).onChange(async value => {
					this.plugin.settings.autoPush = value;
					await this.plugin.saveSettings();
					this.plugin.startAutoPush();
					this.display();
				})
			);

		if (this.plugin.settings.autoPush) {
			new Setting(containerEl)
				.setName(t('settings.autoInterval'))
				.setDesc(t('settings.autoIntervalDesc'))
				.addSlider(slider =>
					slider
						.setLimits(1, 120, 1)
						.setValue(this.plugin.settings.autoSyncInterval)
						.setDynamicTooltip()
						.onChange(async value => {
							this.plugin.settings.autoSyncInterval = value;
							await this.plugin.saveSettings();
							this.plugin.startAutoPush();
						})
				);
		}

		new Setting(containerEl)
			.setName(t('settings.pullBeforePush'))
			.setDesc(t('settings.pullBeforePushDesc'))
			.addToggle(toggle =>
				toggle.setValue(this.plugin.settings.pullBeforePush).onChange(async value => {
					this.plugin.settings.pullBeforePush = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName(t('settings.pullStrategy'))
			.setDesc(t('settings.pullStrategyDesc'))
			.addDropdown(dropdown =>
				dropdown
					.addOption('merge', t('settings.pullMerge'))
					.addOption('rebase', t('settings.pullRebase'))
					.addOption('ff-only', t('settings.pullFfOnly'))
					.setValue(this.plugin.settings.pullStrategy)
					.onChange(async (value: PullStrategy) => {
						this.plugin.settings.pullStrategy = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName(t('settings.commitTemplate'))
			.setDesc(t('settings.commitTemplateDesc'))
			.addText(text =>
				text
					.setPlaceholder('vault backup: {{date}}')
					.setValue(this.plugin.settings.commitMessageTemplate)
					.onChange(async value => {
						this.plugin.settings.commitMessageTemplate = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName(t('settings.showStatusBar'))
			.setDesc(t('settings.showStatusBarDesc'))
			.addToggle(toggle =>
				toggle.setValue(this.plugin.settings.showStatusBar).onChange(async value => {
					this.plugin.settings.showStatusBar = value;
					await this.plugin.saveSettings();
					await this.plugin.updateStatusBar();
				})
			);
	}

	// ---------- 忽略规则 ----------

	private renderIgnoreSection(containerEl: HTMLElement): void {
		containerEl.createEl('hr');
		containerEl.createEl('h3', { text: t('settings.ignoreSection') });
		containerEl.createEl('p', { text: t('settings.ignoreDesc'), cls: 'setting-item-description' });

		let value = '';
		new Setting(containerEl)
			.setName(t('settings.ignoreAdd'))
			.addText(text =>
				text.setPlaceholder(t('settings.ignoreAddPlaceholder')).onChange(input => {
					value = input;
				})
			)
			.addButton(button =>
				button.setButtonText(t('common.apply')).onClick(async () => {
					if (!value.trim()) return;
					try {
						await this.plugin.ignorePath(value.trim());
						this.display();
					} catch (error: unknown) {
						const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
						new Notice(t('notice.ignoreFailed', { message }));
					}
				})
			)
			.addButton(button =>
				button.setButtonText(t('settings.ignoreApplyDefault')).setCta().onClick(async () => {
					const result = await this.plugin.gitManager.ensureDefaultIgnoreRules();
					new Notice(
						result.added.length > 0
							? t('settings.ignoreApplied')
							: t('settings.ignoreExists')
					);
					this.display();
				})
			);

		void (async () => {
			const content = await this.plugin.gitManager.readGitignore();
			if (!content.trim()) return;
			const pre = containerEl.createEl('pre', { text: content });
			pre.style.maxHeight = '180px';
			pre.style.overflow = 'auto';
			pre.style.fontSize = '0.8em';
			pre.style.padding = '8px';
			pre.style.backgroundColor = 'var(--background-secondary)';
			pre.style.borderRadius = '5px';
		})();
	}

	// ---------- 通知与日志 ----------

	private renderNotificationSection(containerEl: HTMLElement): void {
		containerEl.createEl('hr');
		containerEl.createEl('h3', { text: t('settings.notificationSection') });

		new Setting(containerEl)
			.setName(t('settings.notifyOnFailure'))
			.setDesc(t('settings.notifyOnFailureDesc'))
			.addToggle(toggle =>
				toggle.setValue(this.plugin.settings.notifyOnFailure).onChange(async value => {
					this.plugin.settings.notifyOnFailure = value;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName(t('settings.largeFileThreshold'))
			.setDesc(t('settings.largeFileThresholdDesc'))
			.addSlider(slider =>
				slider
					.setLimits(5, 500, 5)
					.setValue(this.plugin.settings.largeFileThresholdMB)
					.setDynamicTooltip()
					.onChange(async value => {
						this.plugin.settings.largeFileThresholdMB = value;
						await this.plugin.saveSettings();
					})
			);

		containerEl.createEl('h3', { text: t('settings.logSection') });
		containerEl.createEl('p', { text: t('settings.logDesc'), cls: 'setting-item-description' });

		const logDiv = containerEl.createDiv();
		logDiv.style.maxHeight = '160px';
		logDiv.style.overflow = 'auto';
		logDiv.style.fontSize = '0.8em';
		logDiv.style.fontFamily = 'var(--font-monospace)';
		logDiv.style.padding = '8px';
		logDiv.style.backgroundColor = 'var(--background-secondary)';
		logDiv.style.borderRadius = '5px';

		const renderLog = () => {
			logDiv.empty();
			const entries = this.plugin.getLogEntries();
			if (entries.length === 0) {
				logDiv.createEl('p', { text: t('common.none') });
				return;
			}
			for (const entry of entries) {
				logDiv.createEl('div', {
					text: `${entry.time}  ${entry.operation}  ${entry.status}${entry.detail ? '  ' + entry.detail : ''}`,
				});
			}
		};
		renderLog();

		new Setting(containerEl)
			.addButton(button =>
				button.setButtonText(t('settings.logExport')).setCta().onClick(async () => {
					await this.plugin.exportDiagnostics();
				})
			)
			.addButton(button =>
				button.setButtonText(t('settings.logClear')).onClick(() => {
					this.plugin.clearLog();
					renderLog();
				})
			)
			.addButton(button =>
				button.setButtonText(t('common.refresh')).onClick(() => renderLog())
			);
	}

	// ---------- 语言 ----------

	private renderLanguageSection(containerEl: HTMLElement): void {
		containerEl.createEl('hr');

		new Setting(containerEl)
			.setName(t('settings.language'))
			.setDesc(t('settings.languageDesc'))
			.addDropdown(dropdown =>
				dropdown
					.addOption('auto', t('settings.languageAuto'))
					.addOption('zh', '中文')
					.addOption('en', 'English')
					.setValue(this.plugin.settings.language)
					.onChange(async value => {
						this.plugin.settings.language = value as 'auto' | LocaleCode;
						await this.plugin.saveSettings();
						if (value === 'auto') {
							setLocale(detectLocale(window.localStorage.getItem('language')));
						} else {
							setLocale(value as LocaleCode);
						}
						this.display();
					})
			);
	}
}

/** 生成 SSH 密钥 */
class GenerateSSHKeyModal extends Modal {
	private plugin: GitSyncPlugin;
	private email = '';
	private keyType: 'ed25519' | 'rsa' = 'ed25519';

	constructor(app: App, plugin: GitSyncPlugin) {
		super(app);
		this.plugin = plugin;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: t('auth.keyModalTitle') });

		new Setting(contentEl)
			.setName(t('auth.keyEmail'))
			.setDesc(t('auth.keyEmailDesc'))
			.addText(text =>
				text.setPlaceholder('your@email.com').onChange(value => {
					this.email = value.trim();
				})
			);

		new Setting(contentEl)
			.setName(t('auth.keyType'))
			.setDesc(t('auth.keyTypeDesc'))
			.addDropdown(dropdown =>
				dropdown
					.addOption('ed25519', t('auth.keyTypeEd25519'))
					.addOption('rsa', t('auth.keyTypeRsa'))
					.setValue(this.keyType)
					.onChange((value: 'ed25519' | 'rsa') => {
						this.keyType = value;
					})
			);

		const buttons = contentEl.createDiv();
		buttons.style.display = 'flex';
		buttons.style.gap = '10px';
		buttons.style.marginTop = '16px';

		const cancel = buttons.createEl('button', { text: t('common.cancel') });
		cancel.onclick = () => this.close();

		const generate = buttons.createEl('button', { text: t('auth.generateBtn') });
		generate.classList.add('mod-cta');
		generate.onclick = async () => {
			if (!this.email) {
				new Notice(t('auth.needEmail'));
				return;
			}
			try {
				const keyName = await this.plugin.authManager.generateSSHKey(this.email, this.keyType);
				this.plugin.settings.sshKeyName = keyName;
				await this.plugin.saveSettings();
				await this.plugin.applyAuthSettings();

				const publicKey = await this.plugin.authManager.getSSHPublicKey(keyName);
				contentEl.empty();
				contentEl.createEl('h2', { text: t('auth.keyGenerated') });
				contentEl.createEl('p', { text: t('auth.keyGeneratedHint') });
				if (publicKey) {
					const pre = contentEl.createEl('pre', { text: publicKey });
					pre.style.fontSize = '0.8em';
					pre.style.whiteSpace = 'pre-wrap';
					pre.style.wordBreak = 'break-all';
					const copy = contentEl.createEl('button', { text: t('auth.copyPublicKey') });
					copy.onclick = async () => {
						await navigator.clipboard.writeText(publicKey);
						new Notice(t('auth.publicKeyCopied'));
					};
				}
				const close = contentEl.createEl('button', { text: t('common.close') });
				close.style.marginLeft = '10px';
				close.onclick = () => {
					this.close();
					new Notice(t('auth.keyReopen'));
				};
			} catch (error: unknown) {
				const message = SafeExec.sanitizeErrorMessage(error instanceof Error ? error.message : '');
				new Notice(t('auth.keyFailed', { message }));
			}
		};
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

