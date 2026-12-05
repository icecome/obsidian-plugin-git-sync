import { AuthMethod } from './authManager';
import { PullStrategy } from './gitManager';
import { LocaleCode } from './i18n';

export interface GitSyncSettings {
	gitRemoteUrl: string;
	gitBranch: string;
	/** 兼容旧配置：等价于 autoPush */
	autoSync: boolean;
	/** 自动推送间隔（分钟） */
	autoSyncInterval: number;
	/** 自动提交（文件变动后防抖提交） */
	autoCommit: boolean;
	/** 自动提交防抖间隔（秒） */
	autoCommitDelay: number;
	/** 自动推送到远程 */
	autoPush: boolean;
	commitMessageTemplate: string;
	showStatusBar: boolean;
	pullBeforePush: boolean;
	pullStrategy: PullStrategy;
	// 身份验证设置
	authMethod: AuthMethod;
	/** 选中的 SSH 私钥文件名 */
	sshKeyName: string;
	/** HTTPS 用户名（令牌存于 secretStorage） */
	httpsUsername: string;
	// 仓库根目录设置（相对于 vault 的路径）
	repoRootPath: string;
	/** 失败时发送系统通知 */
	notifyOnFailure: boolean;
	/** 大文件告警阈值（MB） */
	largeFileThresholdMB: number;
	/** 界面语言；auto 表示跟随 Obsidian */
	language: 'auto' | LocaleCode;
}

export const DEFAULT_SETTINGS: GitSyncSettings = {
	gitRemoteUrl: '',
	gitBranch: 'main',
	autoSync: false,
	autoSyncInterval: 30,
	autoCommit: false,
	autoCommitDelay: 30,
	autoPush: false,
	commitMessageTemplate: 'vault backup: {{date}}',
	showStatusBar: true,
	pullBeforePush: true,
	pullStrategy: 'merge',
	authMethod: 'credential-helper',
	sshKeyName: '',
	httpsUsername: '',
	repoRootPath: '',
	notifyOnFailure: true,
	largeFileThresholdMB: 50,
	language: 'auto',
};
