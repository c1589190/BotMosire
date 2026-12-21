## Purpose

让 Agent 在多人会话中按发送者、媒体类型和时间准确定位原始消息，用有界的结果预览选择目标，并使用稳定的本地序号回查完整内容。

## ADDED Requirements

### Requirement: 组合筛选本地消息
`bm_qq_search` SHALL 支持 `sender`、`segmentTypes`、`until`，与既有条件取交集，段类型列表内任一匹配即可。按发送时间计算毫秒区间 `[since, until)`，缺失时使用接收时间。

#### Scenario: 查找某人最近的视频或文件
- **WHEN** 同群有其他人的视频、时间上限处的文件及目标用户在时间范围内发送的图文视频混合消息
- **THEN** 仅返回目标混合消息一次，筛选发生在按 sequence 倒序分页之前

#### Scenario: 条件无效
- **WHEN** 传入空类型数组、空发送者或 since 大于等于 until
- **THEN** 工具返回参数错误，禁止退化为无过滤查询

### Requirement: 精简结果可回查
工具 SHALL 支持 `compact: true`，保留会话、发送者、时间、段类型、sequence 和分页信息，正文预览最多 120 个 Unicode 码点，省略原始消息段。省略新参数时维持原契约。

#### Scenario: 翻页后查看详情
- **WHEN** Agent 使用同一组过滤条件遍历多页精简结果并按 sequence 调用 `bm_qq_message_get`
- **THEN** 与完整模式返回相同的序号和游标，详情保持原样
