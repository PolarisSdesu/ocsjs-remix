// @ts-check

const { series, parallel } = require('gulp');
const del = require('del');
const util = require('util');
const { version } = require('../package.json');
/** @type {(...args: any[])=> Promise<void>} */
const execOut = util.promisify(require('./utils').execOut);
const { createUserScript, createMetaFile } = require('../packages/utils');
const path = require('path');
const dotenv = require('dotenv');
const fs = require('fs');
const { build: buildStyle } = require('./build-style');

dotenv.config();

const distPath = process.env.BUILD_PATH || '../dist';
console.log('BUILD_PATH: ', distPath);
const distResolvedPath = path.resolve(__dirname, distPath);

function cleanOutput() {
	return del([distPath, '../lib'], { force: true });
}

async function testResolver() {
	await execOut('tsx ../tests/resolver.test.ts');
}

/**
 * pnpm 严格布局下 esbuild 仅作为 vite 的传递依赖存在（根 node_modules 无软链），
 * 从 vite 的安装路径间接解析，避免为此新增根依赖。
 */
function requireEsbuild() {
	const viteDir = path.dirname(
		require.resolve('vite/package.json', {
			paths: [path.join(__dirname, '../packages/scripts'), path.join(__dirname, '../packages/core')]
		})
	);
	return require(require.resolve('esbuild', { paths: [viteDir] }));
}

/**
 * 用 esbuild 压缩 style.css 到 dist/style.min.css。
 * build-style.js 保持"压缩由下游决定"的语义：可读的 style.css 仍供 dev 脚本（file:// 资源）与日常调试使用，
 * 仅 official / common 版在 userscript 内联处（下游）使用压缩产物。
 */
async function minifyCss() {
	const esbuild = requireEsbuild();
	const outfile = path.join(distResolvedPath, 'style.min.css');
	fs.mkdirSync(distResolvedPath, { recursive: true });
	await esbuild.build({ entryPoints: [CSS_PATH], outfile, minify: true, charset: 'utf8' });
	return outfile;
}

/**
 * core 与 scripts 两侧互不依赖，并行构建；侧内 tsc -> vite 仍有产物依赖，保持串行
 */
async function buildPackages() {
	/** tsc 增量构建：tsBuildInfoFile 放在 node_modules/.cache（cleanOutput 只清 distPath 与 ../lib，不会误删） */
	fs.mkdirSync(path.join(__dirname, '../packages/core/node_modules/.cache'), { recursive: true });
	fs.mkdirSync(path.join(__dirname, '../packages/scripts/node_modules/.cache'), { recursive: true });
	await Promise.all([
		(async () => {
			await execOut('tsc --incremental --tsBuildInfoFile node_modules/.cache/tsc-core.tsbuildinfo', {
				cwd: '../packages/core'
			});
			await execOut('vite build', { cwd: '../packages/core' });
		})(),
		(async () => {
			await execOut('tsc --incremental --tsBuildInfoFile node_modules/.cache/tsc-scripts.tsbuildinfo', {
				cwd: '../packages/scripts'
			});
			await execOut('vite build', { cwd: '../packages/scripts' });
		})()
	]);
}

const CSS_PATH = path.join(__dirname, '../packages/scripts/assets/css/style.css');

/**
 * 加载 dist 产物（清除 require 缓存，供 dev 监听模式重复调用）
 * @returns {import('../packages/scripts/src/index')}
 */
function loadDistOcs() {
	const distIndex = path.join(distPath, 'index.js');
	delete require.cache[require.resolve(distIndex)];
	// @ts-ignore
	return require(distIndex);
}

/** @return {import('../packages/utils').CreateOptions} */
function createOptions(ocs, cssPath = CSS_PATH) {
	const { CXProject } = ocs;
	const projectList = `【${CXProject.name}】`;

	const matchMetadata = Array.from(
		new Set(
			ocs
				.definedProjects()
				.map((p) => (p.domains || []).map((d) => `*://*.${d}/*`))
				.flat()
		)
	);

	return {
		parseRequire: true,
		parseResource: true,
		resourceBuilder: (key, value) => `const ${key} = \`${value}\`;`,
		metaDataFormatter: {
			header: '==UserScript==',
			footer: '==/UserScript==',
			prefix: '// ',
			symbol: '@',
			gap: '\t'.repeat(4)
		},
		metadata: {
			name: 'OCS Remix 网课助手（超星版）',
			version: version,
			description: [
				'ocsjs-remix：基于上游 OCS(online-course-script) 网课助手裁剪的精简版，仅保留超星（学习通）平台，',
				`支持 ${projectList} 的学习、作业、考试自动答题，并接入 DeepSeek AI 网页答题。`,
				'具体的功能请查看脚本悬浮窗中的教程页面。'
			].join(' '),
			author: 'enncy',
			license: 'MIT',
			namespace: 'https://enncy.cn',
			homepage: 'https://docs.ocsjs.com',
			source: 'https://github.com/ocsjs/ocsjs',
			icon: 'https://cdn.ocsjs.com/logo.png',
			connect: [
				'enncy.cn',
				'icodef.com',
				'ocsjs.com',
				'zaizhexue.top',
				'localhost',
				'127.0.0.1',
				// 智慧树阿里云资源，应用： 图片题资源访问
				'aliyuncs.com'
			],
			match: [
				...matchMetadata,
				// DeepSeek 网页答题的应答端：主脚本同时注入 DeepSeek 页面（入口按域名分流）
				'https://chat.deepseek.com/*'
			],
			grant: [
				'GM_info',
				'GM_getTab',
				'GM_saveTab',
				'GM_setValue',
				'GM_getValue',
				'unsafeWindow',
				'GM_listValues',
				'GM_deleteValue',
				'GM_notification',
				'GM_xmlhttpRequest',
				'GM_getResourceText',
				'GM_addValueChangeListener',
				'GM_removeValueChangeListener'
			],
			require: [path.join(__dirname, distPath, 'index.js')],
			resource: [`STYLE ${cssPath}`],
			'run-at': 'document-start',
			antifeature: 'payment'
		},
		entry: path.join(__dirname, '../packages/scripts/entry.js'),
		dist: path.join(__dirname, distPath, 'ocs.user.js')
	};
}

/** 深拷贝派生 options：metadata 内含数组/嵌套对象，派生版本的改动不能污染基础版本 */
function deriveOptions(base) {
	// @ts-ignore
	return Object.assign({}, base, { metadata: JSON.parse(JSON.stringify(base.metadata)) });
}

/**
 * 生成开发调试脚本（ocs.dev.user.js）。
 * entry.dev.js 的内容会被原样内联进用户脚本（script.builder.ts），
 * 因此 entry 文件改动后必须重新执行本函数，Tampermonkey 中才能拿到最新入口代码。
 * @param {import('../packages/utils').CreateOptions} [base] 基础 options（official 版），省略时独立准备环境（dev-core.js 调用路径）
 */
async function createDevUserScript(base) {
	if (base === undefined) {
		require('browser-env')();
		// @ts-ignore
		globalThis.unsafeWindow = {};
		base = createOptions(loadDistOcs());
	}

	/** 从 official options 派生，避免重复 loadDistOcs + createOptions */
	const devOpts = deriveOptions(base);
	devOpts.parseRequire = false;
	devOpts.parseResource = false;
	devOpts.metadata.name = devOpts.metadata.name + '(dev)';
	// dev 版样式保持可读的原始 style.css（file:// 资源，不内联）
	devOpts.metadata.require = ['file:///' + path.join(distResolvedPath, 'index.js')];
	devOpts.metadata.resource = [`STYLE file:///${CSS_PATH}`];
	devOpts.entry = path.join(__dirname, '../packages/scripts/entry.dev.js');
	devOpts.dist = path.join(distResolvedPath, 'ocs.dev.user.js');
	console.log('createUserScript: ', devOpts.metadata.name, devOpts.dist);
	await createUserScript(devOpts);
}

async function createUserJs() {
	/** 模拟浏览器环境（一次加载，供官方 / dev / common 三个产物共用） */
	require('browser-env')();

	/** 先编译样式（easy-us 基础样式 + OCS 自定义样式），保证 style.css 为最新 */
	await buildStyle();

	/** official / common 版内联压缩后的样式（压缩由下游内联处决定，见 minifyCss 注释） */
	const minCssPath = await minifyCss();

	/** 导出样式文件（可读版，供 dist 产物引用与排查） */
	fs.copyFileSync(CSS_PATH, path.join(distResolvedPath, 'style.css'));

	// @ts-ignore
	globalThis.unsafeWindow = {};

	const ocs = loadDistOcs();

	const officialOpts = createOptions(ocs, minCssPath);
	console.log('CreateUserScript: ', officialOpts.metadata.name, officialOpts.dist);
	await createUserScript(officialOpts);
	console.log('createMetaFile: ', path.join(distResolvedPath, 'ocs.meta.js'));
	await createMetaFile({ dist: officialOpts.dist, metaDist: path.join(distResolvedPath, 'ocs.meta.js') });

	/** 创建调试脚本（从 official options 派生） */
	await createDevUserScript(officialOpts);

	/** 创建全Connect域名通用脚本（从 official options 派生） */
	const commonOpts = deriveOptions(officialOpts);
	commonOpts.metadata.name = commonOpts.metadata.name + ' - 全域名通用版';
	const connect = Array.isArray(commonOpts.metadata.connect) ? commonOpts.metadata.connect : [];
	connect.push('*');
	commonOpts.metadata.connect = connect;
	commonOpts.entry = path.join(__dirname, '../packages/scripts/entry.common.js');
	commonOpts.dist = path.join(distResolvedPath, 'ocs.common.user.js');

	console.log('createUserScript: ', commonOpts.metadata.name, commonOpts.dist);
	await createUserScript(commonOpts);
}

exports.createDevUserScript = createDevUserScript;
exports.default = series(
	cleanOutput,
	// 题库解析器单测与产物构建互不依赖，并行执行
	parallel(testResolver, buildPackages),
	createUserJs
);
