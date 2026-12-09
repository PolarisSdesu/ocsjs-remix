<div align="center">

<div style="padding:8px;border-radius:100%;background:white;width:124px;height:124px">
<img src="docs/logo.png" width=124 height=124  >
</div>

# ocsjs-remix

> ocsjs-remix：基于上游 [OCS 网课助手](https://github.com/ocsjs/ocsjs) 裁剪的精简版，**仅保留超星（学习通）平台**，并接入 **DeepSeek AI 网页答题**

当前版本：**1.0.0**

</div>

---

## 这是什么

上游 [ocsjs](https://github.com/ocsjs/ocsjs) 支持多个网课平台，本仓库只保留**超星（学习通 / chaoxing.com）**的逻辑，裁掉了智慧树、智慧职教、继续教育、i 课程、雨课堂等平台，同时在原架构上做了增强：

- **单平台精简**：删除其余全部平台代码，构建产物从上游多平台体积显著缩减
- **DeepSeek AI 网页答题**：无需付费题库 API，题目自动发给你已登录的 DeepSeek 网页对话，答案走 OCS 原有回填引擎（协议移植自 ScriptCat 脚本 [9018](https://scriptcat.org/zh-CN/script-show-page/9018)，MIT）
- **性能优化**：构建压缩（-50%）、题库缓存命中零延迟、DeepSeek 请求合并（5 题一轮对话）、DOM 等待全面 MutationObserver 化、内存泄漏修复、图片传输保留原格式（上行体积降 5-10 倍）

上游的超星功能全部保留：章节测验 / 作业 / 考试自动答题、视频 / 文档自动学习、字体反混淆（font-decrypt）、题库配置与缓存、AI 图片题优化等。

## 安装使用

### 1. 安装脚本管理器

[Scriptcat 脚本猫](https://docs.scriptcat.org/) 或 [Tampermonkey 油猴](https://www.tampermonkey.net/)。

### 2. 安装主脚本

从 [Releases](https://github.com/PolarisSdesu/ocsjs-remix/releases) 下载对应版本的 `ocs.user.js`，拖入脚本管理器安装；也可以从源码构建（见下文），再把 `dist/ocs.user.js` 拖入脚本管理器（或新建脚本粘贴内容）。

### 3. 勾选 AI 答题

OCS 面板 → 通用 → 自动答题 → 勾选「**DeepSeek AI 网页答题**」。

主脚本已内置 DeepSeek 桥接（会自动注入 [chat.deepseek.com](https://chat.deepseek.com/) 页面），**无需再单独安装伴生脚本**——只需在浏览器中打开并登录 DeepSeek 网页对话，答题时该标签页保持开启即可。答题流程中题干+选项会自动批量发给 DeepSeek（5 题一组一轮对话），答案由 OCS 自动匹配选项并回填。未配置题库时它也可作为独立答题来源。

### 4. 配置题库（可选，与 AI 答题互补）

OCS 面板 → 通用 → 自动答题 → 题库配置，粘贴题库接口配置（格式同上游 ocsjs）。

## 从源码构建

```bash
pnpm install

# 类型检查
node node_modules/typescript/bin/tsc --noEmit -p packages/scripts/tsconfig.json

# 完整构建（需 gulp + 各包 .bin 在 PATH，详见 AGENTS.md）
node node_modules/gulp/bin/gulp.js -f scripts/build-core.js
```

产物在 `dist/`：

| 文件 | 说明 |
|---|---|
| `ocs.user.js` | 主脚本（超星页面自动运行；同时注入 chat.deepseek.com 作为 AI 答题应答端） |
| `ocs.common.user.js` | 全域名通用版 |
| `ocs.meta.js` | 脚本元信息 |
| `index.js` / `core.js` | UMD 库（开发调试用，全局名 `OCS`） |
| `style.css` | 样式资源 |

详细架构、约定与注意事项见 [AGENTS.md](AGENTS.md)，版本变更见 [CHANGELOG.md](CHANGELOG.md)。

## 与上游的主要差异

| | 上游 ocsjs | ocsjs-remix |
|---|---|---|
| 平台 | 超星等 6 个平台 | 仅超星 |
| AI 答题 | 无 | DeepSeek 网页桥接 |
| 搜题延迟 | 每题固定 3s | 缓存命中即时返回 |
| 构建产物 | 未压缩 | esbuild 压缩（-50%） |
| DOM 等待 | 大量轮询 | MutationObserver 为主 |

## 致谢

- [ocsjs](https://github.com/ocsjs/ocsjs) — 上游项目，本仓库的全部基础架构来自它
- [ScriptCat 9018「学习通 AI 助手」](https://scriptcat.org/zh-CN/script-show-page/9018) — DeepSeek 网页桥接协议来源（MIT）

## 许可

[MIT](LICENSE)（继承上游）
