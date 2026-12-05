# Changelog

All notable changes to this project will be documented in this file.

## [1.2.0] - 2026-12-06

### Fixed

- 同步锁：提交预览模态框以任何方式关闭（Esc / 点击遮罩 / 取消）都会释放锁，不再出现「同步正在进行中」死锁
- 重命名解析：`git status --porcelain -z` 的重命名条目改为保留新路径、记录旧路径，暂存时同时处理新旧路径
- 命令注入：所有 git/ssh/ssh-keygen 调用改为参数数组（execFile/spawn），不再拼接 shell 字符串；分支名与提交信息校验补强
- 凭据检查与清除：改用 stdin 传入 `git credential fill/reject`，不再依赖被拦截的 shell 管道
- 连接测试：网络探测改为真实 TCP 连接，不再恒返回成功
- 诊断自动修复改为可逆（记录原值，可一键还原），不再写入全局 `http.sslVerify=false`
- 推送/立即同步失败时同样进入诊断流程（此前仅拉取有诊断）
- `resetStaged` 在空仓库下不再抛错

### Added

- 忽略规则：初始化时写入推荐 `.gitignore`，设置页可追加自定义路径，提交预览与面板支持「忽略此路径」
- 状态面板（侧边栏 ItemView）：分支、领先/落后、待提交更改、冲突、最近提交、最近错误
- 提交历史与文件历史，支持查看提交差异与按提交还原文件（还原前自动快照）
- 提交前差异预览、文件搜索与状态筛选、单文件放弃更改
- 冲突解决：默认不预选策略、必须逐项确认、手动解决前校验残留冲突标记、并排对比、解决后推送二次确认
- 自动同步拆分为「自动提交（防抖）」与「自动推送（定时）」，无人值守路径不弹交互式模态框，失败指数退避重试
- 拉取策略可选（merge / rebase / ff-only）
- HTTPS（用户名 + Token）与 SSH 密钥认证真正生效（GIT_SSH_COMMAND / credential approve）
- 失败系统通知、操作日志（落盘）、诊断包导出
- 首次配置向导
- 界面中英文双语，可跟随 Obsidian 语言
- 单元测试与集成测试（`npm test`），PR 校验 CI

## [1.1.0] - 2026-03-09

- 改进 Git 流程和错误处理

## [1.0.0] - 2024-01-01

### Added
- Initial release
- SSH and HTTPS authentication support
- Git credential manager integration (Windows, macOS, Linux)
- Auto sync functionality with configurable interval
- Real-time status bar display with change statistics
- Connection diagnostics tools
- Security features (command injection protection, path traversal protection, sensitive information sanitization)
