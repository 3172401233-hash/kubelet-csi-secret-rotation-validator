# CSI Secret 轮换期间的卷附件隔离设计

## 1. 威胁场景

以下事件在同一时间窗口内发生：

1. 凭据 Secret 从 `secret-v1` 轮换为 `secret-v2`，旧 Secret 被吊销。
2. 使用卷的 Pod 重启，产生新的 Pod UID。
3. 节点 CSI 插件升级，节点代次（generation）递增。
4. 重启后的新 Pod 仍携带旧 Secret 发起 `NodeStageVolume/NodePublishVolume`。
5. 另一个节点拿到新 Secret，但代表另一个租户身份访问同一卷。
6. 旧工作负载的迟到 `NodeUnpublishVolume` 到达，试图释放新 Pod 的卷会话。
7. CSI controller 重启，需要从持久日志恢复卷访问上下文。

## 2. 核心不变量

| 编号 | 不变量 | 强制位置 |
| --- | --- | --- |
| I1 | 每个 volume attachment 只绑定一个有效 Secret、一个租户、一个 CSI 节点代次 | `AttachmentManager.publish` |
| I2 | 已吊销 Secret 不能授权新挂载，也不能在恢复后继续访问卷 | `SecretStore.requireValid`、`CSIController.restartController` |
| I3 | Secret 中的敏感参数在同一 Secret 引用下只能租给一个 Pod，跨 Pod 使用次数必须为零 | `SecretStore.materialize` |
| I4 | Pod 重启与插件升级必须 fence 旧存储身份，挂载会话不得转移给其他工作负载 | `CSIController.restartPod`、`upgradeNodePlugin` |
| I5 | 挂载失败必须完整回滚 attachment、mount session 与 Secret 租约 | `AttachmentManager.rollback` |
| I6 | 迟到 unmount 携带旧 fence key 时必须被拒绝，不能释放新 attachment | `AttachmentManager.unpublish` |
| I7 | controller 恢复只能重建与持久日志一致的租户上下文，冲突日志直接拒绝恢复 | `WriteAheadLog.replay` |
| I8 | 未参与轮换的卷及其挂载会话保持可访问 | 定向失效 `MountSessionRegistry.invalidate` |

## 3. Fence Key

每个 attachment 在发布时计算不可变的复合 fence key：

```
fenceKey = volumeId | tenantId | secretRef | nodeId | nodeGeneration
```

- 任一维度变化（Secret 轮换、租户变化、节点插件升级）都会产生不同的 key。
- mount session 在打开时记录所属 fence key，关闭时必须提供匹配的 key。
- `unpublish` 使用节点当前代次重新计算期望 key，使旧代次的迟到请求稳定得到 `GENERATION_FENCED`。
- 被 fence 的 attachment 进入终态，只有显式 `reattachVolume`（清理旧记录 + 新 Secret 重新发布）才能恢复访问。

## 4. 敏感参数租约

`SecretStore` 同时维护：

- `liveMaterialization`：当前仍持有某 Secret 敏感参数的 Pod，Pod 重启/unmount/失败回滚时立即释放。
- `audience`：每个 Secret 被哪些 Pod 接触过的只增审计集合。
- `violations`：跨 Pod 敏感参数传递被拦截的次数。

同一 Secret 引用第二次被不同 Pod 物化时抛出 `SENSITIVE_PARAMETER_LEASED`；轮换后的新 Pod 必须使用新 Secret 引用，因此正常路径下跨 Pod 使用次数保持为 0。

## 5. 失败回滚

`publish` 在节点插件失败（通过 `failAfterSessionOpen` 注入）时执行：

1. 关闭本次打开的 mount session（按 fence key 精确匹配）。
2. 释放本次 Pod 的 Secret 租约。
3. 仅当 attachment 由本次请求创建且未发布成功时删除记录，绝不清理既有 attachment。
4. 写入 `ATTACHMENT_ROLLBACK` 日志。

清理本身失败时包装为 `RollbackError`，避免出现“静默半挂载”。

## 6. 控制器恢复

WAL 按 `ATTACHMENT_PUBLISH → ATTACHMENT_PUBLISHED / ATTACHMENT_FENCED / ATTACHMENT_UNPUBLISH / ATTACHMENT_ROLLBACK` 顺序重放：

- 重建 attachment 索引，并校验同一 volume 的租户身份一致，冲突抛出 `RECOVERY_CORRUPTION`。
- 会话只在 fence key 与恢复出的 attachment 完全一致时保留，否则定向失效。
- 重放后 Secret 已吊销或租户不符的 attachment 标记 `STALE_SECRET_ON_RECOVERY`，不会恢复出旧租户上下文。

## 7. 性能与资源硬上限

- 热路径只操作内存 `Map`，新挂载 P95 由 `node:test` 实测，预算为 100 ms。
- WAL 重放为单次线性扫描，恢复预算为 3 s。
- `ResourceTracker` 对 Secret 引用、attachment、mount session、等待 Pod 分别强制硬上限，超限抛出 `RESOURCE_LIMIT` 并计入 `rejected`，峰值记录在 `report().resources.peak`。

## 8. 并发模型

`KeyedMutex` 按 volume 串行化所有发布/卸载操作，不同 volume 之间完全并行。这样既消除同卷竞态，又保证未受影响卷的访问不被阻塞。
