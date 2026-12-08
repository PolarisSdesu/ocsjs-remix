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
	resolve: {
		alias: {
			'@ocsjs/core': '../core/src/index.ts'
		}
	},
	esbuild: {
		charset: 'utf8',
		/** easy-us 通过类名推导自定义元素标签名（如 ConfigElement → config-element），
		 * 压缩混淆会使其变成非法标签名（如 "uu"）导致 customElements.define 抛错、面板无法创建 */
		keepNames: true
	},
	build: {
		/** 取消css代码分离 */
		cssCodeSplit: false,
		/** @ts-ignore 输出路径 */
		outDir: process.env.VITE_BUILD_PATH,
		/** 清空输出路径 */
		emptyOutDir: false,
		/** 是否压缩代码（esbuild 压缩，charset utf8 避免中文乱码） */
		minify: 'esbuild',

		/** 打包库， 全局名字为 OCS */
		lib: {
			entry: './src/index.ts',
			name: 'OCS',
			fileName: () => 'index.js',
			formats: ['umd']
		},
		/**
		 * pnpm link 后 easy-us 被解析到仓库真实路径（如 ../eus/lib），不在 node_modules 内，
		 * 需把该路径纳入 commonjs 转换（easy-us 的 lib 是 CJS 产物）
		 */
		commonjsOptions: {
			include: [/node_modules/, /eus/, /easy-us/]
		}
	},

	plugins: [
		// commonjs(),
		/** 仅在 ANALYZE=1 时启用产物体积分析 */
		process.env.ANALYZE === '1' && visualizer(),
		bannerPlugin(bannerContent)
	].filter(Boolean)
});
