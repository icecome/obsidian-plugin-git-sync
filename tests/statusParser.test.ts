import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	parseStatusZ,
	summarizeStatus,
	extractConflicts,
	parseAheadBehind,
	parseCommitLog,
	hasConflictMarkers,
	isConflictStatus,
} from './.build/statusParser.js';

const NUL = '\u0000';

test('parseStatusZ: 普通条目', () => {
	const out = [' M notes/a.md', 'A  notes/b.md', ' D notes/c.md', '?? notes/d.md', ''].join(NUL);
	const entries = parseStatusZ(out);

	assert.equal(entries.length, 4);
	assert.deepEqual(
		entries.map(e => e.path),
		['notes/a.md', 'notes/b.md', 'notes/c.md', 'notes/d.md']
	);
	assert.equal(entries[0].statusKey, 'modified');
	assert.equal(entries[1].statusKey, 'added');
	assert.equal(entries[2].statusKey, 'deleted');
	assert.equal(entries[3].untracked, true);
});

test('parseStatusZ: 重命名保留新路径，旧路径记录在 origPath', () => {
	// git status --porcelain -z 对重命名的输出顺序是「新路径 NUL 旧路径」
	const out = ['R  dirB/new-name.md', 'dirA/old-name.md', ''].join(NUL);
	const entries = parseStatusZ(out);

	assert.equal(entries.length, 1);
	assert.equal(entries[0].path, 'dirB/new-name.md');
	assert.equal(entries[0].origPath, 'dirA/old-name.md');
	assert.equal(entries[0].statusKey, 'renamed');
});

test('parseStatusZ: 复制条目', () => {
	const out = ['C  notes/copy.md', 'notes/origin.md', ''].join(NUL);
	const entries = parseStatusZ(out);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].path, 'notes/copy.md');
	assert.equal(entries[0].origPath, 'notes/origin.md');
	assert.equal(entries[0].statusKey, 'copied');
});

test('parseStatusZ: 重命名后紧跟普通条目，不会错位', () => {
	const out = ['R  b.md', 'a.md', ' M c.md', ''].join(NUL);
	const entries = parseStatusZ(out);
	assert.equal(entries.length, 2);
	assert.equal(entries[0].path, 'b.md');
	assert.equal(entries[0].origPath, 'a.md');
	assert.equal(entries[1].path, 'c.md');
});

test('parseStatusZ: 冲突状态识别', () => {
	const out = ['UU both.md', 'AA added.md', 'DD deleted.md', 'UD mod-del.md', ''].join(NUL);
	const entries = parseStatusZ(out);
	assert.equal(entries.length, 4);
	assert.ok(entries.every(e => e.conflicted));
	assert.equal(entries[0].statusKey, 'conflict');

	const conflicts = extractConflicts(entries);
	assert.deepEqual(
		conflicts.map(c => c.file),
		['both.md', 'added.md', 'deleted.md', 'mod-del.md']
	);
});

test('isConflictStatus: 仅冲突码返回 true', () => {
	for (const code of ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']) {
		assert.equal(isConflictStatus(code), true, code);
	}
	for (const code of [' M', 'A ', '??', 'R ', 'C ']) {
		assert.equal(isConflictStatus(code), false, code);
	}
});

test('parseStatusZ: 空输入与畸形输入不抛错', () => {
	assert.deepEqual(parseStatusZ(''), []);
	assert.deepEqual(parseStatusZ(NUL), []);
	assert.deepEqual(parseStatusZ(' M'), []);
});

test('summarizeStatus: 统计口径', () => {
	const out = [' M a.md', '?? b.md', ' D c.md', 'R  e.md', 'd.md', 'UU f.md', ''].join(NUL);
	const stats = summarizeStatus(parseStatusZ(out));
	assert.equal(stats.modified, 1);
	assert.equal(stats.untracked, 1);
	assert.equal(stats.added, 1); // 未跟踪计入新增
	assert.equal(stats.deleted, 1);
	assert.equal(stats.renamed, 1);
	assert.equal(stats.conflicted, 1);
	assert.equal(stats.total, 5); // 重命名占用两个 token，但只算一个条目
});

test('parseAheadBehind: 解析 rev-list 输出', () => {
	assert.deepEqual(parseAheadBehind('2\t3\n'), { ahead: 2, behind: 3 });
	assert.deepEqual(parseAheadBehind('0 0'), { ahead: 0, behind: 0 });
	assert.deepEqual(parseAheadBehind(''), { ahead: 0, behind: 0 });
	assert.deepEqual(parseAheadBehind('bad data'), { ahead: 0, behind: 0 });
});

test('parseCommitLog: 解析 %x1f 分隔', () => {
	const out = ['abc123\u001fAlice\u001f2024-01-01 10:00:00 +0800\u001finit', ''].join('\n');
	const commits = parseCommitLog(out);
	assert.equal(commits.length, 1);
	assert.deepEqual(commits[0], {
		hash: 'abc123',
		author: 'Alice',
		date: '2024-01-01 10:00:00 +0800',
		subject: 'init',
	});
	assert.deepEqual(parseCommitLog(''), []);
});

test('hasConflictMarkers: 三标记齐全才判定为残留', () => {
	const full = ['<<<<<<< HEAD', 'a', '=======', 'b', '>>>>>>> origin/main'].join('\n');
	assert.equal(hasConflictMarkers(full), true);
	assert.equal(hasConflictMarkers('<<<<<<< HEAD\na\n'), false);
	assert.equal(hasConflictMarkers('normal content'), false);
	assert.equal(hasConflictMarkers(''), false);
});
