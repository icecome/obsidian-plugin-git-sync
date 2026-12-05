import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitManager } from './.build/gitManager.js';
import { SafeExec } from './.build/safeExec.js';
import { setLocale } from './.build/i18n.js';

setLocale('en');

interface Fixture {
	root: string;
	remote: string;
	work: string;
	peer: string;
}

function readNormalized(file: string): string {
	// 仅移除 CR，规避跨平台换行差异（不涉及业务逻辑）
	return fs.readFileSync(file, "utf8").split(String.fromCharCode(13)).join("");
}

async function setup(): Promise<Fixture> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-e2e-'));
	const remote = path.join(root, 'remote.git');
	const work = path.join(root, 'work');
	const peer = path.join(root, 'peer');

	fs.mkdirSync(work, { recursive: true });
	fs.mkdirSync(peer, { recursive: true });
	await SafeExec.execGit(['init', '--bare', '--initial-branch=main', remote], root, 15000);

	for (const dir of [work, peer]) {
		await SafeExec.execGit(['init', '--initial-branch=main'], dir, 15000);
		await SafeExec.execGit(['config', 'user.email', 'test@example.com'], dir, 15000);
		await SafeExec.execGit(['config', 'user.name', 'tester'], dir, 15000);
		await SafeExec.execGit(['config', 'commit.gpgsign', 'false'], dir, 15000);
	}

	return { root, remote, work, peer };
}

test('端到端：初始化 → 配置远程 → 提交 → 推送 → 拉取', async () => {
	const fixture = await setup();
	try {
		const manager = new GitManager(fixture.work);

		// 1. 初始化仓库（含默认忽略规则）
		await manager.initRepository();
		assert.equal(await manager.isGitRepository(), true);
		const ignore = await manager.readGitignore();
		assert.ok(ignore.includes('.obsidian/workspace.json'));

		// 2. 配置远程
		await manager.addRemote(fixture.remote);
		assert.equal(await manager.hasRemote(), true);

		// 3. 提交
		fs.mkdirSync(path.join(fixture.work, 'notes'));
		fs.writeFileSync(path.join(fixture.work, 'notes', 'a.md'), 'hello', 'utf8');
		const pending = await manager.getPendingChanges();
		assert.ok(pending.length > 0);
		await manager.addFiles(
			pending.map(change => change.path),
			pending
		);
		await manager.commit('initial');

		// 4. 首次推送并设置上游
		await manager.setUpstream('main');
		const tracking = await manager.getRemoteTrackingState('main');
		assert.equal(tracking.hasUpstream, true);
		assert.equal(tracking.ahead, 0);

		// 5. 对端克隆并推送新提交
		await SafeExec.execGit(['clone', fixture.remote, path.join(fixture.root, 'clone')], fixture.root, 30000);
		const clone = path.join(fixture.root, 'clone');
		await SafeExec.execGit(['config', 'user.email', 'peer@example.com'], clone, 15000);
		await SafeExec.execGit(['config', 'user.name', 'peer'], clone, 15000);
		fs.writeFileSync(path.join(clone, 'notes', 'b.md'), 'from peer', 'utf8');
		await SafeExec.execGit(['add', '-A'], clone, 15000);
		await SafeExec.execGit(['commit', '-m', 'peer commit'], clone, 15000);
		await SafeExec.execGit(['push', 'origin', 'main'], clone, 30000);

		// 6. 本地拉取
		await manager.pull('main', 'merge');
		assert.equal(fs.existsSync(path.join(fixture.work, 'notes', 'b.md')), true);

		const afterPull = await manager.getRemoteTrackingState('main');
		assert.equal(afterPull.behind, 0);
	} finally {
		fs.rmSync(fixture.root, { recursive: true, force: true });
	}
});

test('端到端：冲突检测 → 逐项解决 → 合并提交', async () => {
	const fixture = await setup();
	try {
		const manager = new GitManager(fixture.work);
		await manager.initRepository();
		await manager.addRemote(fixture.remote);

		fs.writeFileSync(path.join(fixture.work, 'note.md'), 'base\n', 'utf8');
		await manager.addAll();
		await manager.commit('base');
		await manager.setUpstream('main');

		// 对端修改并推送
		const clone = path.join(fixture.root, 'clone');
		await SafeExec.execGit(['clone', fixture.remote, clone], fixture.root, 30000);
		await SafeExec.execGit(['config', 'user.email', 'peer@example.com'], clone, 15000);
		await SafeExec.execGit(['config', 'user.name', 'peer'], clone, 15000);
		fs.writeFileSync(path.join(clone, 'note.md'), 'remote change\n', 'utf8');
		await SafeExec.execGit(['add', '-A'], clone, 15000);
		await SafeExec.execGit(['commit', '-m', 'remote edit'], clone, 15000);
		await SafeExec.execGit(['push', 'origin', 'main'], clone, 30000);

		// 本地同文件修改并提交
		fs.writeFileSync(path.join(fixture.work, 'note.md'), 'local change\n', 'utf8');
		await manager.addAll();
		await manager.commit('local edit');

		// 拉取应产生冲突
		await manager.pull('main', 'merge').catch(() => undefined);
		const hasConflicts = await manager.hasConflicts();
		assert.equal(hasConflicts, true);

		const conflicts = await manager.getConflictedFiles();
		assert.equal(conflicts.length, 1);
		assert.equal(conflicts[0].file, 'note.md');

		// 冲突版本可读取（用于并排对比）
		const versions = await manager.getConflictVersions('note.md');
		assert.ok(versions.local.includes('local change'));
		assert.ok(versions.remote.includes('remote change'));

		// 手动解决前应先检测到残留标记
		const stillMarked = await manager.findFilesWithConflictMarkers(['note.md']);
		assert.deepEqual(stillMarked, ['note.md']);

		// 选择远程版本并完成合并
		await manager.resolveConflict('note.md', 'theirs');
		await manager.completeMerge('resolve conflicts');

		assert.equal(await manager.hasConflicts(), false);
		assert.equal(readNormalized(path.join(fixture.work, 'note.md')), 'remote change\n');

		const status = await manager.getStatus();
		assert.equal(status.hasChanges, false);
	} finally {
		fs.rmSync(fixture.root, { recursive: true, force: true });
	}
});

test('端到端：中止合并恢复到合并前状态', async () => {
	const fixture = await setup();
	try {
		const manager = new GitManager(fixture.work);
		await manager.initRepository();
		await manager.addRemote(fixture.remote);

		fs.writeFileSync(path.join(fixture.work, 'note.md'), 'base\n', 'utf8');
		await manager.addAll();
		await manager.commit('base');
		await manager.setUpstream('main');

		const clone = path.join(fixture.root, 'clone');
		await SafeExec.execGit(['clone', fixture.remote, clone], fixture.root, 30000);
		await SafeExec.execGit(['config', 'user.email', 'peer@example.com'], clone, 15000);
		await SafeExec.execGit(['config', 'user.name', 'peer'], clone, 15000);
		fs.writeFileSync(path.join(clone, 'note.md'), 'remote\n', 'utf8');
		await SafeExec.execGit(['add', '-A'], clone, 15000);
		await SafeExec.execGit(['commit', '-m', 'remote'], clone, 15000);
		await SafeExec.execGit(['push', 'origin', 'main'], clone, 30000);

		fs.writeFileSync(path.join(fixture.work, 'note.md'), 'local\n', 'utf8');
		await manager.addAll();
		await manager.commit('local');
		await manager.pull('main', 'merge').catch(() => undefined);
		assert.equal(await manager.hasConflicts(), true);

		await manager.abortMerge();
		assert.equal(await manager.hasConflicts(), false);
		assert.equal(await manager.isInMergeState(), false);
	} finally {
		fs.rmSync(fixture.root, { recursive: true, force: true });
	}
});

test('端到端：提交历史与按提交还原文件', async () => {
	const fixture = await setup();
	try {
		const manager = new GitManager(fixture.work);
		await manager.initRepository();
		await manager.addRemote(fixture.remote);

		fs.writeFileSync(path.join(fixture.work, 'note.md'), 'v1\n', 'utf8');
		await manager.addAll();
		await manager.commit('v1');
		await manager.setUpstream('main');

		fs.writeFileSync(path.join(fixture.work, 'note.md'), 'v2\n', 'utf8');
		await manager.addAll();
		await manager.commit('v2');

		const history = await manager.getRecentCommits(10);
		assert.ok(history.length >= 2);
		assert.equal(history[0].subject, 'v2');

		const fileHistory = await manager.getFileHistory('note.md', 10);
		assert.ok(fileHistory.length >= 2);

		const firstVersion = fileHistory[fileHistory.length - 1];
		await manager.restoreFileFromCommit('note.md', firstVersion.hash);
		assert.equal(readNormalized(path.join(fixture.work, 'note.md')), 'v1\n');
	} finally {
		fs.rmSync(fixture.root, { recursive: true, force: true });
	}
});

test('端到端：领先/落后状态计算', async () => {
	const fixture = await setup();
	try {
		const manager = new GitManager(fixture.work);
		await manager.initRepository();
		await manager.addRemote(fixture.remote);

		fs.writeFileSync(path.join(fixture.work, 'a.md'), 'a\n', 'utf8');
		await manager.addAll();
		await manager.commit('a');
		await manager.setUpstream('main');

		// 本地领先一个提交
		fs.writeFileSync(path.join(fixture.work, 'b.md'), 'b\n', 'utf8');
		await manager.addAll();
		await manager.commit('b');
		const ahead = await manager.getRemoteTrackingState('main');
		assert.equal(ahead.ahead, 1);
		assert.equal(ahead.behind, 0);

		// 对端领先一个提交
		const clone = path.join(fixture.root, 'clone');
		await SafeExec.execGit(['clone', fixture.remote, clone], fixture.root, 30000);
		await SafeExec.execGit(['config', 'user.email', 'peer@example.com'], clone, 15000);
		await SafeExec.execGit(['config', 'user.name', 'peer'], clone, 15000);
		fs.writeFileSync(path.join(clone, 'c.md'), 'c\n', 'utf8');
		await SafeExec.execGit(['add', '-A'], clone, 15000);
		await SafeExec.execGit(['commit', '-m', 'c'], clone, 15000);
		await SafeExec.execGit(['push', 'origin', 'main'], clone, 30000);

		await manager.fetch();
		const diverged = await manager.getRemoteTrackingState('main');
		assert.equal(diverged.ahead, 1);
		assert.equal(diverged.behind, 1);
	} finally {
		fs.rmSync(fixture.root, { recursive: true, force: true });
	}
});

test('端到端：pull 策略 ff-only 在有分歧时失败', async () => {
	const fixture = await setup();
	try {
		const manager = new GitManager(fixture.work);
		await manager.initRepository();
		await manager.addRemote(fixture.remote);

		fs.writeFileSync(path.join(fixture.work, 'a.md'), 'a\n', 'utf8');
		await manager.addAll();
		await manager.commit('a');
		await manager.setUpstream('main');

		const clone = path.join(fixture.root, 'clone');
		await SafeExec.execGit(['clone', fixture.remote, clone], fixture.root, 30000);
		await SafeExec.execGit(['config', 'user.email', 'peer@example.com'], clone, 15000);
		await SafeExec.execGit(['config', 'user.name', 'peer'], clone, 15000);
		fs.writeFileSync(path.join(clone, 'c.md'), 'c\n', 'utf8');
		await SafeExec.execGit(['add', '-A'], clone, 15000);
		await SafeExec.execGit(['commit', '-m', 'c'], clone, 15000);
		await SafeExec.execGit(['push', 'origin', 'main'], clone, 30000);

		fs.writeFileSync(path.join(fixture.work, 'b.md'), 'b\n', 'utf8');
		await manager.addAll();
		await manager.commit('b');

		await assert.rejects(() => manager.pull('main', 'ff-only'));
	} finally {
		fs.rmSync(fixture.root, { recursive: true, force: true });
	}
});

test('端到端：大文件检测', async () => {
	const fixture = await setup();
	try {
		const manager = new GitManager(fixture.work);
		await manager.initRepository();

		const big = Buffer.alloc(2048, 1);
		fs.writeFileSync(path.join(fixture.work, 'big.bin'), big);
		fs.writeFileSync(path.join(fixture.work, 'small.md'), 'x', 'utf8');

		const large = await manager.findLargeFiles(1024);
		assert.equal(large.length, 1);
		assert.equal(large[0].file, 'big.bin');
	} finally {
		fs.rmSync(fixture.root, { recursive: true, force: true });
	}
});

test('端到端：特殊状态检测（合并中）', async () => {
	const fixture = await setup();
	try {
		const manager = new GitManager(fixture.work);
		await manager.initRepository();
		await manager.addRemote(fixture.remote);

		fs.writeFileSync(path.join(fixture.work, 'note.md'), 'base\n', 'utf8');
		await manager.addAll();
		await manager.commit('base');
		await manager.setUpstream('main');

		const clone = path.join(fixture.root, 'clone');
		await SafeExec.execGit(['clone', fixture.remote, clone], fixture.root, 30000);
		await SafeExec.execGit(['config', 'user.email', 'peer@example.com'], clone, 15000);
		await SafeExec.execGit(['config', 'user.name', 'peer'], clone, 15000);
		fs.writeFileSync(path.join(clone, 'note.md'), 'remote\n', 'utf8');
		await SafeExec.execGit(['add', '-A'], clone, 15000);
		await SafeExec.execGit(['commit', '-m', 'remote'], clone, 15000);
		await SafeExec.execGit(['push', 'origin', 'main'], clone, 30000);

		fs.writeFileSync(path.join(fixture.work, 'note.md'), 'local\n', 'utf8');
		await manager.addAll();
		await manager.commit('local');
		await manager.pull('main', 'merge').catch(() => undefined);

		const special = await manager.getGitSpecialState();
		assert.equal(special.isMerge, true);
		assert.equal(special.hasConflicts, true);
		assert.ok(special.message.length > 0);
	} finally {
		fs.rmSync(fixture.root, { recursive: true, force: true });
	}
});
