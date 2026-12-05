import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitManager } from './.build/gitManager.js';
import { SafeExec } from './.build/safeExec.js';
import { setLocale } from './.build/i18n.js';

setLocale('en');

async function makeRepo(): Promise<string> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-repo-'));
	await SafeExec.execGit(['init'], dir, 15000);
	await SafeExec.execGit(['config', 'user.email', 'test@example.com'], dir, 15000);
	await SafeExec.execGit(['config', 'user.name', 'tester'], dir, 15000);
	await SafeExec.execGit(['config', 'commit.gpgsign', 'false'], dir, 15000);
	return dir;
}

test('getPendingChanges: 已暂存的重命名返回新路径并保留旧路径', async () => {
	const dir = await makeRepo();
	try {
		fs.mkdirSync(path.join(dir, 'dirA'));
		fs.writeFileSync(path.join(dir, 'dirA', 'old.md'), 'one', 'utf8');
		await SafeExec.execGit(['add', '-A'], dir, 15000);
		await SafeExec.execGit(['commit', '-m', 'init'], dir, 15000);

		fs.mkdirSync(path.join(dir, 'dirB'));
		// 只有已进入索引的重命名才会被 git 识别为 R 状态
		await SafeExec.execGit(['mv', 'dirA/old.md', 'dirB/new.md'], dir, 15000);

		const manager = new GitManager(dir);
		const pending = await manager.getPendingChanges();
		const renamed = pending.find(change => change.statusKey === 'renamed' || change.origPath);

		assert.ok(renamed, 'rename entry should exist');
		assert.equal(renamed.path, 'dirB/new.md');
		assert.equal(renamed.origPath, 'dirA/old.md');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getPendingChanges: 工作区重命名呈现为删除 + 未跟踪，且可正常提交', async () => {
	const dir = await makeRepo();
	try {
		fs.writeFileSync(path.join(dir, 'old.md'), 'content', 'utf8');
		await SafeExec.execGit(['add', '-A'], dir, 15000);
		await SafeExec.execGit(['commit', '-m', 'init'], dir, 15000);

		fs.renameSync(path.join(dir, 'old.md'), path.join(dir, 'new.md'));

		const manager = new GitManager(dir);
		const pending = await manager.getPendingChanges();
		assert.equal(pending.length, 2);
		assert.ok(pending.some(change => change.statusKey === 'deleted' && change.path === 'old.md'));
		assert.ok(pending.some(change => change.untracked && change.path === 'new.md'));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('addFiles: 重命名文件可正确暂存并提交（回归 issue 3）', async () => {
	const dir = await makeRepo();
	try {
		fs.writeFileSync(path.join(dir, 'old.md'), 'content', 'utf8');
		await SafeExec.execGit(['add', '-A'], dir, 15000);
		await SafeExec.execGit(['commit', '-m', 'init'], dir, 15000);

		fs.renameSync(path.join(dir, 'old.md'), path.join(dir, 'new.md'));

		const manager = new GitManager(dir);
		const pending = await manager.getPendingChanges();
		assert.ok(pending.length > 0);

		await manager.resetStaged();
		await manager.addFiles(
			pending.map(change => change.path),
			pending
		);
		await manager.commit('rename');

		const { stdout } = await SafeExec.execGit(['status', '--porcelain'], dir, 15000);
		assert.equal(stdout.trim(), '', 'working tree should be clean after commit');

		const files = await SafeExec.execGit(['ls-files'], dir, 15000);
		assert.ok(files.stdout.includes('new.md'), 'new.md must be tracked');
		assert.ok(!files.stdout.includes('old.md'), 'old.md must be gone');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('addFiles: 删除条目可正确暂存', async () => {
	const dir = await makeRepo();
	try {
		fs.writeFileSync(path.join(dir, 'a.md'), 'a', 'utf8');
		fs.writeFileSync(path.join(dir, 'b.md'), 'b', 'utf8');
		await SafeExec.execGit(['add', '-A'], dir, 15000);
		await SafeExec.execGit(['commit', '-m', 'init'], dir, 15000);

		fs.rmSync(path.join(dir, 'b.md'));

		const manager = new GitManager(dir);
		const pending = await manager.getPendingChanges();
		const deleted = pending.find(change => change.statusKey === 'deleted');
		assert.ok(deleted);

		await manager.addFiles([deleted.path], pending);
		await manager.commit('delete b');

		const files = await SafeExec.execGit(['ls-files'], dir, 15000);
		assert.ok(!files.stdout.includes('b.md'));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getRemoteTrackingState: 无上游时返回 hasUpstream=false', async () => {
	const dir = await makeRepo();
	try {
		fs.writeFileSync(path.join(dir, 'a.md'), 'a', 'utf8');
		await SafeExec.execGit(['add', '-A'], dir, 15000);
		await SafeExec.execGit(['commit', '-m', 'init'], dir, 15000);

		const manager = new GitManager(dir);
		const state = await manager.getRemoteTrackingState('main');
		assert.equal(state.hasUpstream, false);
		assert.equal(state.ahead, 0);
		assert.equal(state.behind, 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('ensureDefaultIgnoreRules: 写入默认规则且幂等', async () => {
	const dir = await makeRepo();
	try {
		const manager = new GitManager(dir);
		const first = await manager.ensureDefaultIgnoreRules();
		assert.ok(first.added.includes('.obsidian/workspace.json'));

		const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
		assert.ok(content.includes('.obsidian/workspace.json'));

		const second = await manager.ensureDefaultIgnoreRules();
		assert.equal(second.added.length, 0, 'second call must be idempotent');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('addIgnorePath: 追加自定义路径并去重', async () => {
	const dir = await makeRepo();
	try {
		const manager = new GitManager(dir);
		await manager.addIgnorePath('attachments/large.pdf');
		await manager.addIgnorePath('attachments/large.pdf');

		const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
		const occurrences = content.split('attachments/large.pdf').length - 1;
		assert.equal(occurrences, 1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('discardChanges: 已跟踪文件还原、未跟踪文件删除', async () => {
	const dir = await makeRepo();
	try {
		fs.writeFileSync(path.join(dir, 'tracked.md'), 'original', 'utf8');
		await SafeExec.execGit(['add', '-A'], dir, 15000);
		await SafeExec.execGit(['commit', '-m', 'init'], dir, 15000);

		fs.writeFileSync(path.join(dir, 'tracked.md'), 'modified', 'utf8');
		fs.writeFileSync(path.join(dir, 'untracked.md'), 'temp', 'utf8');

		const manager = new GitManager(dir);
		const pending = await manager.getPendingChanges();
		await manager.discardChanges(pending);

		assert.equal(fs.readFileSync(path.join(dir, 'tracked.md'), 'utf8'), 'original');
		assert.equal(fs.existsSync(path.join(dir, 'untracked.md')), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('findFilesWithConflictMarkers: 识别残留冲突标记', async () => {
	const dir = await makeRepo();
	try {
		fs.writeFileSync(
			path.join(dir, 'conflict.md'),
			['<<<<<<< HEAD', 'a', '=======', 'b', '>>>>>>> origin/main'].join('\n'),
			'utf8'
		);
		fs.writeFileSync(path.join(dir, 'clean.md'), 'ok', 'utf8');

		const manager = new GitManager(dir);
		const marked = await manager.findFilesWithConflictMarkers(['conflict.md', 'clean.md']);
		assert.deepEqual(marked, ['conflict.md']);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getFileDiff: 未跟踪文件返回新增内容', async () => {
	const dir = await makeRepo();
	try {
		fs.writeFileSync(path.join(dir, 'note.md'), 'hello', 'utf8');
		const manager = new GitManager(dir);
		const pending = await manager.getPendingChanges();
		const entry = pending.find(change => change.path === 'note.md');
		assert.ok(entry);

		const diff = await manager.getFileDiff('note.md', entry);
		assert.ok(diff.text.includes('hello'));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('resetStaged: 空仓库调用不抛错', async () => {
	const dir = await makeRepo();
	try {
		const manager = new GitManager(dir);
		await assert.doesNotReject(() => manager.resetStaged());
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
