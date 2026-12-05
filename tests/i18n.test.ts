import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { t, setLocale, getLocale, detectLocale, statusKeyToText, conflictCodeToText } from './.build/i18n.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(here, '..', 'src');

function collectKeys(): Set<string> {
	const keys = new Set<string>();
	const files = fs.readdirSync(srcDir).filter(file => file.endsWith('.ts'));
	for (const file of files) {
		const content = fs.readFileSync(path.join(srcDir, file), 'utf8');
		const regex = /\bt\(\s*'([^']+)'/g;
		let match: RegExpExecArray | null;
		while ((match = regex.exec(content)) !== null) {
			keys.add(match[1]);
		}
	}
	return keys;
}

test('i18n: 源码中引用的所有 key 在中文与英文词典中都存在', () => {
	const keys = collectKeys();
	assert.ok(keys.size > 50, `expected many keys, got ${keys.size}`);

	const missing: string[] = [];
	for (const locale of ['zh', 'en'] as const) {
		setLocale(locale);
		for (const key of keys) {
			// t() 在缺失时原样返回 key
			if (t(key) === key) missing.push(`${locale}:${key}`);
		}
	}
	assert.deepEqual(missing, []);
	setLocale('zh');
});

test('i18n: 占位符在两种语言中保持一致', () => {
	const keys = collectKeys();
	const problems: string[] = [];

	const placeholders = (text: string): string[] =>
		(text.match(/\{(\w+)\}/g) ?? []).sort().join(',');

	for (const key of keys) {
		setLocale('zh');
		const zh = t(key);
		setLocale('en');
		const en = t(key);
		if (placeholders(zh) !== placeholders(en)) {
			problems.push(`${key}: zh=[${placeholders(zh)}] en=[${placeholders(en)}]`);
		}
	}

	assert.deepEqual(problems, []);
	setLocale('zh');
});

test('i18n: 插值替换与回退', () => {
	setLocale('zh');
	assert.equal(t('notice.committed', { count: 3 }), '已提交 3 个文件');
	assert.equal(t('unknown.key'), 'unknown.key');

	setLocale('en');
	assert.equal(t('notice.committed', { count: 3 }), 'Committed 3 file(s)');
	assert.equal(getLocale(), 'en');
});

test('i18n: 语言探测', () => {
	assert.equal(detectLocale('zh'), 'zh');
	assert.equal(detectLocale('zh-TW'), 'zh');
	assert.equal(detectLocale('en'), 'en');
	assert.equal(detectLocale('de'), 'en');
	assert.equal(detectLocale(undefined), 'zh');
});

test('i18n: 状态与冲突文案映射', () => {
	setLocale('zh');
	assert.equal(statusKeyToText('renamed'), '重命名');
	assert.equal(statusKeyToText('unknown-key'), '更改');
	assert.equal(conflictCodeToText('UU'), '双方修改');
	assert.equal(conflictCodeToText('XX'), '冲突');
});
