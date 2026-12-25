# Changelog

## [1.7.83 受管版] — 2026-12-26

- 历史统计单日异常时，其他日期继续上传。缺口补齐后才推进连续确认日期。
- 家长控制台对账单列更正来源不足的记录，保留其余日期和设备的可核对结果。

## [1.7.82 受管版] — 2026-12-24

- 修复切页、读取失败和首次加载时驻留图标看似恢复默认图的问题。没有适用读数时显示横线，状态待核时显示问号。Popup 顶部图标跟随状态配色。
- 同一档案短时同步失败时保留当天已结算的学习与复合累计。部分用量已确认到限时休息角标显示 0。

## [1.7.81 受管版] — 2026-12-24

- 网页当天确认无用量时正常发布零快照，后到消费接替零快照，跨日空候选不阻塞真实用量重试。
- 家长预算、孩子今日概览和 Popup 在用量部分待核时保留已确认消费，标明余额上限。沿用原有到限控制。

## [1.7.80 受管版] — 2026-12-23

- 部分用量待核时，已核实的消费达到日或周休息预算即触发原有控制。复合用量未耗尽自身额度时不因休息到限误拦。
- 旧版 Native 无法识别的网页到限原因由控件确认。保留原有强行使用规则、再次提醒和最终上限，不改变计时和历史原账。

## [1.7.79 受管版] — 2026-12-22

- 可计时的浏览器内部页归入其他时间。保留已有豁免和普通网页归类，不改历史原账。
- 恢复连接后独立重试原段上传，保留逐条确认。共享同步摘要增加当前会话的计时、前台分段和队列诊断。
- 修正同目标多桶首末时间的统计核对，紧急压缩后按可证明的原始桶重建日周用量。旧压缩缺证不推算。

## [1.7.78 受管版] — 2026-12-21

- 驻留图标沿用品牌图形，用底色提示能否休息。学习和复合显示累计分钟与上三角，休息显示可用分钟与下三角。
- Popup 同步休息状态底色，优化首屏宽度和加载，避免打开时先闪现旧菜单。
- 本次仅更新 Chrome 受管渠道，沿用 1.7.77 签名身份、权限和更新地址。

## [1.7.76] — 受管控件同档案绑定

修复电脑时钟稍慢时误拒绝有效证明的问题。签发时间最多可领先本机 5 秒，到期时间保持不变。

## [1.7.75] — 受管控件使用计划状态与余额核对

共享同步摘要分别显示最近刷新回执、Chrome 和 Native 当前采用状态。同日同修订时显示日周余额，撤回后清除旧信息。补充同档案证明换证与过期诊断。

## [1.7.74] — 2026-12-19，受管控件应用合计读取

先读取并保存合计，再按当前证明请求来源分项。分项失败保留合计。诊断按请求列出耗时、响应状态和失败阶段。

## [1.7.73] — 2026-12-19，受管控件同档案桥接

- 在受管 1.7.72 上拒绝跨连接发送旧绑定、过期证明与迟到回执，新连接合并重复尝试。管理页显示最近尝试和错误码。Guardian 支持可选请求关联，兼容旧客户端。

## [1.7.71] — 2026-12-19，网页跨日发布保护

- 正式托管包基于已验签 1.7.70，只加入跨日发布保护与版本号。原段上传成功后继续核对最新日统计，防止跨日清理造成漏发。同版重试保留对账异常状态。生产更新源及签名包哈希已核对，12 月 15 日派生统计已补足 1,776 秒，周统计仅计一次。

## [1.7.66] — 2026-12-14，正式受管更新站

- 按当日休息累计配置接入独立软提醒，Windows 2.6.74 使用 1.59.0 契约配对。配置未启用则不触发。
- 从现有主线构建，包含已验收的网页与媒体计时修复。沿既有 Chrome 签名身份发布，生产部署 `0c7ce471`。正式 Chrome 与 WPF 的实机提醒和去重仍待验。

## [1.7.65] — 2026-10-21，正式内部托管已回读

- 汇入已验证的当前桶读取、同身份缓存和改绑隔离，以及旧共享业务链清理；保留1.58.0控件协议，不因Mac登记适配升级桶协议。
- 修正受管未激活时的本地Admin展示：显示实际受管状态，不再引导到正式包已排除的隐私页；普通及开发渠道的同意流程不变。
- 本轮只推进既有managed更新站，不部署业务云端、不更新原unpacked目录、不改绑定、历史账、家庭配置或启用共享。Mac真实双向读取及同截止对账仍在安装后验收，不由签名或托管替代。
- 源码cf2ba817，更新站4d0ee00e；CRX606627字节，SHA256 25a87c6e8839d69830f3025c99e47e034c7a65b36147362e3f255f98b0af1f62。独立验签、稳定ID、双域名六项字节核对通过，24旧包保留。三份旧文档草稿完整恢复并保留备份，未混入发布源码。

## [App Runtime Contracts 1.58.0 本地候选] — 2026-10-19，未发布

- 当前桶读取及V2提醒契约退出旧来源清单／旧生命周期，保留同孩子校验、缓存容错和当前提醒规则。
- 契约源码与直接测试已通过；当前提醒、身份核验及桶读取保留，已退出调用的旧执行、贡献与schema1来源查询专属导出删除。
- 本批集中固定源码与1.58.0包哈希，再统一Native消费锁及控件vendor；各端最终候选包的状态见任务板。未安装、部署或启用共享，不改原账和配置，不覆盖历史发布包。
- 固定契约源码`7e1f81d1d000caab8005c64ea7d96ceb21124ff8`；包SHA-256 `9843caa557ab0812dcc900c6e48633f576365fee49a879b9a1cc30e61b651991`。跨仓Native产物验证锁改为此精确版本和包，不再沿用1.55.0；当前根/Runtime消费者类型检查及产物验证器专项通过。

## [1.7.63 开发候选] — 2026-10-17，本机磁盘已更新，待重载，不托管

- 云端设备账读取不再被本机上传失败/退避跳过；同身份同周期保留已确认账，未知其他设备增量按0，不因云端缺失阻本机。
- 读取及备用缓存隔离孩子/设备/API/周期；可选应用来源分项使用固定1.57协议，坏分项不影响有效合计。
- 合入已验本浏览器/本机与其他来源分项说明、当前身份只读核验及自动准备后刷新，主视图不再宣称全设备账目完整。
- 只更新本机开发候选；保留绑定/本地数据，不启共享、不改原账或正式托管源。旧Admin四项基线失败保留，不冒称全量通过。
- 配套Guardian/Runtime已部署并回读版本与smoke，共享执行保持关闭；本机原加载目录完整备份后更新，候选文件哈希全部一致。Chrome重载及家庭手工验收尚未完成。

## [1.7.59] — 2026-10-17 前向止血发布

- 记账读取或授权保存故障时放行，关闭故障提醒并恢复被暂停媒体；正常黑名单、停用时间和独立强制时间窗仍执行。
- 修复确认/超时故障回路以及授权保存失败后的即时重弹，不伪造授权成功。
- V2请求超时覆盖响应正文；上传、待发布、对账请求和下行失败正确进入同步总结果，不再误报全成功。
- 不更改原始账、聚合、历史、ACK、水位或家庭配置。当前统计摘要对账P0继续未解决；PO明确接受该风险，按APPROVED_WITH_KNOWN_P0_RISK / FORWARD MITIGATION RELEASE发布。

## [1.7.56 开发候选] — 2026-10-16 集中集成准备，尚未制包

- 共享读取直接交换现有网页/应用配额桶，桥接、云端和成功缓存互斥选择；缺源明确标记，不另建账或重新借用。
- 修复冷启动协商及同孩子证明准备顺序，保留实际发送/响应/校验证据与已知缺源说明，固定契约1.55.0。
- 复用四项直接专项、Native生产者合成回放、typecheck及diff通过证据；仅递增版本元数据。待架构最终合入SHA后制作唯一Windows开发候选，当前不打包/覆盖/重载/启共享，不变更正式托管feed。


## [1.7.49] — 2026-10-16 提醒展示修订，发布准备

- 区分首次超配额、限制时段与再次提醒，显示已用、标准配额、超额、上次确认后增量及下一允许时段。
- 多原因仍合并一个弹层、一次文字确认；缺失数据明确未知，恢复弹层保留展示快照。
- 计时、配额算法、触发节奏及Native共享边界不变。相关单测、真实unpacked与桌面/窄屏展示已通过；本次只更新正式managed包，不部署云端业务或修改家庭配置。

## [1.7.48] — 2026-10-16 已内部托管

PR281/master c173589已发布到更新源c96694f2。稳定域名及部署域名回读一致；CRX 647604字节，SHA256 16b356b42a5d6e851d70fb2eb627263e6dd3a3aeac477fd6d131e8ec7e57ea4b。终端安装待观察，unpacked不自动更新。

- 纳入停用时间网站门禁、统一强行使用文字确认及休息超额配置。
- 新原因或换站确认不再重置尚未到期的统一提醒基线。
- 增加有界、脱敏访问判定与弹层生命周期诊断；默认基础上传不覆盖明确关闭或旧到期授权。
- 不改网页计时及原始账本，不启用Native共享，不修改家庭配置。

## [1.7.47 开发候选补记] — 2026-10-16 非共享统一强行使用已合入

- 配额到线与建议时段共用文字确认和实际新增用量提醒；最终阻断独立配置，提醒次数不触发最终阻断。
- 新增经批准的只读派生贡献和有界持久授权证据，支持正常时段退出及浏览器重启后恢复；网页ACTIVE及原始统计语义不变。
- PR270已合入b5df4f8，完整回归通过；主Pages生产38777359853成功，四项线上资源匹配Git blob。
- 当前开发候选已备份更新，版本和稳定ID不变；PO已重载并确认Popup正常、云端绑定保留，记PASS_WITH_MANUAL_EVIDENCE。正式CRX/feed未更新，Native共享执行继续延期。

## [1.7.47] — 2026-10-15 云端已部署，unpacked待手工验收，未托管

发布补记：已合入master 92a088a；Guardian/主Pages生产运行38709676841成功，固定unpacked已备份更新1.7.47，待手工重载验收。无CRX/feed托管、迁移、Native部署或家庭配置变更。以下条目中的“仅源码”是部署前的实施范围记录，由本补记更新。

- 控件自有及共享browser弹层已改文字确认，补齐旧提醒状态迁移、失效弹层清理和只读说明；相关专项证据见任务板。
- 手动模式切换已按D-076单项批准与网站建议确认统一：当前网页确认前不提交模式；Reminder返回目标后确认；硬配额/黑名单不被绕过。143项模式单测、67项路由单测及真实隔离专项通过。
- 共享SW/Content专项通过，但Native响应为夹具；真实Native的60/30节奏与策略适配未验收。
- 仅更新源码与版本，不改网页计时/原账/聚合/Native协议，不生成CRX、更新feed、替换当前加载包或修改家庭配置。

## [云端更新] — 2026-10-15 已部署，控件不托管

- 访问管理增加独立停用时间配置：周重复逐日多时段、跨午夜/24:00、网站/应用类型例外、默认关闭、版本保护和审计、配置导入导出。
- 网站删除/移动同步处理同host有效审批规则，保留父子域、URL和特殊对象边界。
- Native本机应用命名独立接收/展示，契约1.48.0及0022；不改变实例身份、统计、分类、阻止键或历史账。
- 控件停用网站门禁与到点复核已合入，1.7.46本地候选7文件更新；保留绑定，未自动重载。Native应用关闭仍待接入。
- 生产源码9fbac07、运行38610781351成功。CRX/feed仍1.7.45，R2 latest未改，不启用家庭策略。

## [1.7.46 内部候选] — 准备中，未托管

- 基于集成源码 `71788f1`，准备应用身份只读统计的同孩子绑定隔离候选；读取绑定证明、分页快照及短期缓存均绑定当前 Native 连接上下文。
- 共享执行保持关闭；不修改网页记账、配额、家庭配置或托管更新源。此候选不覆盖线上 `1.7.45`，不安装或重载现有扩展。
- 仅生成隔离的 unpacked 内部候选；Native Host 联调状态另行验收，不以候选包生成宣称端到端通过。

## [1.7.45 正式 managed 版] — 2026-10-04 已托管

- 仅macOS增加独立com.timeonchrome.guardian健康通道；现有nativehost健康/业务保留，Windows不连接旧Host。
- 两条链路独立调度、超时和重连，共用既有Profile UUID与实际本地监控状态；健康ACK不替代配对、能力或账本确认。
- Native心跳/业务卡住与Guardian断线的隔离模拟专项通过；未完成Mac真实双通道、守护迁移或长期验收，readiness门继续关闭。
- 不修改网页记账、统计、配额、家庭配置，不启用恢复或共享执行；不安装Native或发布Chrome Web Store。
- 原密钥签名及稳定ID验证通过；更新源deployment `682f7f15`，稳定和部署地址回读一致。CRX为589015字节，SHA256 `c881933effb517389114922bbdb70944723be4e883bc19412546017034880856`；旧CRX保留。终端安装待观察，unpacked不自动升级。

## [1.7.44 正式 managed 非共享版] — 2026-10-04 已托管

- 应用使用按日独立读取；周数据失败保留日数据，未知用量不补零，并区分统计尚未就绪与连接断开。
- 隔离旧Native Port的延迟消息与断开事件，避免干扰新连接的应用查询。
- 本地Admin拆分访问管理和网站管理，保留全部只读配置；使用分析标题增加今日／本周本机休息摘要，网页Rest桶与应用受限娱乐用量简单相加、明确未去重。
- 不修改网页账、统计聚合、配额或拦截；共享执行保持关闭，不进入Chrome Web Store。旧1.7.43签包不含本轮修订且未托管，不复用其哈希。
- 实际Chrome连接恢复、Mac实机与共享联合验收仍待核实；已知历史差额和云游戏计时风险保持既有裁决，不改写为通过。
- 更新源生产deployment为53cbe046，稳定域名与deployment域名回读一致；原密钥签名并独立验签、稳定ID不变。CRX586032字节，SHA256为7f68f977a23737389d80ef190d390500f390d66c92460aa72bccc49359ecb308；终端实际升级另行观察。

## [1.7.43 正式 managed 非共享版] — 发布准备

- 从固定终端源码生成正式 managed 包，保留原独立网页配额、时间窗、提醒和记账；共享执行由现有云端总闸关闭。
- 使用正式 Native Host，保留旧 Host 消费者兼容；排除开发标记、共享关闭测试配置与 debugger 权限。
- 已使用原密钥签名并验证稳定ID；正式CRX为583415字节，SHA256为8aa4572fe060768db4da65267949bbbfc800ec1cbd261a1d67fd65d400b65c7e。尚未更新线上feed；Mac实测及共享联合验收仍未完成。

## [1.7.42 Native Host 开发候选] — 2026-10-03

- 使用已合入master的共享来源身份V2，固定contracts1.31.0；有效证明仅内存复用，重连重新核验，过期证明不能复活租约，V2失败不降级。
- 本地诊断分别显示通道连接、孩子身份确认与贡献接收，不以连接成功冒充共享业务通过。
- 仅unpacked staging版本1.7.42；正式源码manifest与托管feed不变。原加载入口、公钥、扩展ID、开发模式及家庭绑定保持，不自动重载或启用共享限制。真实云端／Service联合验收仍待完成。
## [内部非共享交付：控件1.7.42 / Windows Runtime 2.6.26] — 2026-10-04

- 集中交付既有独立网页/应用管理、统计与设备能力，复用已安装候选和已部署云端，不为交付名义重复构建或部署。
- 共享配额、共享提醒和共享结束保持关闭；共享贡献仅影子核对，原独立网页执行和应用产品黑名单不被关闭。
- Mac云端统计支持已发布，真正Mac补发/发布/页面对照单独验收，不记为通过。
- PO批准Mac实机验收后补（DEFERRED），非共享内部版按现有已部署/已安装基线交付；不宣称Mac正式发布验收完成。
- Windows统计发布收敛、电脑汇总P1及历史未知桶继续作为遗留；不宣称所有日期完整或共享余额可用。内部未签名，无正式托管/CWS发布或R2 latest切换。

---

## [1.7.34 候选] — 2026-09-22

- **BrowserBridge v2**：将本地桥拆分为可丢弃的 health 通道和持久的 ledger 通道；启用后新产生的权威网页 Segment 采用最多 100 条批次、逐项 ACK 和 Segment ID 幂等补发。
- **账本边界不变**：镜像 payload 始终从 `usage_segments_v1` 重建；本次仅保护待 ACK Segment 不被本地清理，不修改网页 Segment 生成、切段、结算、云端 outbox、配额或拦截语义。
- **开发联调隐私**：unpacked Native Host 开发候选 heartbeat 不再读取 managed storage，`policyHash=null`；不发送 URL、域名、标题、邮箱、token、SID、用户名或路径。
- **发布边界**：本轮只生成 unpacked 候选并配合 Runtime 2.6.0 本地验证，不发布 CRX、不部署云端资源。

---

## [1.7.33 候选] — 2026-09-21

- **通用本地桥**：Managed 扩展改用 `com.timeonchrome.nativehost`；旧 `com.timeonchrome.guardian` 由 Runtime 2.5.0 保留一个发布周期的兼容别名。
- **只读网页镜像**：仅在既有 `usage_segments_v1` 成功持久化后，将不含 URL、域名、标题、账号或 token 的 Segment 镜像发送给 RuntimeService；失败保持 fail-open，不影响网页计时、拦截、上传或现有配额。
- **Unpacked 联调模式**：增加 `native-host-development` 候选；仅 Chrome 解压加载且扩展 ID 匹配时启用 Native Host，扩展本身继续走普通本地绑定，不要求企业 policy。
- **发布边界**：开发候选禁止打成 CRX、上传更新源或替换生产 `1.7.32`；正式 Managed/CWS 打包语义保持不变。

---

## [1.7.32] — 2026-09-15

- **系统分类版本闭环**：设备配置同时携带 profile version、system access version 和组合 revision；任一系统网站库变更都强制终端重新拉取，不再等待孩子档案发生其他修改。
- **高风险分类硬约束**：Worker、终端运行时归一化和本地 fallback 共同保护云游戏、门户游戏/视频/直播子站及短视频站点，错误移动由服务端拒绝。
- **单一权威与并发保护**：Profile 不再持久化系统默认/effective 清单；系统配置写入必须携带 expected version，并保存不可变版本历史和 SHA-256 摘要。
- **可追溯历史更正**：新增逐 segment correction ledger 及独立 correction revision。原始网页分段及总时长不变，V1 查询、V2 下发和本机配额投影读取同一有效归属；新增或过期更正会触发终端刷新。
- **本周修正结果**：T.xia 2026-09-14 的 240 条、11,853 秒 `cg.163.com` 原始分段保持不变，有效归属已全部更正为 Restricted/Rest；不补时、不删时、不改网页 ACTIVE 或结算边界。
- **更正接口生产边界**：单批最多 99 个 segment，连同批次头严格保持在 D1 `batch()` 的 100 条语句边界内；避免名义 100 条请求在生产形成 101 条语句并整体失败。
- **自主度配置**：Pages 增加可编辑 Tab，本地 Admin 增加同名只读 Tab；可选择受限内容进入前是否完整确认，以及 Rest 软提醒无人响应时结束休息或默认继续。自主度只调整允许访问时的干预方式，不能绕过黑名单、时间窗及每日/每周/单站点硬配额。
- **内部托管发布**：功能提交 `c2841a3`、Guardian Worker `09c2b1c4-b4d4-4de8-8e05-d51f36cdd606`、控制台 Pages `7455c3ad` 与更新站点 `0a3707ac` 已发布；managed CRX 为 418,237 bytes，SHA256 `12d8e5417a34a6ec16bcf499dd55298827436adc17ba7e2e8cbf9d7cc994aa9f`，稳定扩展 ID 不变。终端升级和已知 P0 风险继续作为生产观察，不进入 Chrome Web Store。

---

## [1.7.31] — 2026-09-13

- **V2 配额直接接管**：新增统一 `quota_read_model_v2`，以本机完整账加云端其他设备已发布账计算日/周/单站点配额，并按设备 ID 排除云端本机副本。
- **取消云端锁**：V2 不再读取或保存云端配额锁；配额路由、定时检查、Rest 软提醒、Popup 和本地 Admin 从同一账本读模型即时计算，提高或取消限额后立即生效。
- **分设备完整性**：V2 快照增加 active domain 投影和 expected/missing/incompatible/stale/incomplete 设备状态；migration 027 仅记录 capability、扩展版本和最近上报时间。
- **明确降级**：无可信云端快照时仅使用本机账并标记其他设备未知；本机账不可读且无缓存时不伪报耗尽，受限娱乐暂时阻止。
- **显示口径**：本地 Admin 展示实际执行总账及来源；Pages 显示云端已确认账和设备贡献，不把终端未上传数据包装为云端实时总账。
- **记账冻结**：本版本不修改网页 ACTIVE、原始分段、本地结算、设备单账生成、历史账本或媒体配额隔离规则。
- **内部托管发布**：migration 027、Guardian Worker `0af8c265-d3c7-45c3-b10d-1870a0d648f9`、控制台 Pages `7d32c790` 与更新站点 `e9e4b8b4` 已发布；managed CRX 为 415,970 bytes，SHA256 `71cb832ba691660c3a1d833bdeb5f9f64115e9887e32b09889e9500367d41864`，稳定扩展 ID 不变。T.xia/P.xia 已切换 `timeQuota.accountingVersion=2`；设备升级和首批 V2 单账发布继续作为生产观察项。

---

## [1.7.30] — 2026-09-12

- **诊断证据可用性**：基础 warning/error 与关键健康摘要可持续上传，临时 info 支持 1/3/7/30 天；增加指定终端、最多 7 个自然日的一次性脱敏配额取证及完整批次校验。
- **网页原始事实传输修正**：统一零秒诊断事实协议；网页分段按 `id + contentHash` 逐项确认并拒绝同 ID 异内容；pending 独立于历史水位扫描，聚合 ACK 绑定本地 revision。
- **记账 V2 影子链路**：新增不可变设备日单账、最多 200 行分块、档案日/周原子发布和设备版本向量；正常合账只使用完整设备单账，不从原始事实重算。
- **独立对账与下发**：云端按固定原始事实截止点生成独立审计结果，mismatch 只报警不改账；周账以不可变分页快照下发，终端完整校验后仅写影子缓存。
- **产品隔离**：V2 不接入 Pages、Admin、Popup、配额、拦截或 V1 统计读取，不修改网页 ACTIVE、原始分段生成和本地统计秒数；正式切换仍需连续 7 日影子守恒、全设备兼容和下一个北京时间周一 00:00 门禁。
- **内部托管发布**：源码提交 `cf9f2c8`、D1 隔离 migration 023-026、Guardian Worker `e9e53258-f4d0-4c0a-bbe3-2b7a2b25bd27`、控制台 Pages `02e3bc0d` 与更新站点 `2bd564f4` 已发布；managed CRX 为 410,948 bytes，SHA256 `46662d97661a63f9f15d9641c78ef4c215b68b5f5499f870fa67e00c3eb99c2a`，稳定扩展 ID 不变。
- **风险保留**：19009 秒历史差额、`cg.163.com idleStateChanged` 少记和正式设备影子数据收敛均保持未解决或生产观察；发布影子能力不等于这些问题已经关闭。

---

## [1.7.29] — 2026-08-31

- **原始账本同步可靠性**：usage/media segment 改为 Worker D1 batch 原子幂等写入和逐项 ACK；客户端只清除明确接受的 ID，并使用更小单批与单次请求，避免 15 秒超时后同轮重复发送不确定结果。
- **统计收敛门禁**：当日原始 segment 未全部确认时不继续上传日/小时/目标物化；历史水位继续以远端完整性核对为推进条件。
- **网站归类日志收敛**：`ALREADY_CLASSIFIED` / `REQUEST_REJECTED` 作为确定性终结保存本地审计并退出 retry，不再制造永久 `cloud_sync_completed_with_errors`。
- **日志上传确认**：客户端日志改为较小批次、Worker D1 batch 写入和逐项 ACK；本地只删除远端明确接受的日志。
- **本地访问管理只读显示**：本地 Admin 完整显示已同步的云端网站配置、日/周配额、软提醒、时间段、单站点配额和同步新鲜度，不增加本地写配置入口。
- **内部托管发布**：源码提交 `5482340`、Guardian Worker `46d82099-1cb9-4240-8223-0ed8938bf21e` 与更新站点 deployment `29a9fea2` 已发布；managed CRX SHA256 为 `ffd83c717ace5bf56edb5858926436f58b091b8324c6a8f0efc2cd8dcf21d15b`，稳定扩展 ID 不变。
- **风险保留**：`cg.163.com idleStateChanged` 少记、Thomas 终端停止请求、设备实际升级和历史积压收敛继续保持未解决或生产观察；本版本不修改历史 D1、profile 或网页 ACTIVE 语义。

---

## [1.7.28] — 2026-08-31

- **配额周期与解锁修复**：日/周配额统一按 `Asia/Shanghai` 计算；本地与云端配额事实分开保存并按当前周期重新合成，跨日、跨周或云端已解除的陈旧锁不再永久粘住。
- **跨设备 Rest 统计修复**：Guardian Worker 从 `target_stats_v1.quota_bucket` 汇总同一 profile 的全部设备，避免按当前网站分类重新解释历史网页账；Reminder 区分日限额、周限额和时间段锁定。
- **0 秒小时统计自愈**：原始 0 秒诊断分段继续保留，但不再生成统计上传行；空小时重建后仍无正时长时清理对应 outbox。Worker 对旧客户端全零 payload 返回成功 no-op，非法正时长 payload 继续拒绝。
- **日志与页面清理降噪**：`AUTO_MODE_PENDING_CANCEL` 在页面没有 Content Script 时静默完成；重复云同步错误按有界 incident 收敛，恢复时只记录一次摘要，不改变 outbox、重试或账本语义。
- **内部前向止血发布**：仅进入 T.xia / P.xia managed 自托管渠道；Guardian Worker 与更新站点已部署，稳定 ID CRX 的 SHA256 为 `f08d69d0ea18ccc861d784d5f5b1148b3e952a2419851d2d700af09d0b988e14`。媒体/usage 大批量上传可能超过 15 秒并形成部分写入但未 ACK、T.xia `2026-08-31` 原始账与物化统计尚未收敛、`cg.163.com` 的 `idleStateChanged` 少记风险及确定性 `ALREADY_CLASSIFIED` 重试继续保持 `RISK ACCEPTED / DEFERRED`；不适用于 Chrome Web Store。

---

## [1.7.27] — 2026-08-29

- **Rest 软限额提醒**：首次提醒正式定义为可开关的“今日休息软限额”，默认 120 分钟；超额后提醒间隔可独立配置，默认 60 分钟，两项均支持 1–1440 分钟。
- **提醒可见性与文案**：首次与后续提醒分别显示“已达到”和“已超过”及累计超额；只有弹层确认可见后才暂停媒体并启动 60 秒 deadline，首次投递失败重试一次，仍失败时进入完整 Reminder。
- **提醒统计口径**：面板继续显示本周/今日 Rest 已用和真实配额剩余；媒体账本不参与，触发只使用已结算网页账本，允许最多一个 3 分钟 checkpoint 的延迟。
- **Bilibili 媒体证据修复**：贯通 `visibleMediaCount`，按 frame 聚合 Content 强证据并保持视频优先，避免真实可见视频被 `tab.audible` 降为前台音频。
- **网页计时边界修复**：窗口最小化、恢复和系统 idle 时只允许新鲜 DOM 强媒体证据维持网页账；弱音频事实不参与网页配额，零秒媒体分段不再落账。
- **内部托管发布**：Guardian Worker 与控制台 Pages 已先行部署；Product Owner 于 2026-08-29 明确接受 `cg.163.com` 的 `idleStateChanged` P0 已知风险，并批准托管 `1.7.27` managed CRX。稳定扩展 ID、签名、包内容、feed 和线上哈希回读均通过，更新站点 deployment 为 `39cdad15`；该风险保持 P0 / Deferred，不视为已解决，也不适用于 Chrome Web Store 发布。

---

## [1.7.26] — 2026-08-27

- **生产回归修正**：前向恢复既有 Native App 管理页面、桌面/手机入口和 Guardian Child module-token bridge；独立 Native Worker、D1、Santa 数据、扩展 CRX 与更新源保持不变。
- **每周休息配额显式化**：新增独立的 `timeQuota.weekly.restMinutes`，每日配额合计只作计划展示；周中调整立即作用于本周既有网页账本用量，Pages 同步显示周上限、来源、已用、剩余与锁定状态。
- **媒体证据分级**：Content Script 的新鲜 DOM 媒体事实作为强证据，`tab.audible` 降为弱音频证据；Bilibili 等可见视频优先记为视频，不再被 audible fallback 覆盖。
- **网页计时隔离（1.7.26 历史口径）**：当时要求前台媒体同时满足 active tab、窗口聚焦且未最小化，并在窗口失焦时结束前台网页账；其中“所有失焦强媒体均停账”已被 D-069 判定为少记回归并在后续未发布源码中纠正。弱音频事实不得补偿网页 ACTIVE session 或影响配额的规则继续有效。
- **媒体发现完善**：媒体快照覆盖 iframe 与有界 open shadow root，30 秒重申强证据，超过 90 秒的 Content 事实不再维持 idle 网页计时。
- **已知限制**：`cg.163.com` 等 Canvas/WebRTC 流游戏在手柄操作、长过场或超过 90 秒无系统活动时仍可能少记网页时间；本版优先消除失焦多记，后续以白名单式流游戏强证据模型单独处理。

---

## [1.7.25] — 2026-08-20

- **Managed 本地健康心跳**：内部自托管渠道增加 Native Messaging 心跳和健康探测页，用本机 Host 独立确认扩展版本、Profile 实例、脱敏策略摘要与核心监控状态，不依赖网络或云端心跳。
- **权限渠道隔离**：managed artifact 保留 `nativeMessaging` 和探测页暴露，普通/CWS artifact 在 staging 时强制移除；Host 缺失或异常只做有界脱敏降级，不影响计时、拦截和同步。
- **Session 存储 P0 止血**：为 `chrome.storage.session` 增加独立预算、串行写入和诊断数据淘汰；4 MB 进入压力维护并清理到 2 MB，6 MB 为应用硬门，始终为当前业务 session 预留空间。
- **计时业务写入隔离**：`session_v1_persistent` 成功后，内存 session 镜像失败只触发诊断清理与降级，不再中断 timing dispatch、网页结算或媒体处理。
- **诊断限幅**：timing/focus/mode trace 与 info 日志统一进入 session 预算；timing trace 改为紧凑记录并同时受条数和字节上限约束。
- **媒体容错与健康诊断**：媒体和前台 timing 消费者独立捕获错误；连续发现媒体证据却没有 media session/segment 时输出明确的媒体账本缺口事件。

---

## [1.7.24] — 2026-08-18

- **关键 alarm 稳定性修复**：Service Worker 冷启动只补建缺失或周期错误的 alarm，不再取消并重建周期正确的 checkpoint、配额和云同步 alarm。
- **日媒体同步恢复**：日媒体统计达到重试上限后按 6 小时冷却自动恢复；冷却期间保留 dirty 数据但不再每轮制造同步失败和重复日志，空聚合或孤立 outbox 会被清理。
- **时间段分钟精度修复**：云端家长控制台允许学习、复合和休息时段使用分钟级结束时间，并继续严格校验 `24:00` 边界和开始/结束顺序。
- **日志状态口径修复**：云端日志策略摘要会识别已过期 TTL，明确显示孩子端已经回退为默认不上传策略。
- **内部受管包最小化**：managed 自托管 CRX staging 排除不再使用的隐私同意/隐私政策页面；普通/CWS 源码和 managed activation 所需的隐私核心模块保持不变。

---

## [1.7.23] — 2026-08-12

- **已上传副本收敛**：网页/媒体原始分段上传后仅保留当前北京时间自然日；历史小时聚合删除，最近 7 日已上传日聚合继续保留。
- **诊断日志分层**：当前会话 info/timing/focus/mode trace 迁入 `chrome.storage.session`；`chrome.storage.local` 只保留有界 warning/error 上传缓冲，存储压力摘要增加隐私安全的最大 key 统计。
- **Checkpoint 访问路由修复**：前台 checkpoint 发现会话缺失或域名变化时，必须先完成当前目标的访问分类、时间窗与配额路由，再决定是否开账；受限/拒绝目标不得继承缓存 Study 模式。
- **同步与日志降噪**：内部 `MEDIA_STATE` / `TITLE_CHANGE` 消息不再进入通用未知消息告警；网站归类 exhausted 记录支持受控恢复并限制重复告警，陈旧小时媒体 outbox 会按本地聚合事实清理或重建。
- **聚合分段计数修复**：小时 domain/media 与日/小时 managed-target 聚合行的 `segments_count` 改为对应桶的真实分段数，不再把整日或整小时总数复制到每一行。
- **未归类邮件归类基础设施**：增加 15 分钟触发、签名回复、D1 outbox 和邮件路由处理；生产开关与 profile allowlist 继续保持关闭，不改变当前用户行为。

---

## [1.7.22] — 2026-08-06

- **P0 分批同步与 outbox 限幅**：今日快照和历史补传统一按最多 200 条顺序上传；失败错误改为短错误码，并在升级时无损压缩旧 retry/error 元数据，避免长 503 响应按 segment 成倍占用本地存储。
- **存储硬阈值与分级淘汰**：7 MB 进入压力维护并清理到 6.5 MB，8 MB 作为写入前硬门并预留至少 64 KB；日志最多保留 3 天并按严重性与新鲜度淘汰，紧急状态按诊断、已上传副本、未上传媒体、未上传网页的固定顺序降级，任何原始账本损失都写入紧凑审计。
- **网页账务 journal-first**：前台结算必须在完整 segment 或待重放 journal 持久化后才能推进 session；账本读改写进入最高优先级协调，升级时一次性修复旧索引/聚合/outbox 缺口，极限状态以独立 compacted facts 保留总秒数。
- **媒体生命周期恢复**：更新和启动时恢复 `media_sessions_v2`，陈旧媒体 session 最多补记最后证据后 90 秒，防止旧 session 被模式边界结算为数小时媒体账。

---

## [1.7.21] — 2026-08-05

- **P0 本地存储配额止血**：新增扩展端 V1 storage maintenance，在每日清理与云同步前主动修剪 V1 outbox、媒体账本和诊断日志，降低 `chrome.storage.local` 配额爆满导致 settlement、checkpoint 与 cloud sync 连锁失败的风险。
- **落账 outbox 清理修复**：`usage_segments_v1` 同步 outbox 会移除已不存在、过期或无效的 dirty segment，并同步清理 retry/error 元数据，避免失败重试无限膨胀。
- **媒体账本保留期控制**：媒体分段、媒体日/小时聚合和媒体 outbox 增加保留期清理；历史异常媒体统计仍需单独审计，不在本版本自动重建。

---

## [1.7.20] — 2026-08-05

- **网站归类记录统一**：云端网站归类记录与已使用未归类网站采用统一处理入口；统计发现项会先创建或复用审核记录，再通过同一 decision 流程写入配置。
- **媒体计时与诊断增强**：改进前台媒体状态轮询、信号提取边界和本地管理页诊断展示，减少页面状态变化后媒体计时遗漏。
- **任务管理设计基线**：新增日历例程与任务管理 Draft 规格及任务管理 V1 技术设计；本版本尚未启用任务运行时、API 或 UI。

---

## [1.7.19] — 2026-07-31

- **已使用未归类历史解释项**：`target_stats_v1` 中历史曾按待归类/未归类落账、但当前已经归入学习、复合、受限娱乐或黑名单的网站，会在云端“网站归类审核 / 已使用未归类网站”分区显示为解释项，不再造成统计有来源但审核入口不可见。
- **归类记录上传可靠性**：`/device/site-classification-requests/v1` 批量上传中单条异常不再导致整批 HTTP 500，避免本地待审核记录因重试耗尽长期卡住。
- **统一审核入口可见性**：云端“网站归类审核”同页展示显式网站归类记录和已使用未归类网站聚合；两类数据源保持分离，不伪造审核记录。

---

## [1.7.18] — 2026-07-30

- **修复 YouTube 仍被记为复合时间**：Popup 本地快照和 foreground session managed target 落账现在都会先归一化 raw `guardian_config`，避免旧 `compositeList` / `defaultUserCompositeSites` 残留继续把 `youtube.com` 记为复合。

---
## [1.7.17] — 2026-07-29

- **网站访问运行时配置归一化**：扩展端新增版本化 runtime normalization，历史缓存、云端拉取、导入恢复和 cloud version skip 都会先重算 canonical effective 清单，再进入分类、拦截、计时和落账。
- **YouTube 根域语义修复**：`youtube.com` / `www.youtube.com` 根域统一迁移为受限娱乐；具体视频、播放列表和频道继续通过特殊对象规则申请或审批为学习/复合，`music.youtube.com` 不被误迁移。
- **云端与时间段生效修复**：Worker profile effective 合并同步执行当前系统配置语义；后台定时评估会检查当前模式时间段，越界时切换到可用模式或进入 locked 并重检当前标签页。

---
## [1.7.16] — 2026-07-28

- **Popup 绑定状态修复**：修复 Popup 本地快照失败时硬编码显示“本地模式”的问题；已绑定设备会继续按本地 storage、cloud sync 运行态和连接状态显示真实云端绑定状态。
- **访问管理与 YouTube 特殊网站管理跟进**：同步本地 Admin 与云端 Pages 的网站管理、特殊网站规则列表和 YouTube 特殊申请 UI 调整。

---
## [1.7.15] — 2026-07-24

- **未归类网站访问记录 / 学习归类申请拆分**：未归类网站访问自动生成访问记录，孩子手动入口升级为学习网站归类申请；审批前仍按待归类时间和复合模式路由。
- **待归类 / 复合语义迁移**：用户可见文案统一为待归类时间、复合网站和复合模式，内部 legacy `composite` 字段保持兼容。
- **部署与安装器配置跟进**：当前源版本提升到 1.7.15，安装器示例 expectedVersion 同步到 1.7.15；历史 1.7.13 验证记录保持原样。

---

## [1.7.13] — 2026-07-19

- **受管部署免人工同意**：私有受管 CRX 携带部署标记；首次安装或更新时若 managed policy 尚未就绪，扩展保持暂停并重试，不再进入普通用户的隐私同意或手动绑定页面。
- **受管 Token 自动恢复**：读取到匹配目标 Chrome Profile 的 managed policy 后，自动采用 Device Token、刷新 `/device/config` 绑定信息并启动完整同步；普通非受管构建继续保留原有同意流程。
- **部署与更新校验同步升级**：manifest、managed schema、部署模板和自托管打包校验统一到 1.7.13，并保持原扩展 ID 与生产更新地址不变。

---

## [1.7.12] — 2026-07-19

- **修复受管绑定账户信息为空**：`/device/config` 随 Device Token 配置返回所属账户邮箱与 Profile 名称；扩展在首次采用 Token 及后续配置同步时持久化显示元数据，使管理中心的“账户/用户”与实际云端绑定一致。

---

## [1.7.11] — 2026-07-18

- **修复自托管后续更新链路**：manifest 声明生产 `update_url`，部署策略设置 `override_update_url: true`，使缺少 manifest 更新地址的 1.7.9 也能通过受管策略升级。
- **使用新版本与新 CRX 路径发布**：避免同版本、同路径覆盖产生的 CDN 旧 CRX 缓存，确保 Chrome 获取包含 managed schema 与更新地址的实际新包。
- **修复 macOS MCX 计算机匹配**：本地计算机记录补齐 Hardware UUID，导入后强制刷新并验证当前用户的有效策略，避免 MCX 数据存在但 `chrome.storage.managed` 仍为空。

---

## [1.7.10] — 2026-07-18

- **修复受管 Token 自动绑定**：扩展 manifest 声明 `storage.managed_schema` 并随包携带严格的 managed storage JSON Schema，使 Chrome 能向扩展发布 `managedDeviceToken`、`cloudEndpoint`、`managedProfileEmail` 等受管字段。
- **更新后立即采用受管 Token**：安装或升级完成后重新解析受管激活状态；目标 Profile 匹配时立即通过 `/device/config` hydrate 绑定并触发完整同步，不打开手动绑定欢迎页。
- **发布与验收加固**：自托管 CRX 打包门检查 schema 入包、manifest/schema/策略字段一致性和原签名私钥派生 ID；真实验收日志只记录布尔状态、版本、HTTP 状态与错误码。

---

## [1.7.9] — 2026-07-09

- **Managed DeviceToken 统一绑定**：内部受管部署通道收敛为 `Device + DeviceToken` 模型。受管 policy 使用 `managedDeviceToken + cloudEndpoint` 激活终端；legacy `tenantId/devicePolicyId` 仅作为旧模板兼容 fallback。
- **云端受管终端管理**：家长控制台可在子用户设备区域预创建受管终端、导出 Device Token、重置 Device Token，并生成 macOS / Windows managed policy 片段。手动绑定创建的 device 与云端预创建 device 使用同一种 `device_token` 同步协议。
- **终端自动采用受管 token**：扩展在 managed policy 激活且本地缺少 `cloud_device_token` 时，会采用 `managedDeviceToken`，通过 `/device/config` hydrate profile/device 信息，并立即执行完整云同步。已有本地 token 时不会被 policy 覆盖。
- **受管部署文档更新**：新增 `MANAGED_DEVICE_TOKEN_POLICY_DEPLOYMENT.md`，统一说明 Windows HKCU、macOS policy keeper、云端 token 创建/导出/重置、验证、回滚和 token 保密边界。真实 token、PEM、CRX 产物仍不得提交到 Git。

---
## [1.7.8] — 2026-06-25

- **CWS Purple Nickel consent gate**: added an in-extension prominent disclosure and explicit consent page before TimeOnChrome starts new timing, media recording, cloud sync, diagnostic upload, or Chrome identity recovery. Missing `privacy_consent_v1` now keeps the extension paused and preserves existing local credentials/config without deleting them.
- **Privacy policy alignment**: package privacy policy and CWS materials now state that collection starts only after the user clicks `我已阅读并同意，启用 TimeOnChrome`, and that cloud upload starts only after parent login and device binding.
- **UI consent state**: Popup, local Admin, and bind flow now show `隐私与数据使用说明待确认` and route users to the consent page instead of starting cloud login or identity recovery before consent.

---

## [1.7.7] — 2026-06-22

- **CWS Purple Nickel privacy remediation**: public privacy policy, package privacy page, CWS listing, and reviewer notes now use a Chinese-first prominent disclosure that explicitly covers collection, processing, storage, sharing, retention/deletion controls, cloud sync timing, and `identity.email` no-OAuth/no-raw-identity boundaries.
- **CWS package refresh**: rebuilt the Chrome Web Store package so the submitted ZIP contains the updated privacy policy instead of relying on metadata-only resubmission.

---

## [1.7.6] — 2026-06-09

- **Legacy cloud sync hardening**: old device clients remain compatible with current Worker schema, and device-token endpoints now avoid schema drift turning into opaque 500 responses.
- **Device connection audit**: cloud Worker records server-side `/device/*` request summaries so parents and maintainers can distinguish no request arrival, auth failure, server failure, payload failure, and successful heartbeat/config/sync paths.
- **macOS / Windows device binding recovery**: new clients may read the Chrome profile account identifier with `chrome.identity.getProfileUserInfo()` and send it only as a server-side HMAC hash. This supports recovering the same `deviceId` after extension reinstall when a child profile has one eligible device on the same macOS or Windows platform. The feature does not use Google OAuth, does not call `getAuthToken()`, and does not store Google OAuth tokens or raw Chrome identity values.
- **Recovery request stability**: pending recovery requests are now idempotent. A terminal waiting for cloud confirmation polls the existing request instead of creating duplicate requests, and unique same-platform candidates recover automatically even when the old device was recently active.
- **Immediate sync after recovery**: when a heartbeat path restores a device binding, the extension immediately triggers a full sync so website rules, quotas, time windows, and pending requests return to the terminal without waiting for the next regular sync cycle.
- **CWS privacy and permission notes**: Chrome Web Store materials now explicitly document the `identity` / `identity.email` purpose, the non-use of OAuth, server-side hashing of Chrome identity, device audit boundaries, and Purple Nickel privacy-policy remediation.

---

## [1.7.5] — 2026-05-29

- **Account session refresh tokens**: cloud auth now supports refresh-token sessions alongside the legacy `/auth/login -> token` response. New clients store `account_token`, `account_refresh_token`, and `cloud_account_email`; they no longer save reversible `cloud_credentials`. Existing clients and legacy no-exp account tokens remain compatible.
- **Password-change binding safety**: changing an account password revokes parent refresh sessions but does not revoke `device_token`. Already bound terminals continue syncing until explicitly unbound in cloud device management, local extension data is cleared/uninstalled, or the Chrome extension ID changes.
- **Product icon refresh**: extension toolbar icons, mode badge overlays, local Admin, Popup, Reminder, and cloud Pages now use the updated TimeOnChrome visual system and high-contrast app icon assets.
- **Cloud and local management IA refresh**: cloud Pages now emphasizes `使用统计`, `访问管理`, `网站归类申请`, `子用户管理`, and `系统管理`; local Admin access management is split into website, quota, schedule, and classification request tabs.
- **Configuration import review**: cloud profile config import now uses a diff-confirmation flow for site access, quota, and time-window settings before applying selected changes.
- **Unified timing and mode audit logs**: checkpoint health now records before/after foreground/media session and segment counts, mode-boundary queue health, and ledger-gap status. `client_logs_v1` accepts `checkpoint`, `ledger_gap`, and `mode_transition` categories, and local Admin can filter by category and `auditId`. The gap detector reports when TimeOnChrome observes eligible browser activity or media facts but no durable `usage_segments_v1` / `media_segments_v1` result appears after checkpoint; it does not read Chrome History or backfill history.
- **Timing inbound audit log**: local `__timingTrace` now records normalized timing-module inbound messages with `timing_inbound_received/routed/skipped` and shared `auditId` correlation for dispatcher signals, mode boundaries, checkpoints, read/action flushes, and lifecycle recovery. This is diagnostic-only local trace data and is not uploaded or used for settlement aggregation.
- **Known risk — YouTube canonical URL policy**: YouTube playlist/video handling remains a temporary canonical URL strategy, not the final managedTarget model.

---

## [1.7.4] — 2026-05-28

- **Mode time-window enforcement**: `timeWindows.daily` now controls runtime access and user-confirmed mode entry for Study, Composite, and Rest. `compositeWindows` is added as a first-class mode window; `onlineWindows` is display-only (`study ∪ composite ∪ rest`). Empty arrays, missing fields, and `null` all mean all-day allowed.
- **Clear schedule Reminder copy**: outside-window blocks now use mode-specific reasons and copy: `study_schedule_locked`, `composite_schedule_locked`, and `rest_schedule_locked`. Legacy `schedule` remains only as a fallback when `timeWindows.daily` is absent.
- **Cloud profile config import/export**: cloud Pages account settings now export/import profile-level configuration for site access, quotas, and time windows. The site access export separates system defaults, parent custom lists, approval-generated URL rules, and request history; the old site-management-only import/export entry has been removed.
- **Local Admin system status**: terminal Admin `系统管理 → 本机状态` now displays the current account email, bound user/profile, profile short id, local device name, and device short id in compact rows.
- **Pages structure fixes**: cloud Pages `统计对账` and `设备管理` are restored as top-level pages instead of being hidden inside `系统管理`.
- **Chrome Web Store materials note**: prior v1.7.3 CWS package and submission notes remain at `dist/cws-v1.7.3-20260526-001206/`. ZIP SHA256: `2021828E0C94C36629C946E30E971FC93F5B875690C78731324048A4CD020766`.

---

## [1.7.3] — 2026-05-24

### V1-minimal release candidate
- **Release artifact prepared**: `dist/v1-minimal-20260509-023832/timeonchrome-v1.7.2-v1-minimal.zip`
- **Release SHA256**: `A0A5C541A5A7D047E040D2163BF8735971798112E18E1D223BB9D55D80D7190B`
- **Chrome Web Store reduced-permission package submitted**: `dist/cws-resubmit-20260509-122919/timeonchrome-v1.7.2-cws-resubmit-minimal-permissions.zip`
- **Chrome Web Store resubmission SHA256**: `BE0F712285B6661C293175C649DDDC48E0D04217B18626EB3C284EEAB32DD71C`
- **Chrome Web Store status**: `TimeOnChrome 1.7.2` submitted / `待审核`; not publicly released.
- **In-page mode notice delivery**: current unpacked source no longer keeps the `scripting` permission for mode notice fallback injection. Page notices use static `content_scripts` plus a per-tab pending/`CONTENT_SCRIPT_READY` delivery queue, with system notification fallback for non-injectable pages or delivery timeout.
- **Chrome Web Store text prepared**: see `docs/releases/chrome-web-store-submission-v1-minimal-2026-05-09.md`
- **Release record prepared**: see `docs/releases/v1-minimal-release-2026-05-09.md`
- **ReleaseMg production acceptance**: PARTIAL / NOT CLOSED; production-profile readonly smoke still requires completion or explicit Product Owner waiver.

### V1-minimal gate close-out
- **ManagedTarget ledger implementation**: ordinary stats and quota attribution now have a `managedTarget + fallback domain` path while `domain` remains factual/diagnostic/compatible. Terminal `usage_segments_v1` snapshots target attribution and `quotaBucketAtTime`; local daily/hourly stats include `targets`; cloud upload/Worker/D1 adds target segment fields plus `target_stats_v1` / `hourly_target_stats_v1`; Pages and admin read models prefer target stats when available. See `docs/MANAGED_TARGET_LEDGER.md`.
- **Screen Time usage analysis**: cloud Pages and local Admin “使用分析” now use the same parent-facing Screen Time structure: day/week switch, device scope, date navigation, total time, stacked category bars, category legend, and managedTarget/category lists. The page now has two explicit ledger tabs: `网页使用` reads foreground/page target stats, while `媒体使用` reads media stats by media class. Media is no longer merged into the foreground/page category chart. Cloud labels the source as sync data; local Admin labels the source as local data and reads only `chrome.storage.local` through `admin-read-model.js`. Raw segments, Open/Close reasons, tab/window ids, and reconciliation remain diagnostic views, not the ordinary usage analysis page.
- **Quota config read model alignment**: `timeQuota.daily` is now the primary quota source across Pages, Worker/device config, local Admin and runtime quota evaluation. Legacy flat quota fields remain compatibility fallback only, and exhausted Study/Composite/Rest/Online quotas are synchronously re-evaluated before user-confirmed mode entry.
- **Fallback observability**: extension runtime operational fallbacks now write client logs with warning/error severity through `logFallbackEventBestEffort()`, covering page-notice delivery fallback, quota/config fallback, checkpoint/recovery estimated settlement, stats read-model fallback, active-tab recheck fallback, and PiP cleanup failure. Normal managedTarget/domain fallback attribution is not logged per row.
- **Reminder/site classification reliability**: reminder redirects preserve the original http/https target URL for popup classification requests, YouTube watch URLs with playlist context are canonicalized to playlist URLs at submission time, and popup request results are shown directly in the popup instead of relying on automatic tab navigation.
- **Release blocker — YouTube managed target redesign**: current YouTube handling is a temporary canonical URL policy. Watch URLs with `list` are stored as `https://www.youtube.com/playlist?list={playlistId}` and standalone videos as `https://www.youtube.com/watch?v={videoId}`, but both remain `targetType=url`. Before formal release, design explicit YouTube playlist/video/platform-entry targets, labels, conflict rules, approval UX, quota wording, cloud/Pages display, and migration from the temporary canonical URL representation.
- **Cloud Stats v1 minimal sync**: `usage_segments_v1` + `stats_v1` active release truth path verified.
- **Recovery/System Gate**: closed with manual evidence; manual network, lock/unlock, and sleep/wake checks are recorded as operator-confirmed evidence, not fully automated PASS.
- **Mode transition UX**: prompt delivery restored; popup/reminder mode switches now enter the Mode Service request path; Study/Composite/Rest routing uses `guardian_session.currentMode` as truth; automatic Rest -> Study/Composite access routing switches immediately and starts a 30s `restExitGraceUntilMs` window before Rest-target reminders are shown. Manual popup switches clear any existing grace and do not create a new one; Reminder confirmations and quota-driven mode changes do not create that grace window.
- **Video playback accounting**: idle + media no longer collapses to IDLE; natural media and fullscreen accounting are verified. PiP is now treated as a disabled/control-risk fact, not a supported playback mode.
- **Global PiP disable policy**: current policy is `disallow_all`. Media timing / pip-policy may attempt shared `EXIT_PIP` cleanup when it observes `isPiP=true`, an open `pip` media session, media checkpoint, or media mode-boundary consumption. Successful cleanup writes `pip_forbidden_cleanup`; failed cleanup preserves the factual `pip` session and records `pip_forbidden_cleanup_failed` diagnostics.
- **PiP cleanup ownership**: PiP cleanup is owned by `media-timing` / `pip-policy`. Mode/product transition code does not import, call, or record PiP cleanup; mode boundary is only a system accounting signal that media timing consumes independently.
- **PiP policy notice**: when foreground PiP is actually closed by policy, the content script shows a large, explicit, non-blocking in-page notice for 5 seconds: `TimeOnChrome 当前禁止 PiP 播放，后续版本会陆续放开。`
- **Time borrowing**: current implementation remains disabled/deferred for V1-minimal.
- **Legacy cloud stats cleanup**: remains out of scope and carried as known risk.
- **Cloud/terminal settlement diagnostics aligned**: usage segment upload now includes `tabId` / `windowId` / `description`, and cloud `usage_segments_v1` stores them as `tab_id` / `window_id` / `description_json` for Pages Open/Close remarks. Media segment upload also stores `description_json`. Cloud `/device/*` writes use token-derived `device_id`, and daily `stats_v1` is rebuilt with `(profile_id, device_id, date, domain, channel, mode)` uniqueness so multiple devices no longer overwrite each other for the same day/domain/mode.
- **Recovery/heartbeat timing semantics change**: recovery is being narrowed to extension lifecycle boundaries (`runtime.onStartup` / `runtime.onInstalled`) and no longer runs on ordinary Service Worker module-load wakeups. `heartbeat` no longer proves session liveness or participates in timing close decisions. Before formal release, run recovery/checkpoint regression and confirm sleep/restart gate docs match the new lifecycle-only recovery model.
- **Checkpoint supplemental settlement**: `periodicCheckpoint` is now documented as a supplemental timing settlement and sampling reconciliation mechanism. Normal matching samples write `periodic_checkpoint`; inconsistent open/closed session state is repaired with half-interval `checkpoint_estimated_close/open` diagnostics.
- **Release blocker — sub-second segment product decision**: local settlement now keeps sub-second foreground switches as complete `usage_segments_v1` facts with `durationSeconds = 0` instead of dropping them. Before formal public release, decide and implement the final product policy for these short segments: keep as-is, add millisecond duration support, merge adjacent short switches, or hide/filter them in UI/cloud reports.
- **Release blocker — unknown-page short slice policy**: `tabActivated` may open `unknown-page.chrome-local` when URL is temporarily unavailable, then `tabUpdated` closes that short unknown segment and opens the real domain. This preserves raw event order, but can hurt ledger readability. Before formal release, decide whether to keep the slices, merge adjacent short slices, backfill once the real URL arrives, hide/fold them in UI, or split diagnostic facts from user-facing usage rows.
- **Managed statistics layer**: statistics semantics are centralized in `extension/stats/managed-statistics.js`. `daily_usage_stats_v1` and `daily_media_stats_v1` remain ledger-owned materialized indexes, while popup/admin/quota consume managed views instead of reinterpreting raw stats in each consumer.
- **Hourly materialized stats**: added local `hourly_usage_stats_v1` and `hourly_media_stats_v1`, plus cloud sync payloads, Worker endpoints (`/device/hourly-stats/v1`, `/device/hourly-media-stats/v1`) and D1 tables (`hourly_stats_v1`, `hourly_media_stats_v1`). Cross-hour splitting happens only in the materialized index layer; original `usage_segments_v1` / `media_segments_v1` facts are not physically split by hour.
- **Quota alarm mode transition**: the local 1-minute `quota_check` alarm is restored as a local-only quota expiry entry. It evaluates settled managed stats, writes `quotaState`, and enters Mode Service through `EVALUATE_QUOTA_STATE`; it does not scan all tabs or redirect directly. Cloud quota pull only saves `quotaState` facts and does not trigger mode transitions, Reminder, or tab rechecks.
- **Locked mode**: added formal runtime mode `locked` for exhausted online/study quota states. `unknown` remains ledger fallback only, not a product mode.
- **Media ledger cloud path alignment**: media timing uses independent `media_frame_facts_v1` / `media_facts_v1` / `media_sessions_v2` / `media_segments_v1` / `daily_media_stats_v1`, with classes `foregroundAudio`, `backgroundAudio`, `foregroundVideo`, `backgroundVideo`, and `pip`. It is not part of `buildUsageSegmentsUploadPayload()` or ordinary `usage_segments_v1`, but current code has dedicated media outboxes and Worker endpoints (`/device/media-segments/v1`, `/device/media-stats/v1`). Before formal release, finalize whether and how this becomes a product-facing cloud/Pages/admin quota view.
- **Release blocker — PiP product redesign**: PiP is globally forbidden for the current version because it can keep playing while Chrome is minimized and bypass ordinary foreground/background assumptions. Before formal release, decide whether study/composite PiP should ever be allowed and, if yes, design the full stats/quota/cloud path: media ledger semantics, quota counting, upload payload, Worker validation/insert, D1 migration, cloud query, Pages/admin/popup display, and parent-facing wording. Until that decision is implemented, PiP must not ship as partially supported.
- **Foreground/media separation pending**: media facts now have an independent local media ledger, but foreground still keeps the legacy `foregroundMediaActive` compensation/query path for compatibility. That path is now limited to old open foreground sessions through `queryForegroundMediaForOpenSession()`: `tab.audible` is only a positive fast path and `media_facts_v1[session.tabId]` is only a fallback before closing old foreground usage; media facts must not open new foreground sessions. This remains a legacy release item; before formal release, decide when to remove foreground reads of media facts and move combined analysis fully to read/display time.
- **Media frame aggregation**: content-script `MEDIA_STATE` now records frame-level media facts and derives a tab-level media fact before opening/closing media sessions. A stopped subframe no longer closes a tab media session while another frame in the same tab is still playing.
- **MEDIA_STATE polling throttle**: content-script media polling now uses a single 1s sampling loop; state changes still report immediately, while unchanged active media is reaffirmed every 30s only to cover muted media / missed DOM event cases. Reaffirmation is a fact refresh, not a settlement boundary.
- **Timing pipeline decoupling**: `background.js` is now documented as Chrome listener wiring only. Timing work is split into `core/timing-dispatcher.js`, `core/foreground-timing.js`, `core/media-timing.js`, and `core/checkpoint-scheduler.js`; foreground usage segments and media segments are separate ledgers, and checkpoint runners are independently traced/fail-isolated. Cloud segment schemas are now aligned through the dedicated cloud/terminal settlement diagnostics change above.
- **Mode boundary reliable signal**: manual/auto mode switches now enqueue durable `mode_boundary` intents and return after the intent is stored. Foreground and local media open sessions consume the same boundary asynchronously through the timing dispatcher so mode-based stats are split by the effective boundary time. Popup/admin read-before-flush remains a known legacy path for later read-model cleanup.
- **Cloud sync reliability hardening**: MV3 Service Worker wakeups now hydrate cloud sync memory state from `chrome.storage.local` before routing runtime messages. Cloud requests use AbortController timeouts, and stale `syncState.isSyncing` locks are reset after a bounded interval so a hung fetch cannot leave binding/sync unavailable for hours.
- **Local-mode login availability**: admin initializes login/navigation handlers before `GET_CONFIG`, keeps the login form usable if background cold-start messaging fails, and the local read-only “本机状态” page exposes a stable “登录/绑定云端” entry. Popup remains local-use focused and only displays binding status plus the management entry.
- **Temporary composite visibility**: local admin “访问规则” now shows the current session-scoped temporary composite requests (`tabId`, domain, createdAt) without writing them to permanent cloud or local composite rules.

### 修复
- **Study → Unclassified 双导轨缺失**：`reminder.html/js` 实现同页双滑动轨道（Case #5/#6），默认路径「进入休息时间」+ 申请路径「申请使用综合时间」，符合矩阵文档 §6.4 和 UX 文档 §8.2b 要求
- **khanacademy.org 误分类**：`infra/cloud-sync.js` `normalizeCloudRulesConfig` 始终合并 `DEFAULT_CONFIG.studyList` 基底，防止云端空/稀疏 studyList 覆盖本地默认学习网站

---

## [1.7.2] — 2026-04-29

### 修复
- **无痕模式提醒页无法加载**：`manifest.json` `"incognito"` 从 `"spanning"` 改为 `"split"`，Chrome MV3 下无痕标签页可正常加载 `reminder.html` 等扩展页面
- **Service Worker 隔离**：常规/无痕模式各自独立 SW 实例，`chrome.storage.session` 会话快照隔离，互不干扰
- **动态 import() 在 SW 中不允许**：`infra/cloud-sync.js` 改为静态 import
- **CORS 预flight 缺少 PATCH 方法**：`workers/src/index.ts` `Access-Control-Allow-Methods` 补充 `PATCH`，修复浏览器端档案改名、设备重命名、监控开关等 PATCH 请求报 "Failed to fetch" 的问题
- **PATCH /profiles/:id 响应不一致**：后端现在返回更新后的完整 `profile` 对象，与 `POST /profiles` 保持一致，前端无需 fallback 即可更新本地状态

### 网站访问默认清单对齐
- `defaultStudySites` = 149 域名，系统配置合并后 `studyList` = 155
- `defaultCompositeSites` = 24 域名（含 7 个 vendor/support 例外 D-016），系统配置合并后 `compositeList` = 24
- `defaultRestrictedEntertainmentSites` = 14 域名
- `defaultBlockedSites` = 2 域名
- 新建 API profile 时默认配置立即生效，无需等待首次 `PUT /config`

### Worker config/default fixes
- 修正 `dailyOnlineQuota=0`（不限）、`dailyStudyQuota=0`（不限）、`dailyRestQuota=120`、`dailyUndeterminedQuota=60`
- `mergeWithDefaults()` 在 `device/bind` 时即合并系统配置 + 自定义配置，确保新建 profile 的有效清单立即可用
- `PUT /device/config` 自动递增 `version`，增量同步可靠

### UI / 术语
- **使用分析 今日/本周整合**：管理面板「使用分析」页合并今日与本周统计，避免信息重复
- **后台媒体 = audioSeconds + pipSeconds**：popup 与 admin 统计行展示后台媒体总时长，包含音频与 PiP
- **待归类 terminology cleanup**：
  - `待定时长` → `待归类时长`
  - `待定网站` → `待归类网站`
  - `学习目录` → `学习网站`
  - admin 待归类列表中 `待审核` / `申诉中` 统一显示为 `待归类`（D-015 占位，待 PO 终审）
- 家长控制台 UI：系统配置区域默认折叠，可展开查看；自定义区域默认展开，便于编辑

### Stage 1 Soft Gate
- 孩子端入口（popup 设置按钮、未绑定横幅、reminder 查看详情）通过 `?view=stats` 以只读模式打开 `admin/admin.html`
- `admin/admin.js` 添加 `isChildView` 分支，隐藏 login / register / bind / logout / rebind 等家长控件
- 未绑定设备时显示简化提示「设备未绑定，请联系家长完成设备绑定」，不暴露登录表单

### 部署
- **Pages console deployed**：家长控制台 `timeonchrome-console` 已部署至 Cloudflare Pages
- **Workers deployed and verified**：`guardian-api` 后端运行中，D1 / KV / R2 正常

### RC 验证
- RC tag: `v1.7.2-rc1` (commit `aa8de9e`)
- RC smoke tests: 8/8 passed
- Workers API tests: 55/55 passed
- E2E tests: 11/11 passed
- Background logic tests: 79/79 passed
- **No V0 blockers found**

### 发布说明
- **Chrome Web Store NOT published** — 本次 release closeout 任务仅生成本地 release artifact，Web Store 提交为独立 future task
- V0 版本 1.7.2 已完成发布状态归档，准备用于非 Web Store 分发（如手动加载 unpacked extension）

### 影响
- `chrome.storage.session`：常规/无痕各自维护独立 session，SW 重启恢复仅作用于当前上下文
- `chrome.storage.local`：配置、统计、配额状态在两种模式间共享
- 云同步、declarativeNetRequest 规则在 split 模式下正常工作

---

## [1.7.0] — 2026-04-21

### 架构重构（事件驱动注意力引擎）
- **模块化架构**：`background.js` 从 2301 行拆分为 12 个模块（core/5 + runtime/2 + product/3 + infra/2），按数据流分层：signal → context → state → session → event-log → aggregate → decision
- **事件驱动计时**：废弃旧版"心跳累加"模型，采用事件驱动注意力引擎，解决多标签页重复计时问题（3 个 YouTube 标签不再 = 3 倍时长）
- **micro-batching**：80ms 事件合并窗口，消除高频信号抖动
- **状态机重构**：ACTIVE / BACKGROUND_ACTIVE / PASSIVE / IDLE 四态分类，PASSIVE 不计入时长（计为 0）
- **append-only 事件日志**：只追加 START/END 事件，永不修改，支持 10 分钟时间窗口压缩

### 新增
- **SW 重启恢复机制**：`recovery.js` 在 Service Worker 启动时执行，90s 休眠检测阈值，自动补写 END 事件，重建活跃会话
- **会话快照**：`session.js` 作为单一真相源，每 30 秒持久化到 `chrome.storage.session`
- **ES Module 支持**：`manifest.json` 添加 `"type": "module"`，要求 Chrome 95+

### 修复
- **多标签页重复计时**：旧架构 3 个 passive 标签页重复累加，新架构通过 context 去重
- **SW 休眠后状态丢失**：旧架构 `mediaPlayingTabs` Map 和 `domainActiveStartTime` 在 SW 重启后丢失，新架构通过 recovery 重建
- **无域名污染**：无域名时返回 IDLE，防止 `chrome://` 页面计入时长
- **存储 Key 统一**：`device_token`/`profile_id` → `cloud_device_token`/`cloud_profile_id`（8 个文件）

### 变更
- `background.js` 从 2301 行缩减至 ~180 行（wiring 入口）
- 旧 `background.js` 保留为 `background.js.bak`
- manifest 版本号：`1.6.1` → `1.7.0`

---

## [1.6.1] — 2026-04-20

### 新增
- **OpenCode MVP 工作流**：`.opencode/` 目录，Plan(Kimi) → Build(DeepSeek) 双模型协作
- **开发规范文档** `AGENTS.md`：文档先行、任务拆分、数据同步原则

### 修复
- **存储 Key 不一致**：`bind.html`/`auth.js`/`sync.js` 统一使用 `cloud_` 前缀
- **绑定后云同步未启动**：`bind.html` 绑定后发送 `CLOUD_BIND` 消息
- **家长控制台网站名单为空**：`compositeList` → `allowList` 字段映射修复
- **manifest 版本号**：`1.6.0` → `1.6.1`

### 架构变更
- **终端不再推送配置**：删除 `pushConfigToCloud()` 及所有调用点，确立云端为唯一配置源
- **清理旧版备份**：删除 `extension/` 目录（4 个重复文件）

---

## [1.6.0] — 2026-04-14

### 新增
- **三时段时间分类模型**：学习 / 待定 / 休息三类独立计量；compositeList 域名消耗待定配额，家长事后审核分流
- **会话追踪与家长审核**：R2 归档会话数据，家长可将待定会话重分类为学习/休息；孩子可对家长判定提起申诉
- **周配额 + 日间借用**：每周总配额上限；孩子可向明天借出最多 60 分钟休息配额（周内借出，下周一还清）
- **加入待定网站时邮件通知家长**：孩子在学习模式下将网站加入 compositeList，家长收到邮件通知（每域名每小时最多 1 封）

### 变更（UX 理念重构）
- `blacklist` → `unsafeList`：黑名单改为"不安全网站"，是唯一的硬拦截，基于安全而非权力
- `whitelist` 概念删除：只有"学习网站清单"（studyList），不是访问权限列表
- `blocked.html` → `reminder.html`：拦截页改为友好提醒页，7 种场景各有对应操作选项
- `config.mode` 值：`'whitelist'`/`'blacklist'` → `'study'`/`'rest'`
- 通知文案全面改为友好语气（"今天的上网时间用完啦 🌙" 等）
- manifest description 更新为"上网时间管理助手"

---

## [1.5.0] — 2026-04-11

### 新增
- **云同步架构**：Cloudflare Workers 后端（D1 + KV + R2），账号注册/登录/设备绑定
- **三档时间配额**：`dailyOnlineQuota` / `dailyStudyQuota` / `dailyRestQuota` 独立计量和锁定
- **设备自动识别**：绑定时检测 OS + 4 位随机码，如 `Windows · Chrome · A3F2`
- **设备管理 API**：`GET /profiles/:id/devices`、`PATCH` 重命名、`DELETE` 解绑
- **配置变更日志**：`/device/changelog` 记录最近 100 条配置变更历史
- **Session 上传**：会话数据通过 `/device/sessions/upload` 存入 R2
- **孩子友好 UI**：Popup 重写为只读激励视图（进度条 + 今日摘要）
- **管理面板精简**：6 个导航页合并为 4 个（时间段并入访问规则，配额并入今日使用）

### 修复
- **时区 bug**：所有 `toISOString()` 替换为本地时间 `formatDate(getLocalDate())`，修复 UTC+8 日期切换偏移
- **每日重置防重复**：`daily_cleanup` alarm 加入 `LAST_RESET_DATE_KEY` 日期守卫，防止一天内重复重置配额
- **多设备配额冲突**：`pullCloudConfig` 将 `quotaState`、`lockedDomains`、`tempWhitelist` 列为本地保护字段，不被云端覆盖
- **推送配额字段缺失**：`pushConfigToCloud` 补充三档配额字段
- **SQL 注入**：Workers 约 35 处 SQL 改为 D1 参数化查询 `prepare().bind()`
- **伪 JWT**：`btoa(email + secret)` 替换为 Web Crypto HMAC-SHA256 标准签名

### 变更
- `dailyQuota` 字段废弃，拆分为 `dailyOnlineQuota` / `dailyStudyQuota` / `dailyRestQuota`
- admin panel 导航：今日使用 / 访问规则 / 使用分析 / 本机

---

## [1.2.0] — 已发布

### 新增
- 学习/休息模式切换（popup 按钮）
- 心跳计时机制（content.js 每 10 秒上报）
- Web Audio API 检测（网易云等音乐网站后台播放）
- active/passive 状态区分（媒体播放中页面不可见也计时）
- 临时放行功能（blocked.html 按钮 + 管理面板记录）
- 临时放行时长可配置
- admin 新增「学习/休息」统计页
- admin 新增临时白名单记录

### 修复
- declarativeNetRequest 白名单模式无法传递 domain 参数 → 改用 webNavigation + blockTab
- CSP 阻止 blocked.html 内联脚本 → 提取为 blocked.js
- 双重计时问题（flushCurrentTabTime + HEARTBEAT 同时跑）→ 仅保留心跳机制
- `chrome.alarms.cancel` 需要回调函数参数
- admin.html 重复 HTML 内容

---

## [1.1.0]

### 新增
- 黑名单管理功能
- 插件更新后保留配置（管理员密码、黑白名单）
- 每次打开 Chrome 默认进入「未使用」状态

---

## [1.0.0]

### 初始功能
- 白名单/黑名单模式
- 每日时间配额
- 时间段管控
- 管理员密码保护
- 配置完整性校验（SHA-256 哈希）
- 上网统计（域名时长，保留 30 天）
