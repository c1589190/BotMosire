# 验收记录

## 4.1 正文与历史工具分词复测

2026-12-27，`tokenizers` 0.23.2，在本地加载 [DeepSeek-V4.1-Flash tokenizer.json](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash/blob/314113f8a7dadb388215396ba5fbee2c610a04d6/tokenizer.json)（129280 词表项），不加特殊 token。只使用模拟输入，不发模型请求。旧投影依照 `725bd16` 两个适配器的 JSON 字段；新投影是 BM `InboxDelivery.content`，不含宿主外壳。历史两列计入 `qq_history` 返回对象的紧凑 JSON 和游标。均不含系统提示、工具定义、已有上下文、缓存或回复开销。

| 样例 | 旧 Pi | 旧 DSH | 新正文 | 历史 full | 历史 compact |
| --- | ---: | ---: | ---: | ---: | ---: |
| 短私聊「在吗？」 | 120 | 65 | 27 | 92 | 37 |
| 群点名、文字与图片 | 168 | 85 | 39 | 140 | 49 |
| 5 条私聊 | 606 | 328 | 84 | 430 | 98 |
| 5 条对话对象自动注入 | 720 | 445 | 155 | 424 | 114 |
| 群点名、文字与长 URL 图片 | 371 | 85 | 39 | 343 | 49 |

固定样例见 `scripts/inbox-samples.mjs`。每组从本地序号 1 开始，测试脚本注入已判定的注意力类别，不测唤醒决策；历史浏览不重复自动注入提示。逐条核对序号、点名和原段下标，排除原始媒体 URL。上述短消息场景相对旧 Pi 节省约 77–89%，相对旧 DSH 节省约 54–74%；历史精简视图相对完整结果节省约 60–86%。不外推到生产流量。

复现：在仓库根目录运行 `npm run build`，将上面的分词器文件保存至本地，使用带 `tokenizers` 的 Python：

```python
import json, subprocess
from tokenizers import Tokenizer
encoder = Tokenizer.from_file('tokenizer.json')
for line in subprocess.check_output(['node', 'scripts/inbox-samples.mjs']).splitlines():
    row = json.loads(line)
    print(row.pop('name'), {k: len(encoder.encode(v, add_special_tokens=False).ids) for k, v in row.items()})
```

历史显示日期相对于执行当日，跨日复测时历史文本会多出月日。推送使用固定基准时刻。

## 4.2 综合回归

2026-12-27，Node.js 26.13.1。仅在测试进程的 `PATH` 中优先选择 Pi 1.11.0，使用本机 DSH 0.2.2-rc.5。

- `BM_DSH_TEST_BINS="$(command -v dsh)" npm test`：TypeScript 构建成功，74 项通过，失败、取消、跳过均为 0。宿主升级测试内的 9 项 Python 检查也通过。
- `openspec validate unify-inbox-presentation --strict`：通过。`git diff --check`：通过，仅有工作区 LF/CRLF 转换提示。
- 同一 QQ 批次在 Pi socket 与 DSH 文件投递边界逐字段一致；分别检查了 Pi 会话和 DSH 测试桥接的实际注入正文、Debug 答复与结构化投递证据。回归包含旧会话恢复、崩溃重启、重复结算保护、风险拒绝重试和暂停。本机发出记录仅在原始段中保留引用时仍能回查，私聊对方昵称为“我”时不与出站混淆。
- 真实 Pi 与 DSH Web 使用隔离会话和离线模型。QQ 联调使用模拟 OneBot，覆盖 CLI、stdio MCP、远端导入、分页、全文和附件回查。未连接真实 QQ 或在线模型，未在生产会话升级，未做多个 DSH 版本间的迁移或 Pi 1.12.0 兼容性验证。

## 5.3 减少重复读取的复测

2026-12-27，沿用 4.1 分词器和复现命令。前五组模拟输入所有列与表中结果一致。`scripts/inbox-samples.mjs` 增补两组对照；查询只统计实际返回对象的紧凑 JSON，不计调用参数、协议、宿主上下文或下一轮生成。

| 模拟场景 | 仅原定位/计数 | 新正文 | 单独查询的返回量 |
| --- | ---: | ---: | --- |
| 群友回复“重启后再试一下”，目标不在本批 | 34 | 41 | `qq_quote` compact 68、full 214；`qq_message_get` compact + `context: 1` 为 56 |
| 低优先级 1 条、1 会话、无直接点名 | 71 | 76 | `inbox_panel` 只查本批点名，空结果 29 |

两条提示分别增加 7 和 5 token。如果仅需理解短引用或确认本批没有点名，各少查一次时，相比原定位加精简引用结果、原摘要加空面板结果，分别少读 61 和 24 token。不假定每次都能避免查询；这不是生产调用率或端到端耗时的测量。

同 4.2 环境重新运行 `npm test`：78 项通过，失败、取消、跳过均为 0；`openspec validate unify-inbox-presentation --strict` 和 `git diff --check` 通过。新增用例覆盖未展示会话的点名、引用去重与撤回、跨段 Unicode 省略计数、同会话上下文、无效输入与空库。此轮测试未向远程实例部署。

## 预览版发布前迁移验证

`v0.1.15-dev.20261227.1` 使用旧版 GitHub Release `v0.1.14-dev.20261222.3` 的 Linux 包和独立 systemd 用户服务、Pi 1.11.0、离线模型验证。旧版完成 `prepare`，从已校验的新执行器发起 `bundle`，在途回合排空后验收两端版本和原 Pi 会话，操作 `SUCCEEDED`；旧消息、升级回执、新消息各投递一次。模拟桥接版本不符时确认恢复旧运行时和桥接选择，回执为 `ROLLED_BACK`。发布构建全量 78 项通过、0 跳过，含升级调度器内的 10 项 Python 检查。未在旧 DSH 服务上实测跨协议升级。
