# QQ 表情包库与发送策略：设计调查

实现规格见 [add-qq-sticker-library](../openspec/changes/add-qq-sticker-library/proposal.md)。以下命令在实例目录使用 `./bm`；后文保留 2026-12-27 的调查数据与试验边界。

## 操作示例

```sh
./bm qq sticker-save '{"sequence":1024,"segment":1,"tags":["大笑","猫猫"],"examples":["笑不活了"]}'
./bm qq sticker-search '{"sequence":1024,"tag":"哈哈哈"}'
./bm qq image '{"sequence":1024,"stickerId":1}'
./bm qq sticker-manage '{"sequence":1024,"id":1,"action":"update","autoEnabled":true}'
./bm qq sticker-manage '{"sequence":1024,"id":1,"action":"get"}'
```

`sequence` 用来确定会话，也可用 `account`、`kind`、`peer`。收藏本地文件用绝对 `path` 和明确会话、`scope:conversation|account` 代替消息定位。收藏和本地直发用 ffprobe、ffmpeg 校验，不会转码。`update` 可改 `tags`、`description`、`examples`、`scope`、`enabled`、`autoEnabled`，`delete` 删除条目；禁用后仍可查询和管理。

### 发送与查询

以下发送命令会实际发 QQ。每次新发使用不同操作 ID，重试沿用原 ID 和完全相同的意图。

```sh
./bm qq reply r1 1024 '啊？' --sticker 震惊
./bm qq send r2 group 333 '稍等' --no-sticker
./bm qq sticker-send '{"operation":"s1","sequence":1024,"id":1}'
./bm qq sticker-send '{"operation":"s2","sequence":1024,"tag":"大笑"}'
./bm qq sticker-send '{"operation":"s3","kind":"private","peer":"222","path":"/home/agent/pictures/cat.gif"}'
./bm qq operation-status r1
```

普通 `send`/`reply` 不带选项才会参与概率抽取。启用自动发送需要同时打开策略 `auto.enabled` 和具体条目的 `autoEnabled`。按父操作或 `sticker.operation` 查询：`MATCHING` 正在匹配，`QUEUED` 已排队，`PENDING` 已登记派发，`SENT` 网关已确认，`SKIPPED` 不再发送。文字确认 30 秒后未派发的任务失效。重启只续办仍有效且未派发的任务；`UNKNOWN` 先查历史核实，不能换新 ID 盲目重发。附发失败不影响文字结果。

## 目标和边界

Agent 看图、判断是否值得收藏，并给出标签和使用场景。BM 保管原文件、检索、抽取概率、安排发送和记录回执。一次附带表情不要求 Agent 先搜图、再发文字、再调用一次发图工具。收藏库归 BM 实例管理，不等同于写入 QQ 客户端的“我的表情”。

确认的使用方式：

1. 发送或回复文字时指定标签，BM 自动选图，文字成功后间隔几百毫秒作为另一条消息发送。
2. 未指定时可按热配置的概率附带表情，触发结果在本次发送工具内可见；抽取概率和如何选图是两项独立配置。
3. 主动单发，可指定库内编号、标签，**也可直接使用 Agent 自己保存的本地图片**。直接发送不要求先收藏，不自动加入概率池。

首版以图片表情为主。`face` 是 QQ 系统表情，`mface` 是带商城参数的表情，消息反应又是另一种操作；不将这些类型假装为可下载的普通图片。保留原有普通图片发送能力。

## 现有入口与网关证据

- [`src/onebot.ts`](../src/onebot.ts) 的 `image()`、[`src/qq-image.ts`](../src/qq-image.ts) 的 `openQqImage()` 已支持原图、长图预览、切片及嵌套转发定位。Pi 可将符合限制的图片随工具结果交给模型；DSH 原生工具返回路径等结构化结果，不假定每个宿主或模型都已看过原图。
- [`src/qq-outbound.ts`](../src/qq-outbound.ts) 已能从 BM 所在机器的绝对路径读取附件；`prepareParts()` 将实际发送载荷与历史摘要分离。当前读取上限为 12 MiB，出站附件合计上限为 8 MiB。首版收藏和本地直发按 8 MiB 校验，不静默压缩、拆图或丢帧。
- 远程只读探测确认 LLOneBot 8.3.2、OneBot v11，`can_send_image` 返回可用。核对该版本 [图片枚举](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/dc2b2b90092ef0f571b5546878288b83fff1e436/src/ntqqapi/types/msg.ts#L147-L150)、[入站转换](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/dc2b2b90092ef0f571b5546878288b83fff1e436/src/onebot11/transform/message/incoming.ts#L79-L90)、[出站转换](https://github.com/LuckyLilliaDev/LuckyLilliaBot/blob/dc2b2b90092ef0f571b5546878288b83fff1e436/src/onebot11/transform/message/outgoing.ts#L140-L148)：`image.data.subType` 为 `1` 时请求表情小图，`0` 为普通图片。字段为驼峰，不是 `sub_type`。不把匹配标签、私人描述写进 QQ 的 `summary`。未知提供者可退到普通图片并说明实际发送方式；不得因显示形式不确定而重发。尚未对真实客户端试发。
- 调查时近七天只读聚合：8,234 个入站 `image` 段中 4,959 个为 `subType=1`。497 条已确认的文字类出站记录中有 237 条与同会话上条文字间隔不足十秒。统计口径包含带引用或点名的文字，不等于 497 个独立 Agent 回合。自动发送需要冷却，不能把每条连续短句当成独立机会无限追加。

## 收藏与管理

Inbox 将已识别的图片表情显示为 `[表情包:1]`，与 `[图:1]` 一样使用零基原段下标。Agent 先用 `qq_media_view` 查看，再自行选择是否收藏。沿用现有 `sequence + segment`，转发图片沿用工具返回的 `forwardPath`、`node`、`imageSegment`，不让 Agent 重新数图。

收藏参数示例。原生工具按项目约定加 `bm_` 前缀，CLI、MCP 和两种宿主共用校验和执行逻辑。

```json
{
  "sequence": 1024,
  "segment": 1,
  "tags": ["无语", "翻白眼", "猫猫"],
  "description": "猫猫翻白眼，适合无奈地吐槽",
  "examples": ["我还能说什么", "不知道怎么回了"],
  "scope": "conversation",
  "autoEnabled": false
}
```

- `qq_sticker_save`：从上述消息定位或独立的本地 `path` 二选一导入。默认取 `split=never` 的原图，不把长图预览或切片误作原图。`tags` 必填；说明和典型台词可选。返回短 ID、格式、标签与是否重复。
- `qq_sticker_search`：按编号、标签或短描述查找，默认只返回少量候选的编号、标签和简述。需要看图时通过 `qq_media_view` 的库内 ID 分支读取。不要把整个表情库注入模型上下文。
- `qq_sticker_manage`：修改标签、描述、台词、使用范围和自动资格，禁用、删除、查看统计。编辑影响索引，不改已发送记录。
- `qq_sticker_send`：独立发送，见下节。

原文件保存在实例私有目录 `stickers/<摘要前缀>/<摘要>.<格式>`，不引用临时 URL、rkey、网关路径或媒体缓存寿命。按实际字节校验格式、尺寸、大小及可解码性，保留 JPEG、PNG、GIF、WebP 原文件。临时文件写完后原子改名，以内容 SHA-256 去重。SQLite 保存文件摘要、大小、格式、尺寸、条目 ID、标签、说明、台词、来源定位、账号和作用域、启用状态、自动资格和使用统计。文件可共用，授权和标签按条目隔离；同范围重复收藏合并标签，不自动扩大范围或开启自动发送。删除条目会取消其待发任务，最后一个条目删除后回收原文件。

默认限定来源会话，并允许显式提升为同一账号下通用；本地导入没有来源时显式选择作用域。跨群检索、自动匹配和按 ID 发送均先检查范围。只有明确允许自动使用的条目能进入概率池。

## 三种发送方式

| 方式 | 调用示例 | 行为 |
| --- | --- | --- |
| 指定标签附发 | `qq_reply({operation:"r1", sequence:1024, text:"啊？", sticker:"震惊的猫"})` | 也支持 `qq_send`。匹配失败仍发送文字，返回未匹配原因；不改抽随机图。 |
| 概率附发 | `qq_send({operation:"r2", kind:"group", peer:"333", text:"笑死我了"})` | 未传 `sticker` 才走概率；`sticker:false` 显式禁止本次附发。未触发时保持既有响应。 |
| 主动按 ID 或标签 | `qq_sticker_send({operation:"s1", sequence:1024, id:128})` | 也可用 `tag:"委屈"`。直接发送一条，不递归附发。 |
| 主动发自存图片 | `qq_sticker_send({operation:"s2", kind:"private", peer:"222", path:"/home/agent/pictures/cat.gif"})` | 不查标签、不入库、不抽概率，按图片表情形式发送；如需普通大图，继续用 `qq_send.parts`。 |

主动发时 `id`、`tag`、`path` 恰选一个；目标用本地消息序号，或账号、会话类型及对端。`path` 是 **BM 所在主机**上的绝对路径，复用 `encodeLocalFile` 的非符号链接、普通文件和大小检查，验证图片后通过 Base64 送给异机网关。禁止把路径、原图 Base64 或凭据存入回执和消息板。首次操作记录内容摘要，重试先查既有操作，不因文件已改动、移走或标签库变化改发另一张。

### 回执、延迟与恢复

```text
qq_send / qq_reply -> register parent -> OneBot -> SENT
                                                   |
                                  choose once + persist job
                                                   |
                       tool receives QUEUED <------+--> due -> child operation
                                                                |
                                             qq_operation_status <--- receipt
```

工具返回（节选）：

```json
{"operation":"r2","status":"SENT","sticker":{"trigger":"auto","id":128,"operation":"sticker-…","status":"QUEUED","delayMs":462}}
```

- 只有父消息确认 `SENT` 后才允许附发。`QUEUED` 仅代表任务已落盘，不等于 QQ 已收到。没有合适候选可报告 `SKIPPED` 和原因；概率未命中无需增加响应字段。显式标签优先，不做第二次抽取。
- [`src/supervisor.ts`](../src/supervisor.ts) 的 `sendQq()` 也承载管理、撤回、上传等操作。触发点应限于正常聊天发送入口，不能对所有出站回执添加表情。不要在串行 `receiveCommands()` 中等待几百毫秒或加载模型。延迟从主消息确认起算，建议随机 300–800 ms；后台任务计入停机和升级排空。
- 扩展 [`src/inbox.ts`](../src/inbox.ts) 出站台账。将显式标签或禁发意图计入幂等校验；父操作首次完成时在同一事务保存抽取结论、策略版本与唯一任务或跳过状态。耗时匹配在事务外完成；若采用异步匹配，先记录待匹配状态，返回真实阶段而非虚构 ID。已经选定的 ID、摘要、目标、子操作 ID 和到期时间不得重抽。`qq_operation_status` 可由父 ID 查询关联状态。
- 发送前重查账号、会话许可、只读状态、条目资格、撤回和过期条件。只恢复仍新鲜且确认未派发的任务；已派发但结果不确定沿用 `UNKNOWN`，不自动重发。主消息成功、附图失败时两条结果独立，不能让 Agent 误以为应重发文字。两次真实发送各有独立历史、回执和撤回定位。
- 表情子操作不应更新群聊回复注意力窗口或覆盖原对话对象；查询最近有效发送时显式排除附发子操作。主动独立发表情仍按正常发言处理。直接引用已发图片仍按现有引用规则处理。

## 热配置与无模型匹配

```sh
./bm config get stickers
./bm config update stickers '{"auto":{"enabled":true,"probability":0.08,"mode":"keyword"},"overrides":{"group":{"probability":0.04},"111:group:333":{"enabled":false}}}'
./bm config update stickers '{"auto":{"enabled":false}}'
./bm config reset stickers
```

`auto` 和 `delay` 合并更新；`overrides` 整表替换，账号、会话类型、完整会话依次覆盖，全局关闭不能被覆盖。`delay.minMs/maxMs` 默认 300/800，允许 0–10000。`auto.cooldownSeconds/maxPerHour/avoidRecent` 默认 120/10/8。更新或重置可在最后附上读取到的 revision。

新增 `stickers` 配置作用域，沿用 [`src/runtime-config.ts`](../src/runtime-config.ts) 的读取、更新、重置、版本冲突检查和持久化。默认行为如下。

| 项目 | 建议 |
| --- | --- |
| 自动开关和概率 | 默认关闭；试点可从 `0.08` 开始。允许按账号、群聊/私聊、具体会话覆盖。 |
| 频率控制 | 同会话冷却 120 秒、最近 8 张降权、每小时最多 10 张；同一可识别的 Agent 回合、同一会话最多自动附发一次。并发时原子预留额度。 |
| 适用范围 | 仅普通含文字的聊天，排除 Debug、系统、管理、撤回、文件、语音、转发以及表情自身。允许单次禁发。热关闭取消未派发的自动任务，不重抽排队任务。 |
| 选图模式 | `random` 只在合格池随机；`keyword` 使用下述规则；`semantic` 可选本地模型辅助。低置信度不发，除非明确配置纯随机。 |

**无需 Embedding 即可使用。** 优先处理 Agent 已提供的意图，避免让程序从一句话重新猜一次。匹配流程：

1. 先按账号、范围、启用状态、自动资格、冷却过滤。精确 ID 不参与模糊匹配。
2. 归一化全半角、大小写、空白、重复语气词和标点。保留原文，仅在检索副本中把“哈哈哈哈哈哈哈”收敛成“哈哈哈”。
3. 先查标签和别名，例如“笑不活了/绷不住了/哈哈哈”归到“大笑”。收藏时 Agent 可给少量典型台词，常见意图可共用词表。
4. 仍不确定时按中文二元词组、关键词与典型台词重合度排序，标签权重高于场景描述，单字噪声不单独触发。可参考 [`src/memory.ts`](../src/memory.ts) 的中文检索逻辑。否定、反讽和严肃通知优先放弃自动附图，不把“没哭”简单当作“哭”。
5. 先选意图，再在该意图内少量高分候选中按近期使用降权随机，避免把几个相反情绪混在一起抽。没有足够证据时，明确的标签请求或已经抽中的自动模式报告 `SKIPPED`，不补发无关图片。

## 可选的本地向量方案

### 可选接入

仅支持已经部署在本机、兼容 OpenAI `/v1/embeddings` 的文本服务。以 BGE 中文小模型为例，先用模拟台词对照规则结果；确认服务返回按 `index` 编号的 512 维向量后再设置：

```sh
./bm config update stickers '{"embedding":{"endpoint":"http://127.0.0.1:8080/v1/embeddings","model":"bge-small-zh-v1.5","dimensions":512,"threshold":0.72,"margin":0.08},"auto":{"mode":"semantic"}}'
```

这不会自动启用概率发送。`embedding` 整项替换，设为 `null` 可断开。仅接受数字回环地址、不跟随重定向。更换权重时使用不同的模型版本名；例句优先，未提供时使用标签。缓存只含库内文本的摘要和向量，不缓存对话查询向量。阈值是试用值；对照同一组典型台词和不应发图的反例，记录命中、误发、拒绝率以及资源占用再调参。

### 环境与选择

只读调查时目标机为 x86-64、2 vCPU、支持 AVX2，内存总量 3,718 MiB、当时可用约 2,173 MiB，已有约 997 MiB 交换空间在用。快照不是资源保证。优先评估单线程 CPU，不要求 GPU 或外部 API。

- [BAAI/bge-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5)：中文文本向量，512 维。可选 [GGUF F16](https://huggingface.co/CompendiumLabs/bge-small-zh-v1.5-gguf)（47,886,240 字节）配 llama.cpp，或 [ONNX INT8](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781/onnx)（`model_int8.onnx` 23,903,394 字节）配 ONNX Runtime。权重大小不是进程内存，运行库、分词器、缓存和线程均有开销。两种格式需要分别验证。
- 可选独立本地进程，通过私有 IPC 或仅回环地址提供文本向量，不阻塞 Supervisor 和 Inbox。按需启动、限制线程和队列，模型缺失、超时、负载高时退到词法匹配。默认不向外部发送聊天内容，不将模型打进 BM 必装包。
- 优先向量化**典型回复台词**而非只编码画面描述；按意图共享若干台词向量，再在该意图下挑图片。精确标签、ID、本地路径和纯随机均不需要推理。向量只在语义模式、概率命中且规则不能定夺时使用。允许按置信度和前两名差距拒绝匹配；阈值需用独立样本校准，不能照搬别的模型分数。
- SQLite 存归一化向量和模型版本、维度、池化、文本摘要等元数据。每一万条 512 维 Float32 约 19.5 MiB，不含索引和运行库；首版按范围过滤后在内存算余弦相似度即可。编辑台词按需重算；换模型时分版本重建，禁止混用不兼容向量。无需专门的向量数据库。

### 探索性试验：速度不是主要难点

开发机 Intel Core Ultra 9 275HX，`llama-cpp-python` 0.3.35，现有 BGE 中文小模型 GGUF F16（SHA-256 `ab9b81d9cd329c712eee379cf0068eabe6a5e2a01d0def61535eba9384085e2c`），CPU 单线程、128 token 上下文、CLS 池化、L2 归一化，无查询前缀。先编码八组描述，再用十句模拟文字每句重复十次；短句编码和八候选打分中位 3.42 ms，P95 4.83 ms；进程峰值 RSS 约 119 MiB，加载模型前约 41 MiB。**不是服务器实测**，不含网络、磁盘检索或真实发送。

对比同一模型两种检索输入：A 每类一条“标签 + 画面说明”；B 每类三条例句分别编码，取该类最高分。例如“晚安”由“晚安 睡觉 猫猫钻被窝”改为“晚安啦 / 快去睡吧 / 好好休息”。八类为大笑、无语、委屈、震惊、安慰、点赞、晚安、同意。以下是模拟结果摘选，不是独立准确率评测。

| 待发送文字 | A 第一名 | B 第一名 |
| --- | --- | --- |
| 哈哈哈哈哈哈哈 | 震惊 0.518 | 大笑 0.927 |
| 早点休息吧 | 同意 0.525 | 晚安 0.802 |
| 我竟然不知道该怎么反驳你 | 无语 0.422 | 无语 0.620 |
| 行，知道了 | 同意 0.498 | 无语 0.638 |
| 服务器重启完成，稍后再试 | 同意 0.526 | 同意 0.525 |

例句有帮助但也会引入误判。“最像哪一类”并不回答“是否应该发图”。建议首版采用标签、别名、例句及可配置随机，留出本地 BGE 接口；先做只记录候选、不发送的对照评测，再决定是否开启向量辅助。

## 验收重点

- 普通图、表情小图、GIF、嵌套转发、重复收藏、原缓存删除、超限文件和私有图片隔离；真实客户端另核对动图播放及小图效果。
- 三种发送方式，尤其是未入库的本地图片可直发且不被自动收藏；分别验证 CLI、MCP、Pi、DSH。检查历史、工具回执和日志不泄漏文件路径与载荷。
- 在模拟 OneBot 下验证概率 0/1、显式覆盖、同会话连发、不同会话、热更新、冷却、到期、父消息撤回、同操作并发重试、断线与重启时不重复发图。检查附发不会刷新回复注意力。
- 对比纯规则和混合检索的合适率、误发率、放弃率与重复率；在目标机隔离测量冷启动、峰值内存、P95、对 Inbox 延迟的影响。未通过前不自动开启向量服务或概率发送。
