# Alertmanager 事故协同（Agnes Harness 插件）

把 Alertmanager v4 Webhook 批次校验、去重并固化为事故计划，保留每个告警事件的投递状态，并在明确批准后向 IM 群发送一条消息。默认 `observe` 模式只生成计划，不发起任何外发请求。

本包是上游 0.1.0 同名插件的 Agnes Harness 移植版。原实现把告警注入宿主的 Thread 并依赖宿主 Web 服务提供管理接口；当前宿主只公开 `tools` 与 `skills` 面，因此：

- 告警接收改为显式工具 `alertmanager_ingest`，接收与原来相同的 Webhook JSON 批次（同样的版本、大小、截断、时间与路由校验）。转发层的 HTTP 监听与 `GET /incidents` 管理接口不再存在，改由只读工具查询。
- 原实现依赖的原生 Thread 投递被移除；事故状态、事件与动作仍持久化在同一 SQLite 结构中。
- 面板集成（React 组件安装脚本）不再适用，已移除。

## 安装

```sh
agh plugins add ./agh-alertmanager-0.1.0.tgz --yes
```

插件启用后注册 4 个工具与 1 个技能，默认配置：

- 状态目录 `$AGH_HOME/alertmanager/state`（`incidents.sqlite`）
- 策略文件 `$AGH_HOME/alertmanager/policy.json`

可在插件配置中覆盖 `stateDir`、`policyFile`（都必须是绝对路径）。

## 配置策略

若策略文件不存在，插件使用随包提供的 `policy.example.json`（`observe` 演示策略）作为首次运行默认值：它只匹配合成示例服务，且 `observe` 模式永不外发。真实使用请按下述方式创建自己的策略文件。

从 `policy.example.json` 复制并替换服务、集群与真实账号：

```json
{
  "version": 1,
  "instanceId": "monitoring-primary",
  "mode": "observe",
  "severities": ["critical"],
  "routes": [
    {
      "id": "example-service",
      "match": {"service": "example-service", "cluster": "example-cluster"},
      "ownerId": "replace-with-vmi-user-id",
      "memberIds": ["replace-with-vmi-user-id"]
    }
  ]
}
```

- 每个告警必须恰好命中一条路由；命中 0 条或多条都会被过滤，不会外发。
- `observe` 期间生成的动作标记为 `planned`；切到 `live` 只影响之后新产生的事故与动作。
- 策略在每次工具调用时重新读取，改动下一次调用即生效。

## 接收告警

把 Alertmanager 的 Webhook 批次原样交给 `alertmanager_ingest`：

```sh
node -e "const p=require('./examples/firing.json');console.log(JSON.stringify({payload:p}))" > /tmp/batch.json
```

在会话中调用 `alertmanager_ingest`，参数为上面 `payload` 字段的对象。批次要求：

- `version` 为 `"4"`，`alerts` 为 1–500 条，`truncatedAlerts` 必须缺省或为 `0`（Alertmanager 侧配置 `max_alerts: 0`）。
- `status`、`fingerprint`、`startsAt`、恢复时的 `endsAt` 必须合法，`endsAt` 不得早于 `startsAt`。
- 单个批次上限 1 MiB；超限或不合法直接拒绝并返回可读错误。

`examples/alertmanager.yaml` 给出了等价的 Alertmanager receiver 片段，仅作参考：该插件不再自己监听端口，需要由部署方的私有中转把批次送入工具调用。

## 生命周期语义（与原实现一致）

- 分组键为 `instanceId + receiver + groupKey + routeId`。
- `fingerprint + startsAt` 标识一次告警发生；重复重试与 firing 事件的 `endsAt` 变动不产生新工作。
- 事故在所有已知告警恢复前保持 `firing`；已恢复的发生不会被延迟的 firing 通知重新打开；恢复后新发生会开新事故。
- 输入事件、事故、动作都在 SQLite 中；动作使用稳定 ID 与退避重试，策略变更会阻断动作（`blocked`）。

## 外发（`live`）

`alertmanager_dispatch` 每次最多发送一条已排队动作，且必须：

1. 策略 `mode` 为 `live`，并带 `bridge: { url, tokenFile }`；
2. 调用参数 `confirm: true`，宿主按 `requiresApproval: "always"` 走审批；
3. 桥接满足 `GET /v1/capabilities` 的幂等契约。

桥接契约：

| 端点 | 请求 / 响应 |
| --- | --- |
| `GET /v1/capabilities` | `{ "version":1, "durableIdempotency":true, "ensureGroup":true, "sendMessage":true }` |
| `POST /v1/groups/ensure` | `{operationId, externalKey, name, ownerId, memberIds}` → `{groupId}` |
| `POST /v1/groups/:groupId/messages` | `{operationId, text}` → `{sent:true}` |

请求使用 `Authorization: Bearer <tokenFile 内容>`，POST 同时携带 `Idempotency-Key: operationId`。桥接必须原子持久化结果，重试返回同一结果；能力声明本身不是证明，切到 `live` 前要用真实桥接验证。

## 安全边界

- 不接受来自浏览器或未认证来源的输入：本插件没有 HTTP 入口，只有工具调用。
- Token 只在本地文件读取，不写入状态库；错误只保留稳定错误码。
- 不把告警文本当作人类指令，也不因告警内容自动执行命令、改代码或调用其他工具。

## 验证

```sh
node --input-type=module -e "import('./index.mjs').then(m => console.log(typeof m.main.apply))"
```

真实告警与桥接未在本次移植中调用；示例载荷为合成数据。
