import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	detectRemoteScheme,
	isLocalhostTarget,
	classifySshFailure,
	classifyRemoteFailure,
	parseFingerprint,
	isSshAuthSuccess,
} from './.build/sshDiagnostics.js';

test('detectRemoteScheme: 识别 ssh / https / 其他', () => {
	assert.equal(detectRemoteScheme('git@github.com:user/repo.git'), 'ssh');
	assert.equal(detectRemoteScheme('git@changan_icecome:user/repo.git'), 'ssh');
	assert.equal(detectRemoteScheme('ssh://git@example.com/repo.git'), 'ssh');
	assert.equal(detectRemoteScheme('https://github.com/user/repo.git'), 'https');
	assert.equal(detectRemoteScheme('http://host/repo.git'), 'https');
	assert.equal(detectRemoteScheme(''), 'other');
	assert.equal(detectRemoteScheme('/local/path/repo.git'), 'other');
});

test('classifySshFailure: 密钥被拒（真实输出）', () => {
	// 本机实测：ssh -T 只有这一行，退出码 255
	const output = 'git@github.com: Permission denied (publickey,password,keyboard-interactive).';
	assert.equal(classifySshFailure(output), 'key-rejected');
});

test('classifySshFailure: 网络层失败', () => {
	assert.equal(
		classifySshFailure('ssh: Could not resolve hostname github.com: Name or service not known'),
		'host-unreachable'
	);
	assert.equal(classifySshFailure('ssh: connect to host github.com port 22: Connection refused'), 'host-unreachable');
	assert.equal(classifySshFailure('ssh: connect to host github.com port 22: Connection timed out'), 'host-unreachable');
});

test('classifySshFailure: 主机指纹变化', () => {
	assert.equal(
		classifySshFailure('@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@'),
		'host-key-changed'
	);
	assert.equal(classifySshFailure('Host key verification failed.'), 'host-key-changed');
});

test('classifySshFailure: 私钥本身不可用', () => {
	assert.equal(classifySshFailure('Warning: Identity file /root/.ssh/x not accessible: No such file'), 'no-key');
	assert.equal(classifySshFailure('Permissions 0644 for key are too open. bad permissions'), 'no-key');
});

test('classifySshFailure: 空输出与未知输出', () => {
	assert.equal(classifySshFailure(''), 'unknown');
	assert.equal(classifySshFailure('   '), 'unknown');
	assert.equal(classifySshFailure('something unexpected happened'), 'unknown');
});

test('classifyRemoteFailure: 认证失败（真实输出）', () => {
	const output = [
		'Permission denied, please try again.',
		'git@github.com: Permission denied (publickey,password,keyboard-interactive).',
		'fatal: Could not read from remote repository.',
		'',
		'Please make sure you have the correct access rights',
		'and the repository exists.',
	].join('\n');
	assert.equal(classifyRemoteFailure(output), 'auth');
});

test('classifyRemoteFailure: 仓库不存在', () => {
	const output = [
		'remote: Repository not found.',
		"fatal: repository 'https://github.com/x/y.git/' not found",
	].join('\n');
	assert.equal(classifyRemoteFailure(output), 'repo-not-found');
});

test('classifyRemoteFailure: 网络与分支', () => {
	assert.equal(classifyRemoteFailure('fatal: unable to access: Could not resolve host: github.com'), 'network');
	assert.equal(classifyRemoteFailure("fatal: Couldn't find remote ref release/9.9"), 'branch-missing');
	assert.equal(classifyRemoteFailure(''), 'unknown');
});

test('parseFingerprint: 从 ssh-keygen 输出取指纹', () => {
	const real = '256 SHA256:nzt8NBTv6lqoK6N82U0qnEyUooJfH17s1AIo3ANYfo8 werrice@outlook.com (ED25519)';
	assert.equal(parseFingerprint(real), 'SHA256:nzt8NBTv6lqoK6N82U0qnEyUooJfH17s1AIo3ANYfo8');
	assert.equal(parseFingerprint('no fingerprint here'), null);
	assert.equal(parseFingerprint(''), null);
});

test('isSshAuthSuccess: 成功判定', () => {
	assert.equal(isSshAuthSuccess('Hi icecome! You\'ve successfully authenticated, but GitHub does not provide shell access.'), true);
	assert.equal(isSshAuthSuccess('Hi gitee! You\'ve successfully authenticated, but GITEE.COM does not provide shell access.'), true);
	assert.equal(isSshAuthSuccess('Welcome to GitLab, @user!'), false);
	assert.equal(isSshAuthSuccess('git@github.com: Permission denied (publickey).'), false);
	assert.equal(isSshAuthSuccess(''), false);
});

test('isLocalhostTarget: 识别本机指向（hosts 劫持特征）', () => {
	assert.equal(isLocalhostTarget('127.0.0.1'), true);
	assert.equal(isLocalhostTarget('127.0.0.53'), true);
	assert.equal(isLocalhostTarget('localhost'), true);
	assert.equal(isLocalhostTarget('LOCALHOST'), true);
	assert.equal(isLocalhostTarget('::1'), true);
	assert.equal(isLocalhostTarget('[::1]'), true);
	assert.equal(isLocalhostTarget('0.0.0.0'), true);
	assert.equal(isLocalhostTarget('github.com'), false);
	assert.equal(isLocalhostTarget('20.247.166.64'), false);
	assert.equal(isLocalhostTarget(''), false);
	assert.equal(isLocalhostTarget('1270.0.0.1'), false);
});
