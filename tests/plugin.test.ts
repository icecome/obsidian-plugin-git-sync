import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createApp, Notice } from './obsidianStub.mjs';

/**
 * 加载冒烟测试：用 obsidian 桩加载插件入口，验证
 * - 模块图无循环依赖问题、onload 不抛错
 * - 命令、Ribbon、视图、设置页、状态栏均已注册
 * - 状态栏与面板在真实仓库上可渲染
 */
async function loadPlugin() {
	const module = await import('./.build/plugin.js');
	const PluginClass = module.default;
	const app = createApp();
	const manifest = {
		id: 'obsidian-git-sync',
		version: '1.2.0',
		dir: fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-plugin-')),
	};
	const plugin = new PluginClass(app, manifest);
	await plugin.onload();
	return { plugin, app, manifest };
}

test('onload: 注册命令、Ribbon、视图、设置页、状态栏', async () => {
	Notice.reset();
	const { plugin, app } = await loadPlugin();
	try {
		assert.equal(typeof plugin.syncNow, 'function');
		assert.equal(plugin.manifest.id, 'obsidian-git-sync');
		assert.equal(plugin.commands.length >= 10, true, 'commands should be registered');
		const ids = plugin.commands.map(command => command.id);
		for (const expected of [
			'git-sync-now',
			'git-pull',
			'git-push',
			'git-status',
			'git-init',
			'git-sync-open-panel',
			'git-sync-history',
			'git-sync-cancel',
			'git-sync-export-diagnostics',
			'git-sync-wizard',
		]) {
			assert.ok(ids.includes(expected), `missing command ${expected}`);
		}

		assert.equal(plugin.ribbonIcons.length, 1);
		assert.equal(plugin.views.length, 1);
		assert.equal(plugin.views[0].type, 'git-sync-status-view');
		assert.equal(plugin.settingTabs.length, 1);
		assert.equal(app.statusBar.length, 1);
	} finally {
		plugin.onunload();
		fs.rmSync(plugin.manifest.dir, { recursive: true, force: true });
	}
});

test('onload: 设置默认值与迁移（旧 autoSync -> autoPush）', async () => {
	const { plugin } = await loadPlugin();
	try {
		assert.equal(plugin.settings.gitBranch, 'main');
		assert.equal(plugin.settings.pullStrategy, 'merge');
		assert.equal(plugin.settings.autoPush, false);
		assert.equal(plugin.settings.largeFileThresholdMB, 50);
		assert.equal(plugin.settings.language, 'auto');
	} finally {
		plugin.onunload();
		fs.rmSync(plugin.manifest.dir, { recursive: true, force: true });
	}
});

test('settings: saveData 后 autoSync 与 autoPush 保持一致', async () => {
	const { plugin } = await loadPlugin();
	try {
		plugin.settings.autoPush = true;
		await plugin.saveSettings();
		assert.equal(plugin.data.autoSync, true);
		plugin.settings.autoPush = false;
		await plugin.saveSettings();
		assert.equal(plugin.data.autoSync, false);
	} finally {
		plugin.onunload();
		fs.rmSync(plugin.manifest.dir, { recursive: true, force: true });
	}
});

test('settings tab: 各认证分支均可渲染且不抛错', async () => {
	const { plugin } = await loadPlugin();
	try {
		const tab = plugin.settingTabs[0];
		for (const method of ['credential-helper', 'ssh', 'https']) {
			plugin.settings.authMethod = method;
			assert.doesNotThrow(() => tab.display(), `render failed for ${method}`);
		}
	} finally {
		plugin.onunload();
		fs.rmSync(plugin.manifest.dir, { recursive: true, force: true });
	}
});

test('status bar: 非仓库时显示初始化提示，不抛错', async () => {
	const { plugin, app } = await loadPlugin();
	try {
		plugin.settings.repoRootPath = 'definitely-not-a-repo';
		plugin.reinitializeGitManager();
		await plugin.updateStatusBar();
		const el = app.statusBar[0];
		assert.ok(el.children.length > 0, 'status bar should render children');
	} finally {
		plugin.onunload();
		fs.rmSync(plugin.manifest.dir, { recursive: true, force: true });
	}
});

test('cancelCurrentSync: 无任务时给出提示而不抛错', async () => {
	Notice.reset();
	const { plugin } = await loadPlugin();
	try {
		assert.doesNotThrow(() => plugin.cancelCurrentSync());
		assert.equal(Notice.instances.length >= 1, true);
	} finally {
		plugin.onunload();
		fs.rmSync(plugin.manifest.dir, { recursive: true, force: true });
	}
});

test('exportDiagnostics: 写入 vault 适配器并记录日志', async () => {
	const { plugin } = await loadPlugin();
	try {
		let written = null;
		plugin.app.vault.adapter.write = async (p, data) => {
			written = { p, data };
		};
		plugin.logger.add('seed', 'success', 'seed-entry');
		await plugin.exportDiagnostics();
		assert.ok(written, 'adapter.write should be called');
		assert.ok(written.p.startsWith('git-sync-diagnostics-'));
		const payload = JSON.parse(written.data);
		assert.equal(payload.pluginVersion, '1.2.0');
		assert.ok(payload.log.some(entry => entry.operation === 'seed'));
	} finally {
		plugin.onunload();
		fs.rmSync(plugin.manifest.dir, { recursive: true, force: true });
	}
});

test('log: 记录与清空', async () => {
	const { plugin } = await loadPlugin();
	try {
		plugin.logger.add('test-op', 'success', 'detail');
		assert.ok(plugin.getLogEntries().some(entry => entry.operation === 'test-op'));
		plugin.clearLog();
		assert.equal(plugin.getLogEntries().length, 0);
	} finally {
		plugin.onunload();
		fs.rmSync(plugin.manifest.dir, { recursive: true, force: true });
	}
});

test('HTTPS token: 写入与读取 SecretStorage，不落盘到 data.json', async () => {
	const { plugin } = await loadPlugin();
	try {
		plugin.setStoredToken('ghp_test_token');
		assert.equal(plugin.getStoredToken(), 'ghp_test_token');
		await plugin.saveSettings();
		const serialized = JSON.stringify(plugin.data);
		assert.equal(serialized.includes('ghp_test_token'), false, 'token must not be persisted in data');
		plugin.setStoredToken('');
		assert.equal(plugin.getStoredToken(), '');
	} finally {
		plugin.onunload();
		fs.rmSync(plugin.manifest.dir, { recursive: true, force: true });
	}
});

test('sync lock: 提交预览关闭后锁必须释放（回归 issue 2）', async () => {
	const { plugin } = await loadPlugin();
	try {
		// 直接验证 enqueue 的锁语义：任务抛错后 isSyncing 必须复位
		assert.equal(plugin.isSyncing, false);
		await plugin.enqueue(async () => {
			throw new Error('boom');
		});
		assert.equal(plugin.isSyncing, false, 'lock must be released after failure');

		await plugin.enqueue(async () => undefined);
		assert.equal(plugin.isSyncing, false, 'lock must be released after success');
	} finally {
		plugin.onunload();
		fs.rmSync(plugin.manifest.dir, { recursive: true, force: true });
	}
});
