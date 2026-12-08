import { visualizer } from 'rollup-plugin-visualizer';
import { defineConfig, type Plugin } from 'vite';
import { author, description, homepage, license, name } from '../../package.json';
import dotenv from 'dotenv';

const bannerContent = `
/*!
 * ${name} ( ${homepage} )
 * ${description}
 * copyright ${author}
 * license ${license}
 */
`;

/**
 * 在 generateBundle 阶段将 banner 前置到产物代码中
 * （比 vite-plugin-banner 的 writeBundle 文件回写更可靠，压缩后依然生效）
 */
const bannerPlugin = (content: string): Plugin => ({
	name: 'banner',
	generateBundle(_, bundle) {
		for (const file of Object.values(bundle)) {
			if (file.type === 'chunk' && /\.js$/.test(file.fileName)) {
				file.code = `${content}\n${file.code}`;
			}
		}
	}
});

dotenv.config();

// https://vitejs.dev/config/
export default defineConfig({
	esbuild: {
		/** 保留中文等非 ASCII 字符原样输出，避免压缩后乱码 */
		charset: 'utf8',
		/** 保留类名/函数名：OCSWorker 等类名可能被运行时按名引用，且与 scripts 包产物保持一致 */
		keepNames: true
	},
	build: {
		/** 取消css代码分离 */
		cssCodeSplit: false,
		/** 输出路径 */
		outDir: process.env.VITE_BUILD_PATH,
		/** 清空输出路径 */
		emptyOutDir: false,
		/** 是否压缩代码（esbuild 压缩，保留 charset utf8 避免中文乱码） */
		minify: 'esbuild',
		/** 打包库， 全局名字为 OCS */
		lib: {
			entry: './src/index.ts',
			name: 'OCS',
			fileName: () => 'core.js',
			formats: ['umd']
		},
		/**
		 * pnpm link 后 easy-us 被解析到仓库真实路径（如 ../eus/lib），不在 node_modules 内，
		 * 需把该路径纳入 commonjs 转换（easy-us 的 lib 是 CJS 产物）
		 */
		commonjsOptions: {
			include: [/node_modules/, /eus/]
		}
	},

	plugins: [
		/** 仅在 ANALYZE=1 时启用产物体积分析 */
		process.env.ANALYZE === '1' && visualizer(),
		bannerPlugin(bannerContent)
	].filter(Boolean)
});
