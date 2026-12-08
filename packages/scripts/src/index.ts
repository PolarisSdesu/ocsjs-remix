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

export function definedProjects(): Project[] {
	return [CXProject, CommonProject, BackgroundProject];
}
