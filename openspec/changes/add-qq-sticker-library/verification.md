# QQ 表情包库验收记录

2026-12-28。隔离运行目录、模拟 OneBot、离线宿主模型。用户侧用法和开关见[操作说明](../../../docs/qq-stickers.md)。

## 回归结果

Node.js 26.13.1、Pi 1.11.0、DSH 0.2.2-rc.5。使用仅本次进程生效的 Pi 路径，`BM_DSH_TEST_BINS=$(which dsh) npm test` 通过 89/89，失败、取消和跳过均为 0（33.38 秒）。`openspec validate add-qq-sticker-library --strict`、`git diff --check` 通过；另检查新增文件行尾、文档本地链接和 JSON 示例。

## 验证路径

- `test/reading-interface.test.mjs`：通过真实 stdio MCP 收取嵌套转发定位、收藏和按 ID 看原图，用 CLI 搜索，比较原字节及独立存储位置。
- `test/qq-sticker.test.mjs`：JPEG、PNG、GIF、WebP 原字节，8 MiB 边界、损坏输入、符号链接、去重及授权隔离。可控时间验证冷却、同批及小时额度、弃发、撤回、过期、重启、子操作失败或未知、网关抢先回显脱敏、引用和回复注意力。
- `test/qq-sticker-policy.test.mjs`：配置版本、覆盖、合并、重置和重启；回环模拟服务覆盖缓存失效、维度错误、零向量、重定向、超时、置信差距及 `MATCHING` 到 `QUEUED`。
- `test/qq-sticker-delivery.test.mjs`：启动真实托管进程、Inbox、Source、命令行和模拟网关。从 CLI 直发自存 GIF，删文件后同操作重试；MCP 共用分发器收藏、按编号发图及概率回复；DSH 插件在测试注册器中按标签单发。核对 `subType:1`、普通附件不变、文字与图片分两次请求、延迟下界、重启恢复、父子回查、使用次数与只读拒绝。
- `test/pi-bridge.test.mjs`：在实际 Pi 1.11.0 与离线模型上执行 `bm_qq_sticker_send`，核对模拟网关收到一张图片并有独立回执。

## 本地模型试验

另用开发机已有 BGE-small-zh-v1.5 GGUF F16，`llama-cpp-python` 0.3.35，CPU 单线程、CLS、归一化。将模型临时封装在回环 HTTP `/v1/embeddings`，用构建产物 `StickerEmbeddings.match` 访问，不经过关键词预筛。三个意图各三条模拟台词，默认 512 维、阈值 0.72、最小分差 0.08；缓存 9 条库内向量。“笑死我了”匹配大笑，“早点休息吧”匹配晚安，“服务器重启完成，稍后再试”放弃匹配。服务已随试验退出，不是生产准确率或性能结论。

## 边界

没有安装线上模型、修改远程配置或向真实 QQ 发送消息。真实 QQ 客户端的小图显示、动画播放和目标服务器资源表现仍需独立验收。自动附发默认关闭，条目自动资格默认关闭；未增加 npm 依赖或模型下载。图片校验使用本机 ffprobe 和 ffmpeg。
