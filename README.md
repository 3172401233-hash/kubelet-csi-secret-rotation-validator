# kubelet-csi-secret-rotation-validator

确定性的 CSI 卷附件隔离验证器，用于复现并拦截 Secret 轮换、Pod 重启与节点插件升级同时发生时的存储身份混淆问题。

零运行时依赖，仅使用 Node.js 内置模块与内置 test runner（需要 Node >= 20）。

## 验证目标

- 每个 volume attachment 只绑定一个有效 Secret、租户和 CSI 节点代次。
- 旧 Secret 无法授权新挂载，控制器重启后也无法恢复旧租户的访问上下文。
- 敏感参数不会跨 Pod 传递，跨 Pod 使用次数为零。
- 失败挂载完整回滚；迟到 unmount 不能释放新 attachment。
- 恢复耗时不超过 3 秒，新挂载 P95 不超过 100 毫秒。
- Secret 引用、attachment、mount session、等待 Pod 均有内存硬上限。
- 未参与轮换的卷保持访问，不受同节点其他卷 churn 影响。

## 目录结构

```
src/
  controller.js          顶层 CSI 控制器，编排轮换/升级/重启/恢复
  attachment-manager.js  attachment 发布、fence key、回滚与迟到 unmount 防护
  secret-store.js        Secret 轮换、敏感参数 Pod 租约与跨 Pod 审计
  mount-session.js       挂载会话注册表与定向失效
  node-registry.js       节点插件代次
  wal.js                 持久日志与控制器重启重放
  wait-queue.js          等待 Pod 队列（硬上限）
  limits.js              资源硬上限与峰值统计
  mutex.js               按 volume 串行化的互斥锁
  scenarios.js           全量混沌场景编排
test/                    17 个 node:test 用例
scripts/run-scenario.js  可直接运行的场景报告
docs/design.md           不变量与设计细节
```

## 使用

```bash
npm test
npm run perf
npm run scenario
```

`npm run scenario` 输出一次完整混沌演练的拒绝码、迟到 unmount 结果、恢复耗时、重挂 fence key 与资源峰值。

## 错误码

| code | 含义 |
| --- | --- |
| `STALE_SECRET` | 已吊销 Secret 被用于挂载或恢复 |
| `TENANT_MISMATCH` | Secret 租户与请求工作负载租户不一致 |
| `GENERATION_FENCED` | 节点代次或 fence key 已过期 |
| `ATTACHMENT_FENCED` | attachment 已进入 fence 终态 |
| `SENSITIVE_PARAMETER_LEASED` | 敏感参数被第二个 Pod 索取 |
| `ROLLBACK_FAILED` | 失败挂载的清理流程本身失败 |
| `RESOURCE_LIMIT` | 命中 Secret/attachment/session/等待 Pod 硬上限 |
| `RECOVERY_CORRUPTION` | 持久日志中的租户上下文冲突 |
