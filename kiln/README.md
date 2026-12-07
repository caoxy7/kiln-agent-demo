# Kiln 通用 Agent Demo

在同一聊天入口提问、读取附件、做数据汇总，并生成可下载的文件或可运行的单页应用。刷新页面后可以继续当前任务，打开已经交付的成果和旧版本。

## 本地运行

需要 Node.js 24 和 pnpm 11。命令在 `kiln/` 下运行。

```sh
pnpm install --frozen-lockfile
pnpm build
for kiln_migration in drizzle/*.sql; do
  node --import ./scripts/sites-env.mjs ./node_modules/wrangler/bin/wrangler.js d1 execute DB --local --config dist/server/wrangler.json --persist-to .wrangler/state --file "$kiln_migration" || break
done
pnpm start --port 8787 --var KILN_FIXTURE_MODEL:1
```

首次运行时应用所有本地迁移。已有第 8 版数据库时只需应用新的 `drizzle/0001_artifact_workbench.sql`。后续启动直接运行最后一条命令。程序监听 `http://127.0.0.1:8787`。带示例参数的本地模型适配器用于无密钥测试，CSV 解析、计算、状态持久化和成果保存仍走正式实现。

接入真实模型时，在被 Git 忽略的本地 `.dev.vars` 中设置 `DEEPSEEK_API_KEY`，再运行 `pnpm start --port 8787`。托管环境使用 Codex Sites 的服务端 secret 配置这个变量，随后部署生效。当前模型为 DeepSeek 的 `deepseek-flash`。

## 验收流程

1. 打开首页，选「分析销售数据」。保留示例附件并提交，得到总营收 ¥24,800 的简报和可筛选看板。
2. 打开看板、选择地区，确认总额和列表随选择变化。换一份不同的 CSV 可以检验数据来源和汇总口径。
3. 发送「按营收降序排列看板」。打开第 2 版，核对顺序。旧版本仍可从原来的成果卡打开。
4. 刷新页面，从对话记录确认消息、工具事件和两个版本仍在。运行中刷新会从最近已提交的步骤继续。
5. 展开网页预览下方的验收卡，运行看板筛选计划。打开另一个版本后，可对比源代码变化和相同验收步骤的结果。
6. 在已完成的销售任务下点击「保存为 CSV 工作流」，从顶部「工作流」中选中它，换一份列名兼容的 CSV 再运行。

单元测试使用 `pnpm test`，类型检查使用 `pnpm typecheck`。本地测试服务启动后运行 `pnpm test:api`，覆盖真实 Worker 与 D1 的 HTTP 流程，包括重复提交、并发、匿名会话隔离、恢复及版本更新。

预览交互回归可在安装 Chromium 后运行 `pnpm test:browser`。已安装 Chrome 时，也可运行 `KILN_BROWSER_CHANNEL=chrome pnpm test:browser`。

启动本地测试 Worker 后运行 `KILN_BROWSER_CHANNEL=chrome pnpm test:workbench`，可以复跑验收卡、录制修复、版本对比和工作流。用 `KILN_TEST_ORIGIN` 指定本地端口。

## 执行与部署

- Sites Worker 按模型轮次推进任务。D1 保存对话、检查点、可公开展示的执行事件及成果。页面关闭后停止推进，重新打开时继续。
- 模型通过约束工具接口读取文件、计算 CSV、保存成果或发起澄清。会话归属和每次运行的预算在服务端校验。成功回复和最新草稿在同一个 D1 批处理中提交。
- `web_search` 使用同一个 DeepSeek 服务端密钥调用 `deepseek-flash` 的原生联网工具。用户要求查找资料、核实事实或获取最新信息时，Agent 可调用搜索，查询与结果数量写入执行记录，回答和来源面板使用真实结果链接。每次任务最多发起三次搜索请求。[DeepSeek Web Tools](https://api-docs.deepseek.com/guides/web_tools/)
- 预览在隔离的 iframe 中执行，前端区分已加载和运行报错。生成源文件可下载。平台端只在语法与产物校验通过后保存草稿，实际网页功能通过浏览器验收。
- 部署使用 Codex Sites 的 Worker 与 D1 绑定。生产环境缺少模型密钥时，API 返回可识别的配置错误。上线前需在托管地址发起一次真实的 DeepSeek 工具调用，再用无痕窗口核对公开演示路径。
