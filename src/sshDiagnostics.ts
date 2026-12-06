/**
 * SSH / 远程访问失败的判定逻辑。
 * 独立为无依赖纯函数，便于单测；文案由调用方本地化。
 */

export type SshFailureReason =
	| 'ok'
	| 'key-rejected'
	| 'host-unreachable'
	| 'host-key-changed'
	| 'no-key'
	| 'localhost-redirect'
	| 'unknown';

/** 判断主机名是否指向本机（hosts 劫持 / 本地代理接管的典型特征） */
export function isLocalhostTarget(hostname: string): boolean {
	const value = (hostname || '').trim().toLowerCase();
	if (!value) return false;
	return (
		value === 'localhost' ||
		value === '::1' ||
		value === '[::1]' ||
		value === '0.0.0.0' ||
		/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)
	);
}

export type RemoteFailureReason =
	| 'auth'
	| 'repo-not-found'
	| 'network'
	| 'branch-missing'
	| 'unknown';

export type RemoteScheme = 'ssh' | 'https' | 'other';

/** 判定远程地址使用的协议 */
export function detectRemoteScheme(remoteUrl: string): RemoteScheme {
	const value = (remoteUrl || '').trim();
	if (!value) return 'other';
	if (value.startsWith('ssh://')) return 'ssh';
	// scp 风格：git@host:path
	if (/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:/.test(value)) return 'ssh';
	if (value.startsWith('https://') || value.startsWith('http://')) return 'https';
	return 'other';
}

/**
 * 判定 `ssh -T` 失败原因。
 * 输出可能是 stdout 或 stderr，统一转小写后匹配。
 */
export function classifySshFailure(output: string): SshFailureReason {
	const text = (output || '').toLowerCase();

	if (!text.trim()) return 'unknown';

	// 密钥本身有问题（文件不存在/权限过宽/格式不对）
	if (
		text.includes('no such identity') ||
		text.includes('identity file') && text.includes('not accessible') ||
		text.includes('bad permissions') ||
		text.includes('unprotected private key file')
	) {
		return 'no-key';
	}

	// 主机指纹变化：中间人或服务器重装
	if (
		text.includes('remote host identification has changed') ||
		text.includes('host key verification failed')
	) {
		return 'host-key-changed';
	}

	// 密钥被服务端拒绝：已连上，但公钥未授权
	if (
		text.includes('permission denied (publickey') ||
		text.includes('publickey') && text.includes('denied')
	) {
		return 'key-rejected';
	}

	// 网络层：解析不到、连不上、超时
	if (
		text.includes('could not resolve hostname') ||
		text.includes('connection refused') ||
		text.includes('connection timed out') ||
		text.includes('operation timed out') ||
		text.includes('network is unreachable') ||
		text.includes('no route to host')
	) {
		return 'host-unreachable';
	}

	return 'unknown';
}

/** 判定 `git ls-remote` 失败原因（对仓库级访问更权威） */
export function classifyRemoteFailure(output: string): RemoteFailureReason {
	const text = (output || '').toLowerCase();

	if (!text.trim()) return 'unknown';

	if (
		text.includes('permission denied') ||
		text.includes('authentication failed') ||
		text.includes('could not read from remote repository') ||
		text.includes('access rights') ||
		/\b403\b/.test(text) ||
		/\b401\b/.test(text)
	) {
		return 'auth';
	}

	if (
		text.includes('repository not found') ||
		text.includes('not found') ||
		text.includes('does not exist') ||
		text.includes('does not appear to be a git repository') ||
		/\b404\b/.test(text)
	) {
		return 'repo-not-found';
	}

	if (
		text.includes('could not resolve host') ||
		text.includes('connection refused') ||
		text.includes('connection timed out') ||
		text.includes('operation timed out') ||
		text.includes('network is unreachable') ||
		text.includes('early eof')
	) {
		return 'network';
	}

	if (text.includes("couldn't find remote ref") || text.includes('remote ref')) {
		return 'branch-missing';
	}

	return 'unknown';
}

/** 从 `ssh-keygen -lf` 输出中取指纹（第二列） */
export function parseFingerprint(output: string): string | null {
	const match = (output || '').match(/\b(SHA256:[A-Za-z0-9+/=]+)\b/);
	return match ? match[1] : null;
}

/** 判断 ssh -T 输出是否表示认证成功 */
export function isSshAuthSuccess(output: string): boolean {
	const text = (output || '').toLowerCase();
	return (
		text.includes('successfully authenticated') ||
		text.includes("you've successfully authenticated") ||
		/^hi [^!]+!/m.test(text)
	);
}
