import { AuthMethod } from './authManager';

export interface GitSyncSettings {
	gitRemoteUrl: string;
	gitBranch: string;
	autoSync: boolean;
	autoSyncInterval: number;
	commitMessageTemplate: string;
	showStatusBar: boolean;
	pullBeforePush: boolean;
	// 身份验证设置
	authMethod: AuthMethod;
	useSSH: boolean;
	sshKeyName: string;
	useCredentialHelper: boolean;
	// 仓库根目录设置（相对于 vault 的路径）
	repoRootPath: string;
}

export const DEFAULT_SETTINGS: GitSyncSettings = {
	gitRemoteUrl: '',
	gitBranch: 'main',
	autoSync: false,
	autoSyncInterval: 30,
	commitMessageTemplate: 'vault backup: {{date}}',
	showStatusBar: true,
	pullBeforePush: true,
	// 默认使用凭据管理器（最安全便利）
	authMethod: 'credential-helper',
	useSSH: false,
	sshKeyName: '',
	useCredentialHelper: true,
	// 默认使用 vault 根目录
	repoRootPath: '',
};
