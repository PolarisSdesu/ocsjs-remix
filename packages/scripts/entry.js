/* eslint-disable no-undef, max-len */
/// <reference path="./global.d.ts" />

// 环境检测
if (
	[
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
	].some((api) => typeof Reflect.get(globalThis, api) === 'undefined')
) {
	const open = confirm(
		`OCS网课脚本不支持当前的脚本管理器（${GM_info.scriptHandler}）。` +
			'请前往 https://docs.ocsjs.com/docs/script 下载指定的脚本管理器，例如 “Scriptcat 脚本猫” 或者 “Tampermonkey 油猴”'
	);

	if (open) {
		window.location.href = 'https://docs.ocsjs.com/docs/script';
	}
	return;
}

// 预设题库配置设备授权流渠道（OAuth 2.0 Device Authorization Grant，配置经 GM 加密通道同步，全程不在当前页面暴露）
// 对接方案：.codebuddy/plans/题库配置设备授权流-对接方案.md
// 题库站生产环境设备流服务端就绪前保持注释停用；未注册时一键获取入口不显示，用户走代码配置弹窗手动填写
// OCS.setAnswererDeviceFlowProvider({
// 	name: '言溪题库',
// 	issuer: 'https://tk.enncy.cn'
// });

const infos = GM_info;

(function () {
	'use strict';

	// DeepSeek 网页答题的应答端：主脚本经 @match 注入 chat.deepseek.com，
	// 该页面只跑桥接监听，不启动 OCS 面板（协议见 src/projects/deepseek-bridge.ts）。
	// 注意：完整 OCS bundle 由 userscript 的 @require（构建时内联 dist/index.js）加载，
	// 在本入口执行前已整体运行，入口层无法再省掉这部分加载——若把桥接拆成独立 chunk，
	// 会破坏 UMD 单 bundle 约束（dist/index.js 必须独立可加载且导出 startDeepSeekBridge），
	// 因此这里只在入口层惰性化：DeepSeek 域名下直接短路，不触碰其余导出与 OCS 面板初始化。
	if (location.hostname === 'chat.deepseek.com') {
		OCS.startDeepSeekBridge();
		return;
	}

	const { start, definedProjects, CommonProject, RenderScript, logoSvg } = OCS;
	const projects = definedProjects();

	// 运行脚本
	start({
		OCS_TYPE: 'main',
		projects: projects,
		renderConfig: {
			renderScript: RenderScript,
			styles: [STYLE],
			defaultPanelName: CommonProject.scripts.guide.namespace,
			title: `${logoSvg} OCS <span style="font-size: 12px; color: #969696;">v${infos.script.version}</span>`
		},
		updatePage: 'https://docs.ocsjs.com/docs/update'
	});
})();
