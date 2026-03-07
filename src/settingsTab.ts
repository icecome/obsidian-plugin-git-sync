import { App, Modal, PluginSettingTab, Setting, Notice, Platform, MarkdownRenderer } from 'obsidian';
import GitSyncPlugin from './main';
import { AuthMethod } from './authManager';
import { SafeExec } from './safeExec';

export class GitSyncSettingTab extends PluginSettingTab {
	plugin: GitSyncPlugin;

	constructor(app: App, plugin: GitSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	/**
	 * 检测 URL 中是否包含凭据
	 */
	private containsCredentials(url: string): boolean {
		if (!url) return false;
		
		if (url.match(/https?:\/\/[^:]+:[^@]+@/)) {
			return true;
		}
		
		if (url.match(/https?:\/\/[^@]+@/)) {
			return true;
		}
		
		return false;
	}

	async display(): Promise<void> {
		const { containerEl } = this;

		containerEl.empty();

		containerEl.createEl('h2', { text: 'Git Sync 设置' });

		// 身份验证方式选择
		containerEl.createEl('h3', { text: '🔐 身份验证设置', cls: 'setting-item-heading' });
		
		// 认证方式选择
		new Setting(containerEl)
			.setName('认证方式')
			.setDesc('选择 Git 身份验证方式')
			.addDropdown(dropdown => dropdown
				.addOption('credential-helper', 'Git 凭据管理器（推荐）')
				.addOption('ssh', 'SSH 密钥')
				.addOption('https', 'HTTPS（手动输入）')
				.setValue(this.plugin.settings.authMethod)
				.onChange(async (value: AuthMethod) => {
					this.plugin.settings.authMethod = value;
					await this.plugin.saveSettings();
					this.display(); // 重新渲染
				}));

		// 显示认证状态提示（SSH密钥/凭据管理器）
		await this.displayAuthStatus(containerEl);

		// 根据认证方式显示不同的配置
		if (this.plugin.settings.authMethod === 'ssh') {
			this.displaySSHSettings(containerEl);
		} else if (this.plugin.settings.authMethod === 'credential-helper') {
			this.displayCredentialHelperSettings(containerEl);
		}

		containerEl.createEl('hr');

		// 仓库根目录设置
		containerEl.createEl('h3', { text: '📁 仓库根目录设置', cls: 'setting-item-heading' });
		
		// Git 仓库根目录输入框（放在标题下方）
		new Setting(containerEl)
			.setName('Git 仓库根目录')
			.setDesc('相对于 vault 根目录的路径（留空表示使用 vault 根目录）')
			.addText(text => text
				.setPlaceholder('例如：notes 或 documents/git-repo')
				.setValue(this.plugin.settings.repoRootPath)
				.onChange(async (value) => {
					this.plugin.settings.repoRootPath = value;
					await this.plugin.saveSettings();
				}))
			.addButton(button => button
				.setButtonText('应用')
				.setTooltip('应用新的仓库路径设置')
				.setCta()
				.onClick(async () => {
					this.plugin.reinitializeGitManager();
					new Notice('✅ 已应用新的仓库路径');
					this.display();
				}));
		
		// 显示当前仓库路径信息和状态（放在输入框下方）
		const currentRepoPath = this.plugin.settings.repoRootPath || '（vault 根目录）';
		const repoInfoDiv = containerEl.createDiv('repo-path-info');
		repoInfoDiv.style.padding = '10px';
		repoInfoDiv.style.marginTop = '15px';
		repoInfoDiv.style.backgroundColor = 'var(--background-modifier-form-field)';
		repoInfoDiv.style.borderRadius = '5px';
		repoInfoDiv.style.fontSize = '0.9em';
		
		// 路径和初始化按钮放在同一行
		const pathRow = repoInfoDiv.createDiv('path-row');
		pathRow.style.display = 'flex';
		pathRow.style.alignItems = 'center';
		pathRow.style.justifyContent = 'space-between';
		pathRow.style.flexWrap = 'wrap';
		pathRow.style.gap = '10px';
		
		const pathText = pathRow.createEl('p', { 
			text: `📂 当前 Git 仓库路径：${currentRepoPath}`,
			cls: 'setting-item-heading'
		});
		pathText.style.margin = '0';
		
		// 检查当前路径是否是 Git 仓库
		const isRepo = await this.plugin.gitManager.isGitRepository();
		
		if (!isRepo) {
			const initBtn = pathRow.createEl('button', { text: '🔧 初始化 Git 仓库' });
			initBtn.onclick = async () => {
				try {
					await this.plugin.initRepository();
					this.display();
				} catch (error: any) {
					new Notice('❌ 初始化失败: ' + SafeExec.sanitizeErrorMessage(error.message));
				}
			};
		}
		
		// 状态信息
		if (isRepo) {
			const statusEl = repoInfoDiv.createEl('p', { text: '✅ 当前路径已是 Git 仓库' });
			statusEl.style.color = 'var(--text-success)';
			statusEl.style.marginTop = '10px';
			statusEl.style.marginBottom = '0';
			
			// 显示更多仓库信息
			try {
				const currentBranch = await this.plugin.gitManager.getCurrentBranch();
				const remoteUrl = await this.plugin.gitManager.getRemoteUrl();
				const changeStats = await this.plugin.gitManager.getChangeStats();
				
				const detailsDiv = repoInfoDiv.createDiv('repo-details');
				detailsDiv.style.marginTop = '10px';
				detailsDiv.style.fontSize = '0.85em';
				detailsDiv.style.color = 'var(--text-muted)';
				
				detailsDiv.createEl('p', { text: `🌿 当前分支：${currentBranch || '未知'}` });
				if (remoteUrl) {
					detailsDiv.createEl('p', { text: `📡 远程仓库：${remoteUrl}` });
				} else {
					detailsDiv.createEl('p', { text: '⚠️ 未配置远程仓库' });
				}
				
				if (changeStats.added + changeStats.modified + changeStats.deleted > 0) {
					detailsDiv.createEl('p', { 
						text: `📝 待提交：新增 ${changeStats.added}，修改 ${changeStats.modified}，删除 ${changeStats.deleted}` 
					});
				} else {
					detailsDiv.createEl('p', { text: '✓ 没有待提交的更改' });
				}
			} catch (e) {
				// 忽略错误
			}
		} else {
			const statusEl = repoInfoDiv.createEl('p', { text: '⚠️ 当前路径不是 Git 仓库，请先初始化' });
			statusEl.style.color = 'var(--text-warning)';
			statusEl.style.marginTop = '10px';
			statusEl.style.marginBottom = '0';
		}

		containerEl.createEl('hr');

		// 显示当前 Git 配置的远程仓库地址
		const currentRemoteUrl = await this.plugin.gitManager.getRemoteUrl();
		if (currentRemoteUrl) {
			const remoteInfoDiv = containerEl.createDiv('current-remote-info');
			remoteInfoDiv.style.padding = '10px';
			remoteInfoDiv.style.marginBottom = '15px';
			remoteInfoDiv.style.backgroundColor = 'var(--background-modifier-form-field)';
			remoteInfoDiv.style.borderRadius = '5px';
			remoteInfoDiv.style.fontSize = '0.9em';
			
			remoteInfoDiv.createEl('p', { 
				text: `📡 当前 Git 配置的远程仓库：`,
				cls: 'setting-item-heading'
			});
			
			const urlEl = remoteInfoDiv.createEl('code', { 
				text: currentRemoteUrl,
				cls: 'remote-url-display'
			});
			urlEl.style.wordBreak = 'break-all';
			urlEl.style.fontSize = '0.85em';
			
			// 检查设置中的 URL 和 Git 配置是否一致
			if (currentRemoteUrl !== this.plugin.settings.gitRemoteUrl && this.plugin.settings.gitRemoteUrl) {
				const warningEl = remoteInfoDiv.createEl('p', { 
					text: '⚠️ 警告：设置中的 URL 与 Git 配置不一致，点击下方"应用并更新"按钮同步',
					cls: 'remote-url-warning'
				});
				warningEl.style.color = 'var(--text-warning)';
				warningEl.style.marginTop = '8px';
			}
		}

		// 远程仓库 URL
		new Setting(containerEl)
			.setName('远程仓库 URL')
			.setDesc('Git 远程仓库的 URL（支持 HTTPS 或 SSH 格式）')
			.addText(text => text
				.setPlaceholder('https://github.com/username/repo.git 或 git@github.com:username/repo.git')
				.setValue(this.plugin.settings.gitRemoteUrl)
				.onChange(async (value) => {
					this.plugin.settings.gitRemoteUrl = value;
					await this.plugin.saveSettings();
					
					if (this.containsCredentials(value)) {
						new Notice('⚠️ 警告：URL 中包含凭据，存在安全风险！建议使用凭据管理器或 SSH', 8000);
					}
					
					if (value.startsWith('https://') && this.plugin.settings.authMethod === 'ssh') {
						const sshUrl = this.plugin.authManager.convertToSSH(value);
						if (sshUrl) {
							new Notice(`💡 提示：SSH 格式为 ${sshUrl}`);
						}
					}
				}))
			.addButton(button => button
				.setButtonText('应用并更新')
				.setTooltip('将设置中的 URL 和分支应用到 Git 配置')
				.setCta()
				.onClick(async () => {
					if (!this.plugin.settings.gitRemoteUrl) {
						new Notice('❌ 请先输入远程仓库 URL');
						return;
					}
					
					if (this.containsCredentials(this.plugin.settings.gitRemoteUrl)) {
						new Notice('⚠️ 警告：URL 中包含凭据，存在安全风险！', 8000);
					}
					
					try {
						const isRepo = await this.plugin.gitManager.isGitRepository();
						if (!isRepo) {
							new Notice('❌ 当前路径不是 Git 仓库，请先初始化');
							return;
						}
						
						await this.plugin.gitManager.addRemote(this.plugin.settings.gitRemoteUrl);
						await this.plugin.gitManager.setBranch(this.plugin.settings.gitBranch);
						
						new Notice('✅ 远程仓库 URL 和分支已更新到 Git 配置');
						this.display();
					} catch (error: any) {
						new Notice('❌ 更新失败: ' + SafeExec.sanitizeErrorMessage(error.message));
					}
				}));
		
		// 检测 URL 中是否包含凭据并显示警告
		if (this.containsCredentials(this.plugin.settings.gitRemoteUrl)) {
			const warningDiv = containerEl.createDiv('credential-warning');
			warningDiv.style.padding = '10px';
			warningDiv.style.marginTop = '10px';
			warningDiv.style.backgroundColor = 'var(--background-modifier-warning)';
			warningDiv.style.borderRadius = '5px';
			warningDiv.style.color = 'var(--text-warning)';
			warningDiv.createEl('strong', { text: '⚠️ 安全警告' });
			warningDiv.createEl('p', { 
				text: 'URL 中包含凭据（用户名/密码或 Token），这存在安全风险：\n• 凭据会以明文形式存储在配置文件中\n• 其他应用或用户可能读取到凭据\n• 建议使用凭据管理器或 SSH 方式认证'
			});
		}

		// 如果是 SSH 方式，显示 URL 转换按钮
		if (this.plugin.settings.authMethod === 'ssh' && this.plugin.settings.gitRemoteUrl.startsWith('https://')) {
			new Setting(containerEl)
				.setName('转换为 SSH URL')
				.setDesc('将 HTTPS URL 转换为 SSH 格式')
				.addButton(button => button
					.setButtonText('转换')
					.setCta()
					.onClick(async () => {
						const sshUrl = this.plugin.authManager.convertToSSH(this.plugin.settings.gitRemoteUrl);
						if (sshUrl) {
							this.plugin.settings.gitRemoteUrl = sshUrl;
							await this.plugin.saveSettings();
							this.display();
							new Notice('✅ 已转换为 SSH URL');
						} else {
							new Notice('❌ 无法转换此 URL');
						}
					}));
		}

		// 分支设置
		new Setting(containerEl)
			.setName('分支名称')
			.setDesc('Git 分支名称（默认 main）')
			.addText(text => text
				.setPlaceholder('main')
				.setValue(this.plugin.settings.gitBranch)
				.onChange(async (value) => {
					this.plugin.settings.gitBranch = value || 'main';
					await this.plugin.saveSettings();
				}));

		// 凭据管理器设置（如果是凭据管理器方式）
		if (this.plugin.settings.authMethod === 'credential-helper') {
			containerEl.createEl('hr');
			containerEl.createEl('h3', { text: '🔑 凭据管理器设置', cls: 'setting-item-heading' });
			
			new Setting(containerEl)
				.setName('检查凭据状态')
				.setDesc('查看 Git 凭据管理器的状态和已存储的凭据')
				.addButton(button => button
					.setButtonText('检查凭据')
					.onClick(async () => {
						button.setDisabled(true);
						button.setButtonText('检查中...');
						
						const status = await this.plugin.authManager.checkCredentialStatus();
						
						// 显示结果
						const modal = new Modal(this.app);
						const { contentEl } = modal;
						
						contentEl.createEl('h3', { text: '🔑 Git 凭据状态' });
						
						const resultDiv = contentEl.createDiv();
						resultDiv.style.whiteSpace = 'pre-wrap';
						resultDiv.style.fontFamily = 'monospace';
						resultDiv.style.fontSize = '0.85em';
						resultDiv.style.lineHeight = '1.6';
						resultDiv.style.padding = '10px';
						resultDiv.style.backgroundColor = 'var(--background-secondary)';
						resultDiv.style.borderRadius = '5px';
						resultDiv.textContent = status.details;
						
						const closeBtn = contentEl.createEl('button', { text: '关闭' });
						closeBtn.style.marginTop = '15px';
						closeBtn.onclick = () => modal.close();
						
						modal.open();
						
						button.setDisabled(false);
						button.setButtonText('检查凭据');
					}));
			
			new Setting(containerEl)
				.setName('清除凭据')
				.setDesc('清除已存储的 Git 凭据（用于测试无凭据情况）')
				.addButton(button => button
					.setButtonText('清除凭据')
					.setWarning()
					.onClick(async () => {
						const result = await this.plugin.authManager.clearCredentials();
						new Notice(result.message, result.success ? 5000 : 3000);
					}));
		}

		// 连接测试按钮和结果显示区域
		const testConnectionContainer = containerEl.createDiv('test-connection-container');
		testConnectionContainer.style.marginTop = '15px';
		testConnectionContainer.style.marginBottom = '15px';
		
		new Setting(testConnectionContainer)
			.setName('🌐 测试连接')
			.setDesc('测试与远程仓库的连接，检查网络环境和认证配置')
			.addButton(button => button
				.setButtonText('开始测试')
				.setCta()
				.onClick(async () => {
					// 显示加载状态
					button.setDisabled(true);
					button.setButtonText('测试中...');
					
					// 清除之前的结果
					const existingResult = testConnectionContainer.querySelector('.connection-test-result');
					if (existingResult) {
						existingResult.remove();
					}
					
					// 显示加载中提示
					const loadingDiv = testConnectionContainer.createDiv('connection-test-result connection-test-loading');
					loadingDiv.createEl('h4', { text: '🔄 正在测试连接...' });
					loadingDiv.createEl('p', { text: '请稍候，正在检查网络环境和仓库连接...' });
					
					// 执行测试
					const result = await this.plugin.authManager.testConnection(
						this.plugin.settings.gitRemoteUrl,
						this.plugin.settings.authMethod
					);
					
					// 移除加载提示
					loadingDiv.remove();
					
					// 显示结果
					const resultDiv = testConnectionContainer.createDiv('connection-test-result');
					resultDiv.classList.add(result.success ? 'connection-test-success' : 'connection-test-failed');
					
					resultDiv.createEl('h4', { text: result.message });
					
					if (result.details) {
						const detailsEl = resultDiv.createEl('pre', { text: result.details });
						detailsEl.style.marginTop = '10px';
						detailsEl.style.fontSize = '0.85em';
						detailsEl.style.whiteSpace = 'pre-wrap';
					}
					
					button.setDisabled(false);
					button.setButtonText('开始测试');
				}));

		containerEl.createEl('hr');

		// 自动同步设置
		containerEl.createEl('h3', { text: '⚙️ 自动同步设置', cls: 'setting-item-heading' });

		new Setting(containerEl)
			.setName('启用自动同步')
			.setDesc('定时自动同步到远程仓库')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoSync)
				.onChange(async (value) => {
					this.plugin.settings.autoSync = value;
					await this.plugin.saveSettings();
					if (value) {
						this.plugin.startAutoSync();
					} else {
						this.plugin.stopAutoSync();
					}
					this.display();
				}));

		if (this.plugin.settings.autoSync) {
			new Setting(containerEl)
				.setName('同步间隔')
				.setDesc('自动同步的时间间隔（分钟）')
				.addSlider(slider => slider
					.setLimits(5, 120, 5)
					.setValue(this.plugin.settings.autoSyncInterval)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.autoSyncInterval = value;
						await this.plugin.saveSettings();
					}));
		}

		new Setting(containerEl)
			.setName('推送前拉取')
			.setDesc('推送前自动拉取远程更改（避免冲突）')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.pullBeforePush)
				.onChange(async (value) => {
					this.plugin.settings.pullBeforePush = value;
					await this.plugin.saveSettings();
				}));

		// 提交信息模板
		new Setting(containerEl)
			.setName('提交信息模板')
			.setDesc('{{date}} 会被替换为当前时间')
			.addText(text => text
				.setPlaceholder('vault backup: {{date}}')
				.setValue(this.plugin.settings.commitMessageTemplate)
				.onChange(async (value) => {
					this.plugin.settings.commitMessageTemplate = value;
					await this.plugin.saveSettings();
				}));

		// 状态栏设置
		new Setting(containerEl)
			.setName('显示状态栏')
			.setDesc('在状态栏显示 Git 同步状态')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.showStatusBar)
				.onChange(async (value) => {
					this.plugin.settings.showStatusBar = value;
					await this.plugin.saveSettings();
					this.plugin.updateStatusBar();
				}));
	}

	/**
	 * 显示认证状态（SSH密钥/凭据管理器）- 放在认证方式下方
	 */
	async displayAuthStatus(containerEl: HTMLElement): Promise<void> {
		const status = await this.plugin.authManager.getCredentialHelperStatus();
		const hasSSH = await this.plugin.authManager.hasSSHKey();

		const div = containerEl.createDiv('auth-status');
		div.style.padding = '10px';
		div.style.marginTop = '10px';
		div.style.marginBottom = '15px';
		div.style.backgroundColor = 'var(--background-modifier-form-field)';
		div.style.borderRadius = '5px';
		div.style.fontSize = '0.9em';

		if (hasSSH) {
			const sshEl = div.createEl('p', { text: '✅ 检测到 SSH 密钥，推荐使用 SSH 方式' });
			sshEl.style.color = 'var(--text-success)';
			sshEl.style.margin = '0';
		}
		
		if (status.configured) {
			const credEl = div.createEl('p', { 
				text: `✅ 已配置凭据管理器：${status.helper}` 
			});
			credEl.style.color = 'var(--text-success)';
			credEl.style.margin = hasSSH ? '5px 0 0 0' : '0';
		}
		
		if (!hasSSH && !status.configured) {
			const tipEl = div.createEl('p', { 
				text: '💡 建议配置 Git 凭据管理器或 SSH 密钥以提高安全性' 
			});
			tipEl.style.color = 'var(--text-muted)';
			tipEl.style.margin = '0';
		}
	}

	/**
	 * 显示 SSH 设置
	 */
	async displaySSHSettings(containerEl: HTMLElement): Promise<void> {
		const sshKeys = await this.plugin.authManager.getSSHKeys();
		
		// SSH 密钥选择
		if (sshKeys.length > 0) {
			new Setting(containerEl)
				.setName('选择 SSH 密钥')
				.setDesc('选择要使用的 SSH 私钥')
				.addDropdown(dropdown => {
					sshKeys.forEach(key => {
						dropdown.addOption(key.name, key.name + (key.hasPublic ? ' (有公钥)' : ''));
					});
					return dropdown
						.setValue(this.plugin.settings.sshKeyName || sshKeys[0].name)
						.onChange(async (value) => {
							this.plugin.settings.sshKeyName = value;
							await this.plugin.saveSettings();
							this.display();
						});
				});

			// 显示公钥内容
			const selectedKey = sshKeys.find(k => k.name === (this.plugin.settings.sshKeyName || sshKeys[0].name));
			if (selectedKey && selectedKey.hasPublic) {
				const publicKeyContent = await this.plugin.authManager.getSSHPublicKey(selectedKey.name);
				if (publicKeyContent) {
					const keyInfo = containerEl.createDiv('ssh-key-info');
					keyInfo.style.padding = '10px';
					keyInfo.style.marginTop = '10px';
					keyInfo.style.backgroundColor = 'var(--background-secondary)';
					keyInfo.style.borderRadius = '5px';
					
					keyInfo.createEl('h4', { text: '公钥内容（请添加到 Git 平台）：', cls: 'setting-item-heading' });
					
					const keyText = keyInfo.createEl('pre', { text: publicKeyContent });
					keyText.style.fontSize = '0.8em';
					keyText.style.overflow = 'auto';
					keyText.style.whiteSpace = 'pre-wrap';
					keyText.style.wordBreak = 'break-all';
					
					const copyBtn = keyInfo.createEl('button', { text: '📋 复制公钥' });
					copyBtn.style.marginTop = '10px';
					copyBtn.onclick = () => {
						navigator.clipboard.writeText(publicKeyContent);
						new Notice('✅ 公钥已复制到剪贴板');
					};
				}
			}
			
			// 添加生成新密钥选项
			new Setting(containerEl)
				.setName('生成新 SSH 密钥')
				.setDesc('生成新的 SSH 密钥对用于 Git 认证')
				.addButton(button => button
					.setButtonText('生成密钥')
					.setCta()
					.onClick(async () => {
						new GenerateSSHKeyModal(this.app, this.plugin).open();
					}));
		} else {
			// 没有 SSH 密钥，显示生成按钮
			new Setting(containerEl)
				.setName('生成 SSH 密钥')
				.setDesc('生成新的 SSH 密钥对用于 Git 认证')
				.addButton(button => button
					.setButtonText('生成密钥')
					.setCta()
					.onClick(async () => {
						new GenerateSSHKeyModal(this.app, this.plugin).open();
					}));
		}

		// SSH 连接测试
		new Setting(containerEl)
			.setName('测试 SSH 连接')
			.setDesc('测试与 Git 平台的 SSH 连接')
			.addButton(button => button
				.setButtonText('测试连接')
				.onClick(async () => {
					const host = this.plugin.authManager.detectGitHost(this.plugin.settings.gitRemoteUrl);
					new Notice(`🔄 正在测试与 ${host} 的连接...`);
					const success = await this.plugin.authManager.testSSHConnection(host);
					if (success) {
						new Notice('✅ SSH 连接成功！');
					} else {
						new Notice('❌ SSH 连接失败，请检查密钥配置');
						
						// 显示帮助信息
						const modal = new Modal(this.plugin.app);
						const { contentEl } = modal;
						
						contentEl.createEl('h3', { text: '❌ SSH 连接测试失败' });
						
						const infoDiv = contentEl.createDiv();
						infoDiv.style.padding = '10px';
						infoDiv.style.backgroundColor = 'var(--background-secondary)';
						infoDiv.style.borderRadius = '5px';
						infoDiv.style.marginBottom = '15px';
						
						infoDiv.createEl('p', { 
							text: '插件中的 SSH 测试失败，但终端可能正常工作。',
							cls: 'setting-item-description'
						});
						
						infoDiv.createEl('p', { 
							text: '可能的原因：',
							cls: 'setting-item-heading'
						});
						
						const reasons = [
							'1. Obsidian 无法访问终端的 ssh-agent',
							'2. 环境变量不同（如 HOME、SSH_AUTH_SOCK）',
							'3. Windows 下 Git Bash 和 CMD/PowerShell 环境不同',
							'4. SSH 配置文件路径问题'
						];
						
						const ul = infoDiv.createEl('ul');
						reasons.forEach(reason => {
							ul.createEl('li', { text: reason });
						});
						
						contentEl.createEl('p', { 
							text: '建议操作：',
							cls: 'setting-item-heading'
						});
						
						const solutions = [
							'1. 运行下方的"🖥️ 环境诊断"查看环境差异',
							'2. 运行"🔍 SSH 详细诊断"检查密钥状态',
							'3. 创建 ~/.ssh/config 文件指定密钥路径',
							'4. 或者切换到 HTTPS 认证方式'
						];
						
						solutions.forEach(sol => {
							const p = contentEl.createEl('p', { text: sol });
							p.style.margin = '5px 0';
						});
						
						const closeBtn = contentEl.createEl('button', { text: '关闭' });
						closeBtn.style.marginTop = '15px';
						closeBtn.onclick = () => modal.close();
						
						modal.open();
					}
				}));

		// 环境诊断
		new Setting(containerEl)
			.setName('🖥️ 环境诊断')
			.setDesc('检查 Obsidian 环境与终端环境的差异')
			.addButton(button => button
				.setButtonText('运行诊断')
				.onClick(async () => {
					const diagnosis = await this.plugin.authManager.diagnoseEnvironment();
					
					const modal = new Modal(this.app);
					const { contentEl } = modal;
					
					contentEl.createEl('h3', { text: '🖥️ 环境诊断结果' });
					
					const resultDiv = contentEl.createDiv();
					resultDiv.style.whiteSpace = 'pre-wrap';
					resultDiv.style.fontFamily = 'monospace';
					resultDiv.style.fontSize = '0.85em';
					resultDiv.style.lineHeight = '1.6';
					resultDiv.style.padding = '10px';
					resultDiv.style.backgroundColor = 'var(--background-secondary)';
					resultDiv.style.borderRadius = '5px';
					resultDiv.textContent = diagnosis.details;
					
					const closeBtn = contentEl.createEl('button', { text: '关闭' });
					closeBtn.style.marginTop = '15px';
					closeBtn.onclick = () => modal.close();
					
					modal.open();
				}));

		// SSH 详细诊断
		new Setting(containerEl)
			.setName('🔍 SSH 详细诊断')
			.setDesc('检查 SSH 配置、密钥、代理等详细信息')
			.addButton(button => button
				.setButtonText('运行诊断')
				.onClick(async () => {
					const host = this.plugin.authManager.detectGitHost(this.plugin.settings.gitRemoteUrl);
					const diagnosis = await this.plugin.authManager.diagnoseSSHConnection(host);
					
					const modal = new Modal(this.app);
					const { contentEl } = modal;
					
					contentEl.createEl('h3', { text: '🔍 SSH 详细诊断结果' });
					
					// 显示诊断结果
					const resultDiv = contentEl.createDiv();
					resultDiv.style.padding = '10px';
					resultDiv.style.marginBottom = '15px';
					resultDiv.style.backgroundColor = 'var(--background-secondary)';
					resultDiv.style.borderRadius = '5px';
					
					resultDiv.createEl('p', { text: `能否连接: ${diagnosis.canConnect ? '✅ 是' : '❌ 否'}` });
					resultDiv.createEl('p', { text: `密钥已加载: ${diagnosis.keyLoaded ? '✅ 是' : '❌ 否'}` });
					resultDiv.createEl('p', { text: `密钥权限正确: ${diagnosis.keyPermissionsOk ? '✅ 是' : '❌ 否'}` });
					resultDiv.createEl('p', { text: `SSH 代理运行中: ${diagnosis.sshAgentRunning ? '✅ 是' : '❌ 否'}` });
					
					const detailsDiv = contentEl.createDiv();
					detailsDiv.style.whiteSpace = 'pre-wrap';
					detailsDiv.style.fontFamily = 'monospace';
					detailsDiv.style.fontSize = '0.8em';
					detailsDiv.style.padding = '10px';
					detailsDiv.style.backgroundColor = 'var(--background-modifier-form-field)';
					detailsDiv.style.borderRadius = '5px';
					detailsDiv.textContent = diagnosis.details;
					
					const closeBtn = contentEl.createEl('button', { text: '关闭' });
					closeBtn.style.marginTop = '15px';
					closeBtn.onclick = () => modal.close();
					
					modal.open();
				}));
	}

	/**
	 * 显示凭据管理器设置
	 */
	async displayCredentialHelperSettings(containerEl: HTMLElement): Promise<void> {
		const status = await this.plugin.authManager.getCredentialHelperStatus();
		
		if (status.configured) {
			new Setting(containerEl)
				.setName('凭据管理器状态')
				.setDesc(`已配置: ${status.helper}`)
				.addText(text => {
					text.setValue('已启用').setDisabled(true);
					return text;
				});
		} else {
			new Setting(containerEl)
				.setName('配置凭据管理器')
				.setDesc('自动配置 Git 凭据管理器')
				.addButton(button => button
					.setButtonText('配置')
					.setCta()
					.onClick(async () => {
						await this.plugin.authManager.setupCredentialHelper();
						new Notice('✅ 凭据管理器配置完成');
						this.display();
					}));
		}
	}
}

/**
 * 生成 SSH 密钥模态框
 */
class GenerateSSHKeyModal extends Modal {
	plugin: GitSyncPlugin;
	email: string = '';
	keyType: 'ed25519' | 'rsa' = 'ed25519';

	constructor(app: App, plugin: GitSyncPlugin) {
		super(app);
		this.plugin = plugin;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();

		contentEl.createEl('h2', { text: '🔑 生成 SSH 密钥' });

		// 邮箱输入
		new Setting(contentEl)
			.setName('邮箱地址')
			.setDesc('用于标识密钥的邮箱（建议使用 Git 平台注册邮箱）')
			.addText(text => text
				.setPlaceholder('your@email.com')
				.onChange((value) => {
					this.email = value;
				}));

		// 密钥类型选择
		new Setting(contentEl)
			.setName('密钥类型')
			.setDesc('Ed25519 更安全且密钥更短，推荐；RSA 兼容性更好')
			.addDropdown(dropdown => dropdown
				.addOption('ed25519', 'Ed25519（推荐）')
				.addOption('rsa', 'RSA（4096位）')
				.setValue(this.keyType)
				.onChange((value: 'ed25519' | 'rsa') => {
					this.keyType = value;
				}));

		// 生成按钮
		const buttonContainer = contentEl.createDiv();
		buttonContainer.style.display = 'flex';
		buttonContainer.style.gap = '10px';
		buttonContainer.style.marginTop = '20px';

		const cancelBtn = buttonContainer.createEl('button', { text: '取消' });
		cancelBtn.onclick = () => this.close();

		const generateBtn = buttonContainer.createEl('button', { text: '生成密钥' });
		generateBtn.classList.add('mod-cta');
		generateBtn.onclick = async () => {
			if (!this.email) {
				new Notice('❌ 请输入邮箱地址');
				return;
			}

			try {
				const keyName = await this.plugin.authManager.generateSSHKey(this.email, this.keyType);
				new Notice('✅ SSH 密钥生成成功');
				
				// 显示公钥
				const publicKey = await this.plugin.authManager.getSSHPublicKey(keyName);
				if (publicKey) {
					contentEl.empty();
					contentEl.createEl('h2', { text: '✅ 密钥生成成功' });
					
					contentEl.createEl('p', { text: '请将以下公钥添加到你的 Git 平台（GitHub/GitLab等）：' });
					
					const keyText = contentEl.createEl('pre', { text: publicKey });
					keyText.style.fontSize = '0.8em';
					keyText.style.overflow = 'auto';
					keyText.style.whiteSpace = 'pre-wrap';
					keyText.style.wordBreak = 'break-all';
					
					const copyBtn = contentEl.createEl('button', { text: '📋 复制公钥' });
					copyBtn.style.marginTop = '10px';
					copyBtn.onclick = () => {
						navigator.clipboard.writeText(publicKey);
						new Notice('✅ 公钥已复制');
					};
					
					const closeBtn = contentEl.createEl('button', { text: '关闭' });
					closeBtn.style.marginTop = '10px';
					closeBtn.style.marginLeft = '10px';
					closeBtn.onclick = () => {
						this.close();
						new Notice('请重新打开设置页面查看最新状态');
					};
				}
			} catch (error: any) {
				new Notice('❌ 生成失败: ' + error.message);
			}
		};
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}
