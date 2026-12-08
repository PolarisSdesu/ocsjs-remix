import { Project } from 'easy-us';
import { CXProject } from './projects/cx';
import { BackgroundProject } from './projects/background';
import { CommonProject } from './projects/common';

/** 导出所有的 OCS 核心模块 */
export * from '@ocsjs/core';
/** 导出启动函数，以及全局对象 */
export { start, $elements, $store } from 'easy-us';
/** 导出本包的核心脚本工程，开发者调试的时候使用 BackgroundProject 中的注入脚本，访问脚本 window 上下文 */
export { BackgroundProject } from './projects/background';
export { CommonProject } from './projects/common';
export { CXProject } from './projects/cx';
export { RenderScript } from './render';
export { logoSvg } from './utils/ui';
export { startDeepSeekBridge } from './projects/deepseek-bridge';
export {
	setAnswererDeviceFlowProvider,
	getAnswererDeviceFlowProvider,
	loadDeviceFlowTokens,
	clearDeviceFlowTokens,
	refreshDeviceFlowTokens,
	getValidDeviceFlowAccessToken
} from './utils/answerer-device-flow';
export type { AnswererDeviceFlowProvider, DeviceFlowTokens, DeviceCodeInfo } from './utils/answerer-device-flow';
export {
	createDeepSeekAnswererWrapper,
	isDeepSeekAnswererWrapper,
	deepSeekAnswererHandler,
	probeDeepSeekBridge,
	DEEPSEEK_ANSWERER_NAME,
	DEEPSEEK_ANSWERER_URL
} from './utils/deepseek-answerer';
export type { DeepSeekTask, DeepSeekResult } from './utils/deepseek-answerer';

/**
 * 是否运行在 dev 调试版用户脚本中。
 * BackgroundProject 仅用于开发调试（注入脚本访问脚本 window 上下文），
 * dev 版脚本名带 "(dev)" 后缀（见 scripts/build-core.js createDevUserScript），
 * 据此把 BackgroundProject 从 official / common 版的注册列表中剔除，避免生产脚本注入调试逻辑。
 * GM_info 由用户脚本管理器注入；Node 冒烟加载等非脚本环境不存在该全局，走 typeof 防御。
 */
function isDevUserscript(): boolean {
	try {
		return typeof GM_info !== 'undefined' && GM_info.script.name.includes('(dev)');
	} catch {
		// 某些管理器对 GM_info 的访问可能受限，保守按非 dev 处理
		return false;
	}
}

export function definedProjects(): Project[] {
	const projects: Project[] = [CXProject, CommonProject];
	if (isDevUserscript()) {
		projects.push(BackgroundProject);
	}
	return projects;
}
