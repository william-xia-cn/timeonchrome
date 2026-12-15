# 1.7.69 设备统计快照版本头

本发行分支仅保存可重放修复，不是完整产品源码，不合入 master。

- 从 Architect 的 `extension-managed-1768` 发布源码构建。正式 1.7.68 CRX SHA-256：`b1856267802f2c9b3d7ca5b880e72a4a27dc01479ad093baa58b616ff2a30fce`。
- 应用前核对 `extension/infra/cloud-sync.js` SHA-256：`83b0d490fc941887a8cd98422e15df735d41c31c06b4a735b8e993d4ca2415ba`。在该源码根目录运行 `git apply <补丁目录>/managed-1769.patch`；将专项放到 `tests/unit/` 后用 Node.js 22 运行。
- 首页、分页、失败后重读发送当前 manifest 版本；没有版本则不填。有效统计采用标记和其他请求不变。
- 使用正式受管签名重建同一扩展 ID，正式 1.7.68 与新载荷逐文件比较。只允许 cloud-sync.js 与 manifest 的版本字段变化。
- Guardian 上线信号前不发布。不改终端、配置、原账或其他服务。
