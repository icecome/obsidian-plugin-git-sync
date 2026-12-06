/**
 * 测试用构建：
 * 1) 无 Obsidian 依赖的模块打包成 ESM（供纯逻辑测试）
 * 2) 把 main.ts 以 obsidian -> stub 的方式打包，用于加载冒烟测试
 */
import { build } from 'esbuild';
import { mkdirSync, rmSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const here = dirname(fileURLToPath(import.meta.url));
const outdir = join(here, '.build');

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

await build({
	entryPoints: [
		join(here, '..', 'src', 'gitManager.ts'),
		join(here, '..', 'src', 'safeExec.ts'),
		join(here, '..', 'src', 'statusParser.ts'),
		join(here, '..', 'src', 'i18n.ts'),
		join(here, '..', 'src', 'logger.ts'),
		join(here, '..', 'src', 'sshDiagnostics.ts'),
	],
	outdir,
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'node20',
	sourcemap: false,
	logLevel: 'warning',
});

// 插件入口（obsidian 指向桩），用于 onload 冒烟测试
await build({
	entryPoints: [join(here, '..', 'src', 'main.ts')],
	outfile: join(outdir, 'plugin.js'),
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'node20',
	sourcemap: false,
	logLevel: 'warning',
	external: ['electron'],
	alias: {
		obsidian: join(here, 'obsidianStub.mjs'),
	},
});

console.log('test bundles built');
