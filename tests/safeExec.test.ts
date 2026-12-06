import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SafeExec } from './.build/safeExec.js';

test('isValidBranchName: 拒绝 shell 元字符与 git 保留字符', () => {
	const bad = [
		'main;rm -rf /',
		'main|id',
		'main$(id)',
		'main&echo',
		'main`id`',
		'main"x"',
		"main'x'",
		'main\\x',
		'main~1',
		'main^',
		'main:ref',
		'main?x',
		'main*',
		'main[0]',
		'main@{0}',
		'main..x',
		'-flag',
		'.hidden',
		'trailing.',
		'trailing/',
		'double//slash',
		'main\nnewline',
		'main\tspace',
		'',
	];
	for (const branch of bad) {
		assert.equal(SafeExec.isValidBranchName(branch), false, `should reject: ${branch}`);
	}
});

test('isValidBranchName: 接受合法分支名', () => {
	const good = ['main', 'master', 'feature/x', 'release-1.2.3', 'fix_issue_42', 'a/b/c'];
	for (const branch of good) {
		assert.equal(SafeExec.isValidBranchName(branch), true, `should accept: ${branch}`);
	}
});

test('isValidCommitMessage: 允许引号与符号（参数数组不再拼 shell）', () => {
	const messages = [
		'backup: test" & echo hi',
		'backup `id`',
		'backup $(id)',
		'vault backup: 2024-01-01 10:00:00',
	];
	for (const message of messages) {
		assert.equal(SafeExec.isValidCommitMessage(message), true, `should accept: ${message}`);
	}
	assert.equal(SafeExec.isValidCommitMessage(''), false);
	assert.equal(SafeExec.isValidCommitMessage('   '), false);
	assert.equal(SafeExec.isValidCommitMessage('bad\u0000null'), false);
	assert.equal(SafeExec.isValidCommitMessage('x'.repeat(10001)), false);
});

test('isValidGitUrl: 接受 HTTPS / SSH / 本地仓库路径', () => {
	const good = [
		'https://github.com/user/repo.git',
		'https://gitlab.example.com/group/sub/repo.git',
		'http://192.168.1.10:8080/repo.git',
		'git@github.com:user/repo.git',
		'git@gitlab.example.com:group/sub/repo.git',
		'file:///srv/git/repo.git',
		'/srv/git/repo.git',
		'C:\\vaults\\repo.git',
		'\\\\server\\share\\repo.git',
	];
	for (const url of good) {
		assert.equal(SafeExec.isValidGitUrl(url), true, `should accept: ${url}`);
	}
});

test('isValidGitUrl: 拒绝注入载荷与畸形地址', () => {
	const bad = [
		'https://github.com/user/repo.git; rm -rf /',
		'git@github.com:user/repo.git && echo pwn',
		'javascript:alert(1)',
		'',
		'   ',
		'https://',
		'https://github.com',
	];
	for (const url of bad) {
		assert.equal(SafeExec.isValidGitUrl(url), false, `should reject: ${url}`);
	}
});

test('isValidHost / isValidEmail / isValidCommitHash', () => {
	assert.equal(SafeExec.isValidHost('github.com'), true);
	assert.equal(SafeExec.isValidHost('git.example.co.uk'), true);
	// ~/.ssh/config 里的 Host 别名常用下划线，必须放行，否则别名无法用于连接测试
	assert.equal(SafeExec.isValidHost('changan_icecome'), true);
	assert.equal(SafeExec.isValidHost('my_alias'), true);
	assert.equal(SafeExec.isValidHost('github.com; rm -rf'), false);
	assert.equal(SafeExec.isValidHost('-bad'), false);
	assert.equal(SafeExec.isValidHost(''), false);

	assert.equal(SafeExec.isValidEmail('a@b.co'), true);
	assert.equal(SafeExec.isValidEmail('bad'), false);

	assert.equal(SafeExec.isValidCommitHash('abc1234'), true);
	assert.equal(SafeExec.isValidCommitHash('abc1234;id'), false);
	assert.equal(SafeExec.isValidCommitHash('zzzz'), false);
});

test('sanitizeErrorMessage: 抹除路径、令牌与 URL 凭据', () => {
	const raw =
		'fatal: could not read https://user:secret@github.com/x.git at C:\\Users\\alice\\vault\\ and token=ghp_abcdef password: hunter2';
	const sanitized = SafeExec.sanitizeErrorMessage(raw);

	assert.ok(!sanitized.includes('ghp_abcdef'));
	assert.ok(!sanitized.includes('hunter2'));
	assert.ok(!sanitized.includes('user:secret@'));
	assert.ok(!sanitized.includes('alice'));
	assert.ok(sanitized.includes('[REDACTED]'));
});

test('execGit: 参数数组不经过 shell（注入载荷只作为普通参数）', async () => {
	const os = await import('node:os');
	const fs = await import('node:fs');
	const path = await import('node:path');

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-inject-'));
	const marker = 'pwn.txt';
	const payload = `; echo pwned > ${marker}`;

	try {
		await SafeExec.execGit(['init'], dir, 10000).catch(() => undefined);
		// 该载荷若被 shell 解释会创建 marker 文件；作为普通参数则不会
		await SafeExec.execGit(['status', payload], dir, 10000).catch(() => undefined);
		assert.equal(fs.existsSync(path.join(dir, marker)), false, 'payload must not be executed');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('execGit: 提交信息中的引号不会逃逸出参数边界', async () => {
	const os = await import('node:os');
	const fs = await import('node:fs');
	const path = await import('node:path');

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-commit-'));
	const marker = 'pwn.txt';
	const message = `backup " & echo pwned > ${marker} & rem "`;

	try {
		await SafeExec.execGit(['init'], dir, 10000);
		await SafeExec.execGit(['config', 'user.email', 'test@example.com'], dir, 10000);
		await SafeExec.execGit(['config', 'user.name', 'test'], dir, 10000);
		fs.writeFileSync(path.join(dir, 'note.md'), 'hello', 'utf8');
		await SafeExec.execGit(['add', '-A'], dir, 10000);
		await SafeExec.execGit(['commit', '-m', message], dir, 10000);

		assert.equal(fs.existsSync(path.join(dir, marker)), false, 'commit message must not be executed');

		const { stdout } = await SafeExec.execGit(['log', '-1', '--pretty=%s'], dir, 10000);
		assert.equal(stdout.trim(), message);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
