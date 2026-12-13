# Stats Storage Foundation（V1 用量统计存储基础架构）

## 2026-10-05最新裁决：统计同步容错与对称来源读取（方案已确认，代码待改造）

应用定秒粒度已获PO明确采用日边界方案：北京时间日内同维度先合并重叠／连续区间，每连续段取整秒，再按网页余数规则分配小时。日内相邻0.6秒＋0.6秒生成1秒；跨午夜先分日，接受不足秒两侧共少1秒。各维度日／小时自身守恒、日级父子上界保留；独立量化小时允许分类／产品与总量秒级错位。原记录不变，新规则触发派生统计重新物化及新冻结版本。此前跨日先定连续总秒的口径由此覆盖，当前只待生成／调用接线与验证。

PO同日确认用量单位：派生统计存储、同步接口、配额和展示统一整数秒，原始计时记录保留。按网页现行整数秒余数分配规则生成统计，不逐切片丢弃余数；原有应用区间并集保持。旧毫秒字段只作明确兼容输入，不形成新统计旁路；时刻／截止等时间戳不转换。下文应用派生统计保留毫秒的旧目标已被取代。契约、云端接收／独立应用读取及页面已有未提交实现；Native生成／上传、电脑汇总与配额消费者仍待改造，不把局部实现称为单位迁移完成。

以DECISIONS.md的D-114同日修订及docs/DESIGN.md「对称统计查询与独立核算」为当前权威。下文精确云端原账核对后才能发布、必须取得新版云端依据才能替换本机副本等条款已被取代，不再作为实施前提；已有实现及通过证据仍保留，不伪称已完成新结构。

网页、应用模块各自形成“本机权威统计＋云端其他设备统计”，云端查询失败使用同孩子同周期最近成功结果；另一来源优先从对应本地模块读取来源总统计，失联则查询云端，失败使用最近成功来源缓存，两份结果不相加。双方对外只返回自己的来源统计，配额模块独立组合两类统计与配置，不循环查询、不依赖完整混合来源依据或本机旧发布版本匹配。

完整统计接收后经鉴权、结构、分块、哈希及版本校验即更新可读结果；同来源按版本替换，允许更正下降。原始事实对账独立诊断，不阻断统计发布和本地有效读数。接受合理延迟和时间偏差，未知明确标注，不补零、不丢弃已有有效部分；身份隔离、重复防护和损坏数据拒绝继续保留。原始事实与统计各自持久化及同步边界不变，本轮仅文档修订，无代码、安装、部署、migration或共享启用。

## 2026-10-05 PO批准：统计与配额核算分层，应用统计一次同步

应用统计只生成实际用量，独立配额模块结合公共配置实时计算消耗、剩余和借用；统计不得读取额度上限或保存余额。特殊应用由产品catalogGroup唯一确定，不新增Chrome角色布尔。使用同一已结算区间生成非特殊应用总并集、非特殊应用各分类并集及特殊应用总并集，不能从已聚合明细简单相减。此投影作为application manifest可选applicationUsage属性，继承该manifest的日期、截止、关联、更正、修订和哈希；不另设投影版本、政策版本或独立贡献发布生命周期。

旧manifest继续按原接口接受；新增能力协商后Native才发送附属投影。云端在原发布核对中精确验证投影，发布后直接读取为共享来源；本机使用当前完整统计，不等待自身云端发布，并替换共享依据中的自身副本。旧端无附属投影仍使用旧贡献兼容路径，不伪报新版覆盖。不重构网页既有落账/统计/上传，不修改原始应用账或计时、公共配额/借用/提醒算法，不执行migration、安装、部署或启用共享。

实施检查：契约可选字段/能力与旧数据兼容；云端同版精确核验和共享读取；Native同版生成、缓存、上传及本机替换；重叠/毫秒/分类更正/篡改/来源隔离聚焦回归。源码、安装和真实验收分别记录。

兼容读取中的publicationRevision固定为`application-statistics:<manifest.revision>:<manifest.manifestHash>`，revisionOrdinal直接取统计修订，不另建贡献序号。来源键仍由已鉴权机器/用户分配生成；只有新版统计依据可被本机同源最新完整统计替换，旧贡献依据须先取得新版依据，两个序号域不得混比。兼容wire的policyRevision仅由配额模块在读取时绑定当前公共配置，不写进applicationUsage。能力入口沿用`GET /v2/machines/application-accounts/capabilities`，`enabled=true`且capabilities包含`application-usage-projection-v1`才发送新版。

电脑使用汇总的特殊应用扣除同样读取已发布manifest中的实际用量：原应用总并集减非特殊总并集得到边际扣除，不等待旧贡献回执。旧manifest仍按已核验旧回执读取；新manifest不完整时不回退陈旧值。不改变电脑汇总公式、网页来源或原应用统计。

## 2026-10-05 网页实现对照复核与PO批准实施

### PO批准实施：单一产品目录属性

实施清单：①在现有AppProduct定义中增加可选catalogGroup=特殊应用（wire: specialApplication），只在产品上保存一次；②技术身份仍只通过productId关联产品，旧isChromeContainer仅为旧客户端兼容投影，不作新版资格依据；③已审核Chrome选择器进入现有产品知识匹配，不在页面重新验一次；④Native按同一产品属性计算特殊应用排除贡献，普通未确认身份不阻断整日贡献；⑤测试确认增加第二个特殊产品无需新增Chrome/Edge布尔，other普通应用仍计入总量，原账/毫秒并集及权限不变。契约/产品关联/云端识别为本轮最小测试范围，不运行网页账本或安装器全量测试。

旧schema客户端严格拒绝未知产品属性：源码兼容消费与部署兼容分开记录；在Native消费新版固定契约完成前不部署新产品属性，不把旧字段删除当作兼容。不改变产品分类配置或共享执行开关。产品目录属性变化必须参与产品关联版本摘要，不能因knowledge.version未变化而复用旧统计。

本轮固定契约版本1.32.0。贡献wire沿用chromeExcludedMs（特殊应用独立并集）、chromeIncludedInApplicationMs（特殊应用在应用总并集中的边际贡献），不新增重复数值字段；名称仅为旧wire兼容，不作为Chrome专属判断。Native的ChromeEvidenceComplete等旧内部名应消除逐身份资格，实际产品目录/关联版本缺失仍可明确诊断；普通未关联身份不造成该缺失。MachinePolicy沿用applicationKnowledge.products承载产品目录，无新增顶层策略字段。

PO要求以网页现有实现为基准，不另建应用模型；任何新差异须先解释并确认。本次仅对照源码和记录结果，不新增字段/schema/契约版本，不修改网页或Native产品代码。此前拟议usageKind等字段尚未实施，不作为固定接口。

| 环节 | 实际网页基准 | 应用侧对齐要求/当前偏差 |
|---|---|---|
| 配置 | 云端Profile配置只读下发，分类与公共配额独立 | 孩子公共访问配置保持单一源；应用对象配置保留，但旧应用公共值不得供新共享或页面使用 |
| 分类 | effective规则解析；未归类合法；other独立于运行mode/扣费桶 | 使用孩子最新有效产品分类及已批准本周更正；不要求原记录旧策略版本；特殊应用属性不能与other混用 |
| 原账 | usage-segments保留已结算事实及当时归属；不借配置变更直接覆写事实 | 保留应用原始记录、计时/结算/上传边界；产品关联/分类变化仅作用派生有效统计 |
| 本机统计 | 日/小时/domain/target持久结果，原账与有效更正分别消费 | 日/小时/产品/分类同层持久统计；不同读入口不能另算权威值 |
| 冻结版本 | device-account-v2依统计/事实hash和完整性生成单调revision；相同内容复用状态 | 相同规则：内容替换、旧版本不覆盖；诊断字段不得成为额外业务资格；统计与原账ACK分别确认 |
| 上传/发布 | manifest/chunk/commit/reconcile，版本hash一致，持久失败状态可恢复 | 已有应用account链路同层对应，不额外制造角色资格；真正来源/事实/时钟/权限失败保留具体原因 |
| 配额 | 读取有效持久统计并消费已批准更正；分类与实际扣费桶不混同 | 共享消费两端权威贡献，不从展示总量反算；other不扣三类额度；原网页配额实现不改 |
| 特殊应用 | 网页无“确认每个对象不是浏览器”的对应判定 | isChromeContainer及其全局未知阻断是应用额外设计；页面独立Chrome识别与统计布尔判断也是双路径，需收敛到唯一产品关联，不另造冗余字段 |
| 展示 | 读取云端发布/本地有效版本，明确来源与更新状态 | 电脑=网页+应用-特殊应用在应用总量中的贡献；保留来源失败下有效分量；页面不另结算 |

已批准并保留的差异仅为网页整数秒/应用整数毫秒、网站目标/应用产品身份、应用现有用户内区间并集和操作系统身份隔离。不能把应用明细直接相加当总量，也不能借“抄网页”改变任一来源原始时长语义。特殊应用产品配置的确切接口表达须先完成现有产品/目录配置对照，不把任何新增字段当作既定方案。权限证明、来源版本/截止/ACK及离线快照并非第二配置源，本次不得随冗余清理删除。

核对位置：extension/core/site-classification.js、usage-segments.js、device-account-v2.js、quota-read-model-v2.js；workers/src/routes/deviceAccountsV2.ts及services/usageAccountingCorrections.ts；Native ApplicationUsageReader/ApplicationAccountStore/ApplicationQuotaContribution；contracts usage-account/application-classification。修复及对应真实验收未完成；此次不运行产品测试、不安装/部署/migration/R2或改生产配置。

## 2026-10-01 跨来源统一统计结构（D-113，已确认设计，实施待完成）

本节是网页与应用共同的结构设计；下文网页已批准的计时、落账、V1/V2 同步及切换边界保持原状，不因本节获得重构或产品切换授权。应用必须补齐同层结构，而不是用更多页面缓存代替统计模型。实施状态以根 TASK_BOARD 的 D-113 项为准。

### 一、同构链路与数据权威

| 层次 | 网页现状／职责 | 应用目标／职责 |
|---|---|---|
| 原始事实 | 扩展生成并持久化已结算 Segment；媒体事实独立 | Service 持久化现有已结算应用主账；辅助媒体独立 |
| 本机统计 | 已有日／小时／domain／target 物化统计 | Service 新增持久化日／小时／产品／分类统计 |
| 本机读取 | 页面及配额读模型消费现有统计，不另定义事实 | Manager、BrowserBridge 应用读取与应用配额读模型消费同一统计 |
| 设备同步 | 原始事实及统计分别上传、重试和确认；已有版本化冻结快照 | 应用原始事实传输不变，新增独立版本化统计快照及确认状态 |
| 云端归集 | Guardian 保存设备账，按孩子生成日／周结果 | Runtime 保存设备应用统计，按 Child ID 生成日／周结果 |
| 云端展示 | 现有受限共同入口读取各来源；不改变网页运行路径 | 应用接口读取已发布统计，共同入口复用，不在页面重算 |
| 独立对账 | 原账用于固定版本的差异检查，不能直接覆盖正式统计 | 应用采用同样边界；差异可见，不自动修改原账、分类或配额 |

网页和应用的事实账本各自保留。终端产生本机统计；云端校验、持久化并生成孩子级权威归集。云端配置、产品关联及已批准的分类更正仍为管理语义来源；不能把客户端自报分类当成批准依据。Native Host 仅 framing／转发，不统计、不持久化。扩展接收应用统计仅展示，不重新计算应用用量。

### 二、共同统计契约：统一语义，不强改既有接口

两来源采用共同的逻辑 envelope 和状态语义，通过各自兼容适配器对接；网页既有字段、URL、schemaVersion 及启用状态本轮不改，Native 锁定 TimeOnChrome 发布的具体契约包及哈希。下表是待实现的契约语义，不是已发布的字段或能力承诺。

| 语义 | 必须表达 |
|---|---|
| 来源与范围 | web／application／webMedia；北京时间日期；经认证绑定的设备、账户归属及 Child 范围 |
| 统计版本 | 单调设备 revision／不可变 snapshot；原始事实截止或摘要；统计算法版本；产品关联及分类更正版本 |
| 时间 | 生成时间、已结算截止、云端接收及发布时间；不得用请求时间伪装统计更新时间 |
| 结果 | 主总量、小时分布、产品／网站明细、分类及配额用量投影；不同维度不可相加重复生成总量 |
| 完整性 | 完整、部分、不可用及稳定原因；未同步、陈旧、正在构建与真实零用量分开 |
| 一致性 | 分块摘要、行数、总摘要、固定版本分页；同版本异内容拒绝，旧版本不得覆盖新版本 |
| 接收与发布 | received 与 published 分开；原始事实 ACK 与统计 ACK 不互相代替 |

Child 为归属及云端查询主键，由既有认证与授权核验；请求不能指定其他孩子或本机用户读取私密数据。本地 Windows 用户由已验证 Host 连接确定，Native 不跨仓引用源码。云端接收端还须验证已批准的策略、关联及更正版本，不能仅凭 schema 校验将客户端分类作为权威。

网页保持权威整数秒，应用保持整数毫秒。共同层标明单位，不四舍五入、不平均分摊、不用区间宽度代替网页有效秒数。应用总量、单应用及单分类沿用现有区间并集；分类和应用明细可能重叠，不要求其总和等于主总量。仅在同一口径可证明时校验日／小时守恒，不能直接套用网页所有维度的守恒检查。

### 三、本机持久化与恢复

1. 原应用 Segment 的生成、边界、payload 和上传 outbox 不变。Segment 成功提交时，在同一 SQLite 事务记录受影响日期／范围的统计 dirty 标记；重复事实不得重复计入。增加派生标记不改变是否计时、时长或分类。
2. 后台更新受影响日期及维度，保留现有用户／会话／clock epoch 分组、单调时钟映射、跨日及区间并集语义。不能直接以每条 duration 相加更新总量。源数据版本变化后保留 dirty 并重新处理，不发布混合版本。
3. 同一事务发布统计结果、源水位／版本、已完成 dirty 状态及统计待同步标记。崩溃后继续处理持久标记；首次构建和缺失日仅重建相应范围，不在普通读取中重建整周。
4. 本机日／周／小时／排行及 BrowserBridge 读取使用已发布版本；周从相同口径的日统计构建。进行中版本不覆盖上一有效版本，响应明确 as-of、陈旧或尚未完成，不能返回假零。
5. 产品关联或已批准本周更正变化时使受影响统计失效并生成新版本；原始 payload 不改，上周及更早遵守既有不追溯规则。产品名、分类、配额投影必须携带对应版本。
6. 应用配额消费同一统计基础，保留已批准的配额键、阈值及执行语义；本设计不新增扣减、进程结束或网页＋应用共享配额。开放 lane 与实时配额边界不得借统计物化被隐式改变。

### 四、同步、云端发布与读取

- 原始事实与统计快照使用独立待发送状态；网络失败持续重试，收到匹配 revision 和摘要的接收确认才能清除对应大载荷。接收成功但尚未发布时保留有界 publish-pending 状态，不把原账 ACK 当统计发布成功。
- 快照分块接收、校验完整后发布。相同版本同内容重传幂等；同版本异内容冲突；低版本不覆盖。云端读取仅访问完整已发布版本；收到但尚未公开的部分块不得进入页面或配额。
- Runtime 内保存应用设备日账与孩子日／周归集，Guardian 内保留网页账；共同模型不要求混用两套数据库或把网页表复制成另一个权威。以 Child 归集各来源时保留设备版本向量，设备累计不做全孩子时间线并集。
- 本机未来读取云端其他设备的独立应用统计时排除自身发布副本，用本机新鲜统计替代本机云端旧副本。此规则不等于网页与应用统一扣费或共享配额执行。
- 迟到 Segment、分类更正和产品关联变更只使受影响日期／孩子归集重新发布。规则及数据版本都进入统计 revision；网页或应用故障不能使另一来源、设备管理或其他独立视图不可用。
- 页面汇总、小时和排行读取持久化统计；原始时间线仍是独立分页、按需查询，不为了快速汇总再复制整份原账。Cache API／页面内存缓存继续作为按统计版本失效的加速，不承担恢复或正确性职责。
- 对账固定原始集合、截止及版本，读取原账仅产生差异和诊断。自动用服务端重算值覆盖终端统计、静默“填平”差异、更改分类或配额均不属于本设计。

### 五、旧客户端与历史衔接

新增能力采用可选契约与明确协商；能力缺失时继续原应用协议，不宣称已上传持久化统计。旧应用数据可由 Runtime 后台按既有算法分日建立兼容统计，并标注 legacy-server 来源、原始截止和缺失原因；不能在每次 GET 重新扫描，也不能伪装为 Native 已确认完整统计。

Native 快照与兼容统计按同一设备／用户归属／日期选择一个生效版本，绝不相加。首个 Native 版本与云端兼容结果须在固定截止范围对照；不一致保留上一结果及差异，不以较新版本号自动证明正确。历史缺口尽力读取，不能因此屏蔽有效当前数据。具体覆盖期限、分日重建限制与存储 schema 在实施阶段列明，不顺带回填或改写历史事实。

### 六、责任与验证

- 架构／契约：TimeOnChrome 单一来源维护共同 envelope、版本及兼容语义、黄金向量；不直接修改两端客户端。
- Native：本机 SQLite 统计、dirty 恢复、快照同步、应用读取及既有配额消费适配；不修改云端、扩展或共享契约定义。
- 标准云端：接收、完整发布、孩子归集、旧数据兼容及现有页面读取；不改网页落账及 Native。
- 控件：仅在既有应用快照接口确需适配时修改客户端；网页／媒体原账和配额不动，当前不要求为了统一结构重写网页实现。

固定验证涵盖重复／重放、事务中断、跨日及小时、并集与分类重叠、毫秒精度、用户及家庭隔离、产品关联／本周更正、迟到原账、旧版本替换、分页一致和离线恢复。以相同原账集合及截止核对旧读取与物化结果逐字段相等；对外公布版本后重启仍能读取，且查询计划证明正常汇总不再加载整周 Segment。补录冷／热延迟及统计新鲜度，不只看命中缓存后的速度。

本轮文档调整仅做结构／链接及 `git diff --check`。实施阶段按变更影响运行契约、Native 和 Runtime 对应聚焦测试；网页写入未改则不重跑无关计时全套，消费页面未改则不新增截图要求，Mac 验证仅由 Mac 环境记录。新增 SQLite／D1 派生表属于后续明确列出的 additive schema 工作；当前不编号、应用任何 migration，不构建、安装、部署或切换 R2 latest。

版本：V1 Draft（Revised — `usage_segments_v1` core）
状态：计时落账与 stats storage 的主设计文档
关联：`docs/DESIGN.md` 只保留架构索引
日期：2026-05-06（Revised 2026-05-20）

> **Authoritative source**：计时落账、session close/open、checkpoint、recovery、`usage_segments_v1` 本地/云端 schema contract，以本文档为准。其他文档不再重复维护这些细节，只链接到本文档。

---

## 1. Problem Statement

### 1.1 当前问题

当前的用量统计存储和同步架构存在以下不稳定因素：

1. **`event_log_v1` 是短保留期的原始事件数据**
   - `core/event-log.js` 每小时压缩一次，删除超过 24 小时的旧事件
   - `MAX_RAW_WINDOW = 24 * 60 * 60 * 1000`
   - `event_log_v1` 的设计目标是恢复追踪和调试，不是持久统计存储

2. **没有持久的已完成逐段记录**
   - 目前系统仅存储 `event_log_v1`（24 小时保留）和旧的 stats 聚合数据
   - 没有已完成时长的逐段记录层，没有逐段 ID，没有逐段 event_log
   - 在 event-log 压缩后，无法回答"这个域名在 10:15-10:25 之间产生了多少 ACTIVE 时长"

3. **`getStatsRange(7)` 从 event-log 重新聚合是不稳定的**
   - `infra/storage.js:407-426` 每次调用都从 `event_log_v1` 聚合
   - 由于 event-log 的 24 小时保留窗口，超过 24 小时的事件已被删除
   - 结果：`getStatsRange(N)` 对 N>1 可能返回**部分/空数据**

4. **`uploadStats()` 可能产生不完整的每日快照**
   - `infra/cloud-sync.js:384-386` 过滤掉 `backgroundMediaByDomain` 等字段
   - 由于 event-log 压缩，有效载荷可能缺少较早的域名
   - `pendingStats[date]` 总是被覆盖，而不是合并

5. **Worker 的 date-level DELETE + INSERT 会丢失域名**
   - `workers/src/routes/stats.ts:43-46` 先删除整个日期的数据，再重新插入
   - 如果后续有效载荷不包含某个域名，这些域名将被永久删除
   - 当前 P.xia 数据的缺失证明了这种丢失模式

### 1.2 这不是 Bilibili 专属问题

问题的根源是 **stats 存储/同步结构不稳定**，而不是特定于 Bilibili 的规则。
任何域名如果在事件日志被压缩后才同步到云端，都可能出现数据丢失。Bilibili 只是一个被发现的例子。

---

## 2. Core Principles

### 2.1 三层边界

| 层 | 内容 | 存储位置 | 可变性 |
|---|------|---------|--------|
| **计时落账与账务统计层** | 已结算事实和内生物化索引：`usage_segments_v1` / `daily_usage_stats_v1` / `hourly_usage_stats_v1`，以及独立 media ledger / `daily_media_stats_v1` / `hourly_media_stats_v1` | Chrome local storage + sync outbox | 事实 append-only；物化索引可从账本重建 |
| **管理统计口径层** | 读取账本并输出 domain/mode/media/settlement/reconciliation/quota usage 等管理视图 | `extension/stats/managed-statistics.js` | 读取时动态计算；随产品口径变更 |
| **消费层** | Popup/Admin 展示、配额管理、云端/Pages 查询消费统计视图 | `message-router.js`、`product/quota.js`、UI、cloud sync/Pages | 不定义事实，不自行解释 raw stats |

> 引用自 `docs/DESIGN.md` §1.3.7.1

`daily_usage_stats_v1` / `hourly_usage_stats_v1` 和 `daily_media_stats_v1` / `hourly_media_stats_v1` 不属于独立业务统计模块；它们是账本内生的物化索引，和 segment 写入天然耦合。业务含义（学习/综合/休息、在线、配额口径、settlement analysis 展示 shape）统一进入管理统计口径层。

配额链路按当前实现分层：`extension/stats/managed-statistics.js` 提供 `getQuotaUsageView()`；`product/quota.js` 包含 quota calculator 与 quota state updater，负责从 usage view 计算并保存 `quotaState` / `lockedDomains`；`message-router` 的 `EVALUATE_QUOTA_STATE` 是本地 quota lifecycle 编排入口；`product/mode-service.js` 产出模式迁移 decision；`product/mode-effects.js` 执行 Reminder / notice / redirect 等 Chrome UI effects。

### 2.2 `usage_segments_v1` 是核心持久事实账本（Core Durable Fact Ledger）

- `usage_segments_v1` 是已完成持续时间的**唯一持久事实源**
- 记录每次使用会话的完整持续时间，并按自然日边界分割
- 每个 segment 是不可变的：一旦写入，永远不修改
- `daily_usage_stats_v1` 与 `hourly_usage_stats_v1` 是从 segments 构建的**物化聚合**，不应独立写入
- 云同步先上传 segments，然后可以从云端 segments 派生/对账聚合数据

### 2.2.1 ManagedTarget 账本身份升级（已实现第一阶段）

D-045 确认统计身份模型从 `domain-only` 升级为 `managedTarget + fallback domain`。当前第一阶段已经实现本地 resolver、segment 快照、本地 daily/hourly target 聚合、云端 usage segment 快照字段、`target_stats_v1` / `hourly_target_stats_v1` 上传查询，以及 admin/Pages target-first 读取。详细决策见 `docs/MANAGED_TARGET_LEDGER.md`。

`usage_segments_v1` 在 segment open / split 时固化当时命中的 managedTarget 与 `quotaBucketAtTime` 快照。历史 segment 不得在读取统计时按当前规则重新解释。`domain` 保持必填事实字段，用于诊断、兼容和未命中显式 target 时的 fallback。

managedTarget 只表示显式配置的管理对象，不代表所有浏览 URL。未命中显式 target 时不得保存完整 URL。普通统计按层级归集：playlist > standalone video / explicit URL（无 playlist 上下文时）> platform entry > subdomain > domain > unmanaged domain fallback。

### 2.3 这些存储禁止包含的内容

当前 schema 中，以下业务解释不得写入 `daily_usage_stats_v1` / `hourly_usage_stats_v1` 作为可变读时分类：

- 网站分类标签（study site / composite site / restricted / blocked）
- 策略决策（allowed / blocked / borrow / temporary composite）
- 解释性报表时间类型（学习时间 / 休息时间 / 待定时间）
- AI 分类结果或内容级判断

D-045 实施后，`targetClassificationAtTime` / `quotaBucketAtTime` 属于 segment open 时固化的历史快照，而不是读时解释；该变更必须同步更新本章 schema、上传协议、Worker/D1、统计视图和测试。

### 2.4 `event_log_v1` 不是持久统计存储

- `event_log_v1` 是短期恢复/调试追踪（24 小时保留）
- 它既不是持久的逐段记录，也不是每日聚合存储
- 统计数据必须持久化到 `usage_segments_v1`，并同步维护 `daily_usage_stats_v1` / `hourly_usage_stats_v1` 的 `domains` 与 `targets` 物化索引

---

## 3. Target Terminal Storage Model

终端扩展使用以下存储键：

| 存储 | 键 | 用途 | 保留 | 可变性 |
|------|---|------|------|--------|
| `session_v1` | `session_v1` | 当前状态（state、domain、startTime、lastHeartbeat）| 仅当前 | 可变；`lastHeartbeat` 仅兼容保留，不作为新增计时事实 |
| `event_log_v1` | `event_log_v1` | 短期恢复/调试追踪（START/END 事件）| 24 小时 | Append-only，压缩时删除旧数据 |
| **`usage_segments_v1`** | **`usage_segments_v1`** | **完整已结算逐段账本（首选事实源）** | 已上传仅保留当前北京时间自然日；dirty 保留至上传成功或硬门最终降级 | Append-only 写入；上传后按本地副本期限清理 |
| `daily_usage_stats_v1` | `daily_usage_stats_v1` | 从 segments 构建的物化每日聚合 | 已上传最近 7 个北京时间自然日；dirty 不限此期限 | 从 segments 重建，可替换 |
| `hourly_usage_stats_v1` | `hourly_usage_stats_v1` | 从 segments 构建的物化小时聚合 | 已上传仅保留当前北京时间自然日；dirty 不限此期限 | 从 segments 重建，可替换 |
| `segment_sync_outbox_v1` | `segment_sync_outbox_v1` | 逐段上传/重试状态 | 直到上传成功 | 可变，上传成功时清除 |
| `stats_sync_outbox_v1` | `stats_sync_outbox_v1` | 聚合上传/重试状态 | 直到上传成功 | 可变，上传成功时清除 |
| `hourly_stats_sync_outbox_v1` | `hourly_stats_sync_outbox_v1` | 小时 usage 聚合上传/重试状态 | 直到上传成功 | 可变，上传成功时清除 |
| `media_segments_v1` | `media_segments_v1` | 本地媒体逐段账本 | 已上传仅保留当前北京时间自然日；dirty 保留至上传成功或硬门紧急淘汰 | Append-only 写入；上传后按本地副本期限清理 |
| `daily_media_stats_v1` | `daily_media_stats_v1` | 从 media segments 构建的物化每日聚合 | 已上传最近 7 个北京时间自然日；dirty 不限此期限 | 从 media segments 重建，可替换 |
| `hourly_media_stats_v1` | `hourly_media_stats_v1` | 从 media segments 构建的物化小时聚合 | 已上传仅保留当前北京时间自然日；dirty 不限此期限 | 从 media segments 重建，可替换 |
| `media_segment_sync_outbox_v1` | `media_segment_sync_outbox_v1` | 媒体逐段上传/重试状态 | 直到上传成功 | 可变，上传成功时清除 |
| `media_stats_sync_outbox_v1` | `media_stats_sync_outbox_v1` | 媒体每日聚合上传/重试状态 | 直到上传成功 | 可变，上传成功时清除 |
| `hourly_media_stats_sync_outbox_v1` | `hourly_media_stats_sync_outbox_v1` | 媒体小时聚合上传/重试状态 | 直到上传成功 | 可变，上传成功时清除 |
| `timing_checkpoint_health_v1` | `timing_checkpoint_health_v1` | 最近一次 checkpoint 健康摘要：foreground/media 运行结果、session/segment 前后计数、mode boundary 队列状态、ledger gap 状态 | 最近一次 | 可替换诊断快照 |
| `client_logs_v1` | `client_logs_v1` | 有界 warning/error 上传缓冲，记录 checkpoint、ledger gap、mode transition、storage 等异常 | 最多 3 天 / 1000 条 / 512 KB | 诊断日志；不得影响业务链路 |

### 3.0.1 1.7.22 网页账务持久性优先级

前台 ACTIVE 网页账务采用 journal-first：session 边界必须先形成完整 segment，或先写入 `usage_settlement_journal_v1`，之后才允许推进。journal entry 使用单一 storage key 保存旧 session、待结算输入与下一 session hint；segment、聚合、outbox 全部读回一致后才删除。Service Worker 在任意写入步骤终止时，后续启动/checkpoint/同步必须幂等重放 journal。

`usage_settlement_journal_v1` 上限 48 KB，属于 64 KB 紧急预留的一部分。极端空间下，最旧未上传网页 segment 可降级为 `usage_compacted_facts_v1`，仅保留日期、小时、mode、channel、秒数和时间范围，不保存域名、URL、标题或文本。该事实不是网站 domain，不进入网站分类；本地日/小时/配额总数必须显式合并它。Phase A 不通过现有 domain stats 接口伪装上传，专用云端协议延后到 1.7.23。

存储协调必须覆盖完整 read-modify-write；优先级依次为：网页 journal/segment/session、网页上传确认与修复、保护配置、媒体账本、同步/物化数据、日志/诊断。维护不得使用对其他并发任务可见的全局 bypass。
### 3.1 结算路径（Settlement Path）

```
transitionState / periodicCheckpoint / lifecycle recovery close
         │
         ▼
    已完成的时长段
         │
         ├──→ 创建 usage_segment (usage_segments_v1)
         │      id, startMs, endMs, durationSeconds,
         │      domain, channel, mode, sourceState,
         │      settlementReason, parentSegmentId
         │
         ├──→ 增量更新 daily_usage_stats_v1
         │      activeSeconds += duration
         │      activeByMode[mode] += duration
         │
         ├──→ 增量更新 hourly_usage_stats_v1
         │      按本地小时边界生成聚合 slice
         │      所有 slice 秒数之和等于 segment.durationSeconds
         │
         ├──→ 标记 segment_sync_outbox_v1 脏
         │
         ├──→ 标记 stats_sync_outbox_v1 脏
         │
         ├──→ 标记 hourly_stats_sync_outbox_v1 脏
         │
         └──→ (可选) 追加 event_log_v1 trace
```

#### 3.1.1 Runtime 正常落账触发总览

正常计时落账来自明确的事件边界、用户操作边界或周期确认边界。`session_v1` 只是当前 open segment 的快照；持久事实以 `usage_segments_v1` 为准。

| 触发来源 | 典型入口 | settlementReason | Open / reopen reason | 是否允许结算前台 ACTIVE | 说明 |
|---|---|---|---|---|---|
| 前台状态切换 | tab activated / updated / focus / idle event 直接进入 `transitionStateAt()` | `transition_complete` / `idle_inactive_close` | 原始来源事件，例如 `tabActivated`、`tabUpdated` | 是 | 按聚焦且未最小化的活动标签计时，内部页豁免及 D-069 强媒体例外见下文 |
| Popup 打开 | popup `GET_STATS source=popup` | `popup_open` | `popup_open_reopen` | 是 | 低频用户动作，用作 durable settlement boundary |
| 周期确认 | `periodicCheckpoint` alarm | `periodic_checkpoint` | `periodic_checkpoint_reopen` | 是，但必须主动确认 foreground | 普通运行期间的补充计时落账机制；同时承担采样对账 |
| 模式生效边界 | `mode_boundary` intent → `dispatchTimingSignal()` | `mode_effective_boundary` | `mode_effective_boundary_reopen` | 是 | 系统级补充计时信号；foreground/media 各自按同一 boundary 切分 |
| 标签关闭 | tab close handling | `tab_close` | 后续真实 foreground boundary | 是 | 关闭旧 session，后续由 successor active tab 打开新 session |
| 监控关闭 | monitoring off / cloud sync disables monitoring | `monitoring_off` | 不重开 | 是 | 动作触发补充落账；关闭当前 open session |

`recover()` 不属于正常计时落账触发；它是 extension lifecycle boundary 上的容错补救机制，只在发现残存 open session 时做最小估算关闭。正常运行期间不能依赖 recovery 产生或确认时长。

`description.start/end` 保存原始触发源的 reason/source，例如 `tabUpdated`、`popup_open`、`periodic_checkpoint`。前台边界不做稳定窗口延迟，不改写 reason。recovery 容错写入的 segment 会使用 `recovery_estimated_half_checkpoint` 标明它不是正常计时边界。`settlementReason` 仍表示账务口径；`description` 是本地诊断字段，不参与 segment ID 幂等生成。

Mode 切换不是普通配置写入，而是系统级账务边界。手动与自动 mode 切换必须先把 `mode_boundary` intent 写入本地 `mode_boundary_intents_v1`，然后由 dispatcher 按正常计时信号链路消费；mode 切换入口只等待 intent 可靠入队，不等待 foreground/media 完整落账。intent 消费成功后移除，失败保留并由后续 bootstrap、alarm 或计时事件继续 drain。popup/admin 的读前 `await flush` 暂维持现状，登记为后续 read model 收敛遗留项。

前台 domain 语义收敛为三类，不再把 `candidateDomain` / `candidateKind` 作为计时落账模型的一等概念：
- `eventDomain`：由精确事件当次 URL/tab 解析出的 domain，用于 open 或 transition。
- `observedDomain`：由 `periodicCheckpoint` 主动查询当前 active tab/url 得到的采样 domain，只用于 checkpoint 对账。
- `session.domain`：已经确认开账的账务 domain，是 close 时结算旧 session 的唯一账务归属。

`observedDomain == session.domain` 只适用于 checkpoint 判断“当前采样仍匹配 open session，可以做正常补充落账”。普通 close 事件如果已经明确指向旧 session，不需要再用当前 active tab domain 覆盖或重新判定旧账归属。特殊页/本地文件/扩展页的伪域名规则属于 URL 解析能力，不再归入 candidate 管理机制。

普通前台 open/re-eval 事件必须做账务身份去重：当当前 open session 已经是同一个 `state + domain + tabId/windowId` 时，`tabUpdated`、`webNavigationCommitted`、`tabActivated`、`tabReplaced`、`windowFocusChanged`、`tabClosedSuccessor`、`idle_active_reopen` 这类 URL/focus 事实只更新诊断 trace，不得关闭并重开 session。这样可以保留真实 tab/domain/mode 边界，又避免同一 tab 同一 domain 被 `tabUpdated` 与 `webNavigationCommitted` 互相切碎。同 domain 但 `tabId` 明确不同，仍然是不同前台 tab 边界，必须正常落账。

当前策略优先保证账本完整性：只要 `endMs > startMs`，就写入 `usage_segments_v1`；明确的边界诊断容错允许 `endMs == startMs`。1 秒内切换网页也必须落账，允许 `durationSeconds = 0` 的 segment 保留精确 `startMs/endMs`、domain、mode、sourceState、settlementReason 和 `description`。是否在正式发布前引入短段合并、毫秒级 duration 字段或 UI 展示过滤，是 release blocker，不在当前落账完整性改造中提前处理。

URL 暂缺短段属于上述临时完整性策略的一部分：当 `tabActivated` 先到但 URL 尚不可用时，可以打开 `unknown-page.chrome-local`；后续 `tabUpdated` 带来真实 URL 后，关闭 unknown 段并打开真实 domain。当前不做事后回填、不合并相邻段，短 unknown 段被视为保留原始事件顺序的可接受现象。但该策略不是最终发布形态，正式发布前必须重新评估并决定：继续保留、相邻段合并、真实 URL 到达后回填、仅在 UI 隐藏/折叠，或引入毫秒级/诊断层分离。

边界事实也属于账本完整性的一部分：事件驱动 open 到来但旧 session 尚未关闭时，必须先关闭旧 session 并写入 segment，即使 `endMs == startMs`；事件驱动 close 到来但没有 open session 时，写入 `event_close_without_open` 的 0ms diagnostic segment；事件驱动 close 到来且关闭时观测到的 domain 与 `session.domain` 不一致时，写入旧 `session.domain` 的 `event_close_domain_mismatch_close` segment，并额外写入观测 domain 的 `event_close_domain_mismatch_observed` 0ms diagnostic segment。这三类不是正常主计时，也不是用户动作补充落账，而是诊断容错：用于保留“收到的事件与当前 session 状态不一致”的异常事实。0ms segment 不增加 `activeSeconds/backgroundMediaSeconds/pipSeconds`，但会增加 segment 账本和 diagnostic 可见性。

#### 3.1.2 事件来源完备矩阵

每个事件来源必须被判定为：`主计时`、`补充计时`、`容错`、`诊断容错`、`维护不计时`、`辅助重评估` 或 `未接入可选补强`。未列入主计时/补充计时/容错/诊断容错的来源不得直接写 `usage_segments_v1`。

实现结构要求：Chrome 原始事件可以被多个计时消费者共享，但账本必须分轨。`background.js` 只负责 listener wiring、dispatcher 调用和 alarm 调度；foreground 计时只能写 `session_v1` / `usage_segments_v1` / `daily_usage_stats_v1` / `hourly_usage_stats_v1`，media 计时只能写 `media_frame_facts_v1` / `media_facts_v1` / `media_sessions_v2` / `media_segments_v1` / `daily_media_stats_v1` / `hourly_media_stats_v1`。同一个 `periodicCheckpoint` alarm 可以触发 foreground 与 media 两套 checkpoint，但两套执行必须独立 try/catch、独立 trace，任何一侧失败不得阻断另一侧。

当前代码分层：

| 模块 | 职责 | 不允许做什么 |
|---|---|---|
| `background.js` | 注册 Chrome listeners、调用 `dispatchTimingSignal()`、触发 `runTimingCheckpoints()`、保留 debug/test-only handlers | 不直接执行 foreground transition；不直接写媒体账本 |
| `core/timing-dispatcher.js` | 接收归一化 signal，drain mode boundary intent，先给 media 观察事实，再把非 media-only signal 交给 foreground | 不直接写 usage/media segment；除 mode intent queue 外不写 storage |
| `core/mode-boundary-intents.js` | 持久化并 drain `mode_boundary` intent，保证 mode boundary 不因裸异步调用丢失 | 不直接写 usage/media segment；只负责可靠队列 |
| `core/foreground-timing.js` | 前台网页状态解析、legacy foreground media compensation、调用 `transitionStateAt()` 写 `usage_segments_v1` | 不调用 `applyMediaFacts()` / `closeMediaForTab()`；不写 `media_segments_v1` |
| `core/media-timing.js` | 媒体事实写入、tab 生命周期关闭、已知媒体 tab 重分类、调用 `runtime/media-session.js` | 不调用 `transitionStateAt()`；不写 `usage_segments_v1` |
| `core/checkpoint-scheduler.js` | 将同一个 `periodicCheckpoint` 分别调度到 foreground checkpoint 与 media checkpoint，并分别 trace | 不把一侧失败传播为另一侧失败 |

#### Inbound audit log

落账入口审计日志写入现有 `__timingTrace` ring buffer，只用于本地诊断，不参与落账、聚合、去重、配额或云同步。它记录的是“落账模块收到的归一化消息”，不是 Chrome API 原始事件全集。

审计入口只允许放在模块边界：`dispatchTimingSignal()` 记录普通 foreground/media/debug timing signal；`processModeBoundarySignal()` 记录被 dispatcher 消费的 `mode_boundary` intent；`runTimingCheckpoints()` 记录一次 checkpoint alarm inbound，并关联 foreground/media runner 结果；`flushOpenSessionToStats()` 记录 `popup_open`、`ui_flush`、`FLUSH_TIME` 等读前/动作补充落账入口；`recover()` 只记录 lifecycle recovery inbound。`core/signal.js` 的 Chrome listener 层不得写 inbound audit，foreground/media consumer 内部也不得重复写“收到消息”。

审计 action 固定为 `timing_inbound_received`、`timing_inbound_routed`、`timing_inbound_skipped`。每个 inbound 生成 `auditId`，后续 result trace 尽量带同一个 `auditId`，用于排查“收到没收到、何时收到、来源是什么、分发到哪条链路、是否被跳过”。记录字段限定为 `type/_reason/source/tabId/windowId/domain/url/mediaSourceTabId/mediaFrameId/isPiP/idleState/isFocused/timestamp/incognito/error`，URL 仍走既有 persistence sanitize，不新增隐私面。

遗留边界：媒体事实的目标形态是只更新媒体账本，网页账本与媒体账本的综合分析只发生在读取展示层。但当前代码仍保留 legacy `foregroundMediaActive` compensation：foreground timing 在 idle/focus/checkpoint 等关闭旧 open foreground session 的路径，会调用 `queryForegroundMediaForOpenSession(sessionLike, reason)` 只查询旧 session 的 `tabId`，用于决定是否暂缓关闭。该 helper 先使用 Chrome 原生 `tab.audible === true` 作为 positive fast path；未命中时再 fallback 到 `media_facts_v1[session.tabId]`，覆盖静音媒体和漏事件场景。它不得用于 checkpoint estimated open 或新开 foreground 账。该路径已经标记为正式发布前需要处理的 release item；本轮只收敛查询语义，不删除。

| 类型 | 事件 / 来源 | 当前接入状态 | 处理判定 | 开账 | 落账 | 账务 reason / 操作 | 处理方案 |
|---|---|---:|---|---:|---:|---|---|
| Chrome tab | `chrome.tabs.onActivated` | 已接入 | 主计时 + 媒体重分类 | 是 | 是 | `transition_complete`; `description` 使用 `tabActivated` | dispatcher 分轨：foreground 查询 active tab URL 后进入 `foreground-timing`；media 只重分类 old/new 中已有 media fact 或 open media session 的 tab |
| Chrome tab | `chrome.tabs.onUpdated` | 已接入 | 主计时 | 是 | 是 | `transition_complete`; `description` 使用 `tabUpdated` | 处理当前 tab URL/domain 变化，豁免页只停旧段，其他特殊页仍按伪域名计时 |
| Chrome tab | `chrome.tabs.onRemoved` | 已接入 | 主计时偏落账 + 媒体关闭 | 可能 | 是 | `tab_close` / successor reason | foreground 关闭被移除 tab 对应 session；media 关闭该 tab 的已知媒体 session；若存在 successor active tab，后续重评估可开新账 |
| Chrome navigation | `chrome.webNavigation.onCommitted` | 已接入 | 辅助重评估 | 可能 | 可能 | 汇入 transition / redirect check | 不作为独立账务事实源；用于导航提交后的拦截检查和前台状态重评估 |
| Chrome window | `chrome.windows.onFocusChanged` | 已接入 | 主计时 | 是 | 是 | `transition_complete` / inactive close; `description` 使用 `windowFocusChanged` | Chrome 聚焦时按 active tab 开账；Chrome 失焦时关闭 foreground session |
| Chrome window | 最小化事件及已开段窗口状态核验 | 已接入 | 只停同一窗口的 ACTIVE | 否 | 是 | windowMinimized / windowMinimizedCheck | 每秒只检查已开段的窗口，确认最小化后按观察时刻结算，迟到结果不得关闭新段 |
| Chrome window | synthetic focus polling / `windowFocusPolled` | 禁用 | 不计时 | 否 | 否 | 无 | 聚焦轮询不是 Chrome 原始边界事件；不得进入 foreground 开合，漏判由 `periodicCheckpoint` 采样修复 |
| Chrome idle | `chrome.idle.onStateChanged` | 已接入 | 主计时边界提示 | 是 | 是 | `idle_inactive_close` / active reopen reason | 只处理 active/idle/locked 边界；不作为持续确认机制 |
| Runtime message | `MEDIA_STATE` | 已接入 | 主计时（本地媒体账本） + PiP policy | 是 | 是 | media boundary / `periodic_checkpoint` / `pip_forbidden_cleanup` | content script 上报媒体/PiP 状态，经 `timing-dispatcher` → `media-timing` → `runtime/media-session.js` 写本地媒体账本；`isPiP=true` 先记录事实再触发全局退出 PiP；media-only signal 不进入 foreground consumer |
| Runtime message | popup `GET_STATS source=popup` | 已接入 | 补充计时 | 是 | 是 | `popup_open` / `popup_open_reopen` | 用户打开 popup 时关闭当前 counted session 并立即重开，保证 popup 统计可见当前段 |
| Runtime message | `REQUEST_MODE_CHANGE`（legacy alias: `SWITCH_TO_STUDY` / `SWITCH_TO_REST` / `SWITCH_TO_COMPOSITE`） | 已接入 | 补充计时（模式边界） | 是 | 是 | `mode_effective_boundary` / `mode_effective_boundary_reopen` | `product/mode-service.js` 提交 `guardian_session.currentMode/currentModeStartedAtMs`，维护 `restExitGraceUntilMs`，并写入 `mode_boundary_intents_v1` 后返回；dispatcher 后续切 foreground 与所有 open media sessions |
| Runtime message | `FLUSH_TIME` / 非 popup `GET_STATS` / `GET_STATS_RANGE` | 已接入 | 查询/有限补充 | 可能 | 可能 | `ui_flush` | 不允许直接切碎前台 ACTIVE；仅用于非前台或受限路径刷新 |
| Runtime message | `CONTENT_SCRIPT_READY` | 已接入 | 维护不计时 | 否 | 否 | 无 | 只用于 transient notice 重发，不产生计时事实 |
| Runtime message | `TITLE_CHANGE` | 已接入 | 维护不计时 | 否 | 否 | 无 | 页面标题信息，不产生计时事实 |
| Config / sync action | monitoring off / cloud disables monitoring | 已接入 | 补充计时（配置动作） | 否 | 是 | `monitoring_off` | 用户或云端配置动作触发补充落账；关闭当前 open session，不重开 |
| Alarm | `periodicCheckpoint` foreground runner | 已接入 | 补充计时 + 采样对账 | 是 | 是 | `periodic_checkpoint` / `checkpoint_estimated_close` / `checkpoint_estimated_open` | `checkpoint-scheduler` 调用 foreground checkpoint；正常匹配写 checkpoint；open/closed 与当前采样不一致时半 interval 估算修复 |
| Alarm | `periodicCheckpoint` media runner | 已接入 | 补充计时（本地媒体账本） | 是 | 是 | `periodic_checkpoint` | `checkpoint-scheduler` 调用 media checkpoint；只切当前 open media sessions，写本地 `media_segments_v1` / `daily_media_stats_v1` / `hourly_media_stats_v1`，不影响云端 usage schema |
| Alarm | `quota_check` | 已接入 | 补充模式边界触发 | 可能 | 可能 | `mode_effective_boundary` / quota reason | 1 分钟本地配额到期入口：`quota_check -> EVALUATE_QUOTA_STATE -> handleModeEvent -> executeModeDecision -> current active tab ACCESS_OBSERVED recheck`。它不直接写 `usage_segments_v1`，不扫全量 tabs，不直接 redirect；若触发 mode change，会通过 `mode-service` 产生 `mode_boundary`，由 foreground/media 账本各自切分 open sessions |
| Alarm | `cloudSync` | 已接入 | 维护不计时 | 否 | 否 | 无 | 云同步，不改变本地计时事实 |
| Alarm | `cloudHeartbeat` | 已接入 | 维护不计时 | 否 | 否 | 无 | 云端在线心跳，不证明 session 存活 |
| Alarm | `daily_cleanup` | 已接入 | 维护不计时 | 否 | 否 | 无 | 清理旧数据/日常维护，不产生计时事实 |
| Runtime lifecycle | `chrome.runtime.onStartup` | 已接入 | 容错 | 否 | 估算 | `recovery_estimated_close` | Chrome 启动 lifecycle boundary；只处理残存 open session |
| Runtime lifecycle | `chrome.runtime.onInstalled` | 已接入 | 容错 | 否 | 估算 | `recovery_estimated_close` | install/update/unpacked reload/`runtime.reload()` 后处理残存 open session |
| Runtime lifecycle | background module-load / ordinary SW wake | 已接入 | 维护不计时 | 否 | 否 | 无 | 只注册 listeners、ensure alarms、初始化基础状态；不执行 recovery，不写账 |
| Chrome tab | `chrome.tabs.onCreated` | 未接入 | 确认暂不实现 / 明确不计时 | 否 | 否 | 无 | 创建 tab 不代表前台使用；等待 activated/updated/focus 事件 |
| Chrome tab | `chrome.tabs.onReplaced` | 已接入 | 辅助重评估 + 媒体迁移 | 可能 | 可能 | 汇入 transition / media reclassify | prerender/discard replacement 可能改变 tabId；foreground 对 active/focused added tab re-eval；media 只有 removed tab 已有 fact/session 时才关闭 removed 并按 added 当前事实重开 |
| Chrome tab | `chrome.tabs.onDetached` / `chrome.tabs.onAttached` | 未接入 | 确认暂不实现 | 否 | 否 | 无 | tab 跨窗口移动通常由 focus/activated 覆盖；当前不接入，未来若接入也只能作为 re-eval 辅助 |
| Chrome window | `chrome.windows.onCreated` | 未接入 | 确认暂不实现 / 明确不计时 | 否 | 否 | 无 | 新窗口不代表 active tab 已可计时 |
| Chrome window | `chrome.windows.onBoundsChanged` / 窗口状态变化及已开媒体段每秒核验 | 已接入 | 媒体重分类 | 否 | 可能 | media reclassify / media_window_check | 最小化或恢复时沿用原分类，后台播放可继续。补查仅限原窗口活动标签正在计时且证据有效的非 PiP 媒体，不刷新播放证据，不创建新对象，不开网页账。 |
| Chrome window | `chrome.windows.onRemoved` | 待实现 | 已确认补强：辅助关闭/重评估 | 否 | 可能 | inactive / close | 如果 removed window 是当前 session windowId，触发 foreground re-eval；若已无 focused Chrome window/active tab，则关闭 foreground session |
| Chrome navigation | `chrome.webNavigation.onHistoryStateUpdated` | 待实现 | 已确认补强：辅助重评估 | 可能 | 可能 | 汇入 transition | 仅 main frame 且 tab 是 active/focused 时触发 re-eval；不直接写账 |
| Chrome navigation | `chrome.webNavigation.onCompleted` | 未接入 | 确认暂不实现 / 明确不计时 | 否 | 否 | 无 | 完成事件太晚且噪声大；当前以 committed/updated/focus 为准 |
| Runtime lifecycle | `chrome.runtime.onSuspend` / `onSuspendCanceled` | 未接入 | 确认暂不实现 / 明确不计时 | 否 | 否 | 无 | MV3 suspend 不适合做 async 落账；最多未来记录诊断 |
| Runtime external | `chrome.runtime.onMessageExternal` | 未接入 | 明确不计时 | 否 | 否 | 无 | 当前不开放外部计时 API |
| Storage | `chrome.storage.onChanged` | 待实现 | 已确认补强：配置动作边界 | 可能 | 可能 | `monitoring_off` / `mode_effective_boundary` | 只监听明确关键配置：monitoring disabled → `monitoring_off`；mode effective change → mode boundary。不得把任意 storage 变化当作计时事件 |

设计约束：
- `主计时` 来源提供正常精确边界；如果关闭和打开同时发生，必须在同一 serialized session commit 中完成。
- `补充计时` 来源只能来自明确用户动作、配置动作、mode boundary 或 alarm checkpoint；estimated reason 必须标识为估算。
- `容错` 来源只处理 lifecycle 残留或 checkpoint 采样不一致，不得参与普通运行期间持续计时。
- `诊断容错` 只记录事件与当前 session 状态不一致的异常事实，例如 close without open、close observed domain mismatch；通常允许 0ms segment，但不得被当成正常使用时长来源。
- `维护不计时` 来源不得直接写 `usage_segments_v1`，也不得更新 session open/close 边界。
- `待实现` 来源已经确认需要补强，但实现前仍不得被视为已接入能力；落地时必须保持“re-eval 辅助，不直接写账”的边界。
- `确认暂不实现` 来源不得在本轮接入；未来若重新评估，必须先修改本表判定，再实现。

已确认待实现补强项：
- `windows.onRemoved`：当前 session window 关闭后 re-eval/关闭。
- `webNavigation.onHistoryStateUpdated`：active/focused main frame re-eval。
- `storage.onChanged`：仅针对 monitoring/mode 关键配置，作为明确产品动作补强。

已确认暂不实现项：
- `tabs.onCreated`
- `tabs.onDetached` / `tabs.onAttached`
- `windows.onCreated`
- `webNavigation.onCompleted`
- `runtime.onSuspend` / `runtime.onSuspendCanceled`
- `runtime.onMessageExternal`

#### 3.1.3 Tab 身份与替换边界

`tabId` 是 Chrome 当前 browser session 内可靠的 tab 标识：同一运行会话内跨窗口唯一，适合做 foreground session、media source、pending UI action 的运行期对象引用。但它不是持久身份，不能跨 Chrome 重启、session restore 或 lifecycle recovery 作为账务主键；持久账本仍以 `domain + start/end + sourceState + settlementReason` 表达事实。

`tabs.onReplaced` 是 `tabId` 语义里必须单独处理的边界：prerender、instant、discard restore 等场景可能让用户可见的 tab 事实从 removed tabId 切到 added tabId。当前处理口径：
- `core/signal.js` 监听 `chrome.tabs.onReplaced`，只在 added tab 是 active tab 时读取 URL/domain/focus 并发出 `tabReplaced` re-eval signal。
- `background.js` wiring 层只维护运行期引用：如果 `lastActiveTabId` 被替换，取消旧 tab pending 状态，把引用切到 added tabId，并把 signal 交给 dispatcher。
- foreground 链路中的 `tabReplaced` 不直接写账；它只进入现有前台 open/close 状态机，由 `transitionStateAt()` 决定是否关闭旧 session、打开新 session 或写 0ms 边界事实。
- media 链路中的 `tabReplaced` 只迁移已知媒体对象：removed tab 没有 media fact/open media session 时 no-op；存在时关闭 removed tab session，并按 added tab 当前事实重开对应媒体 session。

#### 3.1.4 前台计时口径

- “只要在使用 Chrome 就要计时”的前台定义是：Chrome 有聚焦窗口、存在 active tab、系统 idle 状态不是 idle/locked。
- 当前仍保留 legacy 媒体网页补偿：仅在旧 open foreground session 因 idle/focus/checkpoint 可能被关闭前，按 `session.tabId` 查询 `tab.audible` 或 `media_facts_v1[session.tabId]`，判断是否暂缓关闭普通网页 `ACTIVE`。它不得用于新开或补开普通网页账。目标形态是移除该补偿，让媒体只进入本地媒体账本；但本轮只收敛查询入口，不删除。
- HTTP/HTTPS 记录归一化后的**精确 hostname**。`www.example.com`、`m.example.com`、`sub.example.com` 分别落账和聚合，不自动合并到 `example.com`。
- 父域覆盖子域只用于规则匹配（study/composite/restricted/unsafe）和配额/拦截判断，不改变账本 `domain` key。
- 当前 v1 若需要“主站”视图，应在读取/展示层增加 `siteGroup` 聚合，不改写原始 domain 粒度。D-045 已确认下一阶段会引入 managedTarget 快照和 target 聚合；该升级不是当前 domain schema 的隐式行为，必须作为独立里程碑实施。
- 本扩展自身页面（按 runtime.id 判断）、chrome://extensions 和 chrome://settings 含下级路径豁免网页计费，进入即停，返回真实网页再开，检查点不得补开豁免页。URL 解析仍映射为安全伪域名，其他特殊页维持计时。`chrome-extension:` → `extension-page.chrome-local`，`chrome://extensions` → `chrome-extensions.chrome-local`，`chrome://settings` → `chrome-settings.chrome-local`，其他 `chrome://` → `chrome-page.chrome-local`，`file:` → `local-file.chrome-local`，`about:` → `about-page.chrome-local`，`data:`/`blob:` → `embedded-page.chrome-local`。
- 不记录本地文件路径、扩展 ID、完整内部 URL 查询参数。

#### 3.1.5 媒体原始事实来源

`MEDIA_STATE` 不是原始事实；它是 content script / Chrome tab 事实归一化后的 runtime signal。媒体计时设计必须先区分原始事实来源，再写入 frame-level facts 并派生 tab-level media fact。目标形态是它不得影响 foreground ACTIVE；当前仍有 legacy foreground compensation 查询路径，已标记为待处理。

| 来源 | 原始事件 / 查询 | 当前状态 | 可证明 | 不可证明 |
|---|---|---:|---|---|
| DOM media element | `video/audio` 的 `play` / `pause` / `ended` | 已接入 | 页面 media element 播放状态变化 | 不保证有声音；单个元素停止不代表页面无其他媒体 |
| DOM media element polling | content script 单一 1s 采样循环扫描 `video,audio`：`!paused && !ended && readyState > 2`，并对 video 做可见性、尺寸、视口过滤 | 已接入 | 当前页面存在可见播放中的 media element；静音媒体也可被观察到 | 不保证 audible；隐藏、零尺寸、视口外 video 不作为前台视频证据；状态变化最多约 1s 延迟，长期播放只每 30s 低频重申事实 |
| Picture-in-Picture API | `enterpictureinpicture` / `leavepictureinpicture` / `document.pictureInPictureElement` | 已接入 | 当前 document 标准 PiP 状态 | 不覆盖所有浏览器/站点私有浮窗实现 |
| Web Audio API | `AudioContext.statechange`、构造后读取 `ctx.state` | 已接入 | WebAudio context 处于 running | 只能覆盖 patch 后可见的 context；不区分具体音源 |
| Content script message | `MEDIA_STATE { playing, isPiP, mediaKind, audible, visibleMediaCount, source }` + `sender.tab.id/url/windowId/frameId` | 已接入 | 将页面事实绑定到 `tabId + frameId`，并记录 `dom_media_event` / `dom_media_poll` / `web_audio` / `pip_api` 来源 | `playing` 不是 audible；content snapshot 不携带 URL/title/text |
| Chrome tab API | `chrome.tabs.get(tabId).audible` | 已接入 | Chrome 原生判断 tab 近期产生声音 | 不能证明静音视频播放；不区分 audio/video |
| Chrome tab API | `tabs.onUpdated` 的 `changeInfo.audible` / `tab.audible` | 已接入 | tab audible 状态变化，可覆盖非 active tab 音频事实 | 不是完整媒体生命周期事件 |
| Chrome tab API | `tab.mutedInfo` | 已接入 | tab 是否被静音，用于区分 audible 事实 | 静音不等于未播放 |
| Navigation / tab close | `tabs.onUpdated` URL/loading、`tabs.onRemoved` | 已接入 | 来源页面消失或导航，应关闭旧媒体 session | 不是媒体停止事件 |

当前 PiP policy：
- 当前版本将 PiP 定义为管控漏洞，不作为受支持使用方式。policy 固定为 `disallow_all`。
- PiP cleanup ownership 收敛在 `core/media-timing.js` / `core/pip-policy.js`。Mode/product 层只能产生 mode boundary 和 UI side effects；不得检测 PiP、关闭 PiP、扫描 media sessions 或记录 PiP cleanup 结果。
- 任何 `isPiP === true` 都必须触发共享 `EXIT_PIP` cleanup；不按 mode、域名、Chrome 是否最小化区分。
- 媒体账本仍保留真实 PiP 事实和清理窗口。`pip` segment 的语义是“检测到的禁用 PiP 事实 / cleanup window”，不是受支持的使用模式。
- cleanup 成功或页面确认已无 PiP 后，open `pip` media session 使用 `settlementReason = pip_forbidden_cleanup` 关闭，清理该 tab 的 PiP frame fact，并按剩余非 PiP media fact 重分类。
- 前台页面实际退出 PiP 时，content script 显示专用、明确、非阻断的 PiP policy notice：`TimeOnChrome 当前禁止 PiP 播放，后续版本会陆续放开。` 该提示是用户反馈，不改变媒体事实、segment、checkpoint 或 mode boundary 语义。
- cleanup 失败时不得伪造关闭：保留 open `pip` session，写入 `pip_forbidden_cleanup_failed` trace/diagnostic；后续 `media checkpoint` 会继续重试 cleanup，并在失败时按事实继续 checkpoint。
- 正式发布前必须重新设计“是否允许学习/综合网站 PiP、如何计入统计/配额/云端/家长端展示”。未完成前不得以半支持 PiP 状态发布。

当前归因约束：
- 媒体计时已经从 foreground `usage_segments_v1` 解耦，使用独立媒体账本：`media_frame_facts_v1`、`media_facts_v1`、`media_sessions_v2`、`media_segments_v1`、`daily_media_stats_v1`、`hourly_media_stats_v1`。
- `dom_media_poll` 是注入脚本的页面采样事实，不是 Chrome 原生事件；30 秒重申只用于补足静音媒体/漏事件场景，不代表每 30 秒落账。
- `media_frame_facts_v1` 保存 `tabId + frameId` 的页面媒体事实；`media_facts_v1` 是按 tab 派生出来的聚合事实，不再被最后一个 frame message 覆盖。
- tab 聚合规则：PiP 优先；任一 frame 可见 video 播放则 tab 为 video；否则任一 frame audio/WebAudio/audible 则 tab 为 audio；只有同 tab 所有 frame 都停止时才关闭 tab media session。
- 媒体分类优先级：PiP > video > audio；同一 tab 同时 video + audio 只计 video。
- `foregroundAudio` / `foregroundVideo` 定义为：source tab 是某个未最小化 Chrome window 的 active tab；不要求 Chrome window focused。`foregroundVideo` 还要求 DOM video 可见或 PiP/Chrome audible 等更强证据；不得把隐藏、零尺寸、静音自动播放 video 单独作为前台视频强证据。
- `backgroundAudio` / `backgroundVideo` 定义为：播放源不是上述 foreground media，或所在窗口已最小化。
- PiP 计为 `pip`，独立于 foreground/background media，但当前 policy 是全局禁止；`pip` 只表示被检测到且正在清理/清理失败的禁用事实。
- `tabs.onActivated`、`tabs.onReplaced`、window minimized/restored 只允许对已知媒体 tab 做关闭、迁移或 foreground/background 重分类；没有既有 media fact 或 open media session 时不得凭空开媒体账。
- 媒体细分时长写入独立媒体账本，不写入 foreground `usage_segments_v1`，也不进入 `buildUsageSegmentsUploadPayload()`。当前 legacy compensation 仍可能影响 foreground `ACTIVE` 开合；该行为只作为待移除遗留路径保留。
- 云端同步边界：媒体账本已有独立 outbox、上传函数和 Worker endpoints（`/device/media-segments/v1`、`/device/media-stats/v1`），但它仍不混入普通 `usage_segments_v1` / `stats_v1` 协议。Pages/Admin 使用分析以独立 `媒体使用` Tab 展示聚合媒体统计；popup 是否展示媒体统计、媒体是否进入配额口径，仍是发布前需要确认的产品项。

#### 3.1.6 周期性 Checkpoint（补充计时落账与采样对账）

`periodicCheckpoint` 是补充计时落账机制：它不替代 tab/window/idle/popup/mode 等精确边界事件，但在普通运行期间定期主动采样当前 Chrome 前台事实，补充生成稳定的 durable segment，并发现 `session_v1` 与当前采样不一致的异常残留。

- 终端后台新增 `periodicCheckpoint` alarm，间隔 3 分钟。
- 每次触发时必须主动确认当前 Chrome 使用事实：普通网页优先要求 idle 为 active、存在 active tab、Chrome window focused、`observedDomain` 可解析。legacy foreground checkpoint 只允许在关闭旧 open foreground session 前按 `session.tabId` 查询已知媒体事实，判断是否暂缓关闭旧账；不得查询 observed active tab 的媒体事实，也不得用媒体事实 estimated open / 补开新 foreground session。该查询是已标记的遗留行为。media checkpoint 由独立 runner 只切 open media sessions。
- Checkpoint 对账矩阵：

| `session_v1` | 当前采样 | 性质 | 动作 |
|---|---|---|---|
| open counted session | Active 且 `observedDomain == session.domain` | 正常补充计时落账 | close 到 checkpoint boundary，写 `periodic_checkpoint`，从同一 state/domain 重开 |
| open counted session | Idle / 无 focused tab / Active 但 `observedDomain != session.domain` | 容错关闭 | close 到 `session.startTime + min(now - session.startTime, CHECKPOINT_INTERVAL_MS / 2)`，写 `checkpoint_estimated_close`，清空旧 session；若当前采样是新的 Active，可同时按估算开账打开新 session |
| session closed | Idle / 不可计时 | 正常空账确认 | no-op，不写 segment |
| session closed | Active | 容错开账 | 以 `now - CHECKPOINT_INTERVAL_MS / 2` 打开 estimated session，`startReason = checkpoint_estimated_open`，不立即写 segment，等待后续正常边界或 checkpoint 结算 |

- `checkpoint_estimated_close` / `checkpoint_estimated_open` 都是 timer-source 容错修复，不代表精确用户边界；估算窗口最多半个 checkpoint interval，避免长时间残留产生大段虚假时长。
- `heartbeat` 不再作为计时机制；若保留维护 tick，也只能作为 maintenance，不得更新计时边界或证明 session 存活。
- `ui_flush` 的 30 秒 guard 仅作用于 `reason === ui_flush`，不影响 `periodic_checkpoint`、tab switch、mode switch、tab close、monitoring off、recovery 等非 `ui_flush` 结算路径。

#### 3.1.6.1 Checkpoint health 与 ledger gap 诊断

`periodicCheckpoint` 是唯一系统级计时兜底入口；Popup、Admin、统计读取和访问控制不得另行补账。每次 checkpoint 结束后，`checkpoint-scheduler` 写入 `timing_checkpoint_health_v1`，记录本轮 `auditId`、foreground/media 结果、open session 与 durable segment 的前后计数、mode boundary pending/failed 数，以及 ledger gap 状态。

Ledger gap detector 只做诊断，不补写历史。它基于 TimeOnChrome 自身观测事实判断：

- foreground：监控开启、Chrome 处于 active 使用状态、存在 eligible http(s) active tab，但 checkpoint 后没有 open foreground session，也没有新增 `usage_segments_v1`。
- media：观测到 media fact、audible tab 或已知 media session，但 checkpoint 后没有 media session，也没有新增 `media_segments_v1`。

第一次命中记录 `ledger_gap_suspected` warning；连续 checkpoint 窗口仍成立时记录 `ledger_gap_confirmed` error。该机制不读取 Chrome History API，不增加权限，也不根据日志或历史反推补写 segment。

`client_logs_v1` 只保存长期异常摘要；`__timingTrace` 保存短期高频过程 trace。正常过程可写 trace，只有 checkpoint 失败、storage read-back 失败、ledger gap、mode boundary 未消费等需要长期排查的情况进入 client log。

#### 3.1.7 Recovery 生命周期容错边界

Recovery 是容错机制，不是正常计时落账机制。它只处理扩展生命周期边界之后遗留在存储里的 open session，用于避免异常中断后残留状态无限期保留；普通运行期间的计时事实由事件边界、popup 边界、mode 边界和 `periodicCheckpoint` 主动确认提供。

- MV3 Service Worker 是事件响应入口，不是常驻后台进程。普通 module-load、message/alarm/tab/window/idle 唤醒不代表异常恢复，不执行 `recover()`。
- `recover()` 只在 extension lifecycle boundary 执行：`chrome.runtime.onStartup` 与 `chrome.runtime.onInstalled`（install、update、unpacked reload、`chrome.runtime.reload()`）。
- recovery 发现残存 open counted session 时，使用最小估算窗口：`estimateMs = PERIODIC_CHECKPOINT_MIN_INTERVAL_MS / 2`，`closeAt = min(now, session.startTime + estimateMs)`。
- recovery 不按 `Date.now()` 全额补账，不按 `lastHeartbeat` 补账；`lastHeartbeat` 只作为旧数据兼容字段保留。
- recovery 估算落账使用 `settlementReason = recovery_estimated_close`，`description.end.reason = recovery_estimated_half_checkpoint`，`description.end.source = recovery`。只有非正向时间跨度或非 counted session 才只清空 open session；小于 1 秒的正向跨度仍保留为 sub-second segment。
- recovery 输出的 segment 必须在分析时视为 estimated/fallback 数据；它可以减少漏计和清理残留，但不能证明 lifecycle boundary 之前整段 session 都真实持续存在。

### 3.2 存储交互

```
session_v1 ──(state close)──→ usage_segments_v1 ──→ daily_usage_stats_v1
                                    │                        │
                                    │                        ├──→ stats_sync_outbox_v1 → Cloud stats_v1
                                    │                        │
                                    ├──────────────→ hourly_usage_stats_v1
                                    │                        │
                                    │                        └──→ hourly_stats_sync_outbox_v1 → Cloud hourly_stats_v1
                                    │
                                    └──→ segment_sync_outbox_v1 → Cloud usage_segments_v1
```

- `uploadSessionUpload()` 从 `segment_sync_outbox_v1` 读取，上传到云端
- `uploadStats()` 从 `stats_sync_outbox_v1` 读取，上传到云端（或可以从云端 segments 重建以进行对账）
- `uploadHourlyStats()` 从 `hourly_stats_sync_outbox_v1` 读取，上传到云端；小时聚合不替代每日聚合
- `event_log_v1` 不再直接用于上传或聚合

### 3.3 独立媒体账本

媒体账本是独立事实账本，和普通前台 `usage_segments_v1` 上传协议解耦：

| Key | 粒度 | 用途 |
|---|---|---|
| `media_frame_facts_v1` | `tabId + frameId` | 保存 content frame / tab native source 的最近一次媒体事实，避免同 tab 多 frame stopped/playing 互相覆盖 |
| `media_facts_v1` | `tabId` | 从同 tab 所有 frame facts 派生的 tab 级媒体事实：domain/windowId/playing/mediaKind/isPiP/audible/muted/isActiveTab/windowState/source/lastObservedAt |
| `media_sessions_v2` | `tabId + mediaClass` | 保存当前打开的媒体 session，支持多个 tab 并行 |
| `media_segments_v1` | segment id | 保存本地媒体逐段账本：start/end/domain/tabId/windowId/mediaClass/mediaKind/visibility/mode/reason/description |
| `daily_media_stats_v1` | date + domain + mediaClass + mode | 从 `media_segments_v1` 增量聚合本地媒体秒数 |
| `hourly_media_stats_v1` | hourKey + domain + mediaClass + mode | 从 `media_segments_v1` 增量聚合本地媒体小时秒数 |

`mediaClass` 取值为 `foregroundAudio`、`backgroundAudio`、`foregroundVideo`、`backgroundVideo`、`pip`。媒体 checkpoint 每 3 分钟只处理当前 open media session。对于 open `pip` session，checkpoint 必须先按全局 PiP policy 重试 cleanup；cleanup 成功则关闭本地 `pip` session，不再进入普通 checkpoint 重开。cleanup 失败时，仍按真实媒体事实继续确认和 checkpoint，避免丢失禁用 PiP 仍在播放的事实。非 PiP session 必须先用该 session 的 `tabId` 精确确认当前媒体事实仍成立；确认成功才写 `periodic_checkpoint` 并重开。`lastObservedAt` 只代表真实媒体事实来源，checkpoint 不能把它刷新为当前时间。媒体 segment 写入前必须按同一 profile/device/date/domain/tab/window/mediaClass/mode 检查时间区间重叠，防止 estimated close 与 periodic checkpoint 以不同 id 重复累计。

云端媒体 segment mirror 使用独立 `/device/media-segments/v1` 协议。当前 `buildMediaSegmentsUploadPayload()` 会上传 `description`；D1 `media_segments_v1` 以 `description_json` 保存并在 Pages 媒体落账明细中显示 Open/Close 备注。媒体 segment 的 `profile_id/device_id` 仍由 device token 归属决定，payload 中的 identity 不作为写入归属依据。

如果 checkpoint 无法确认 open media session（tab 不存在、分类不匹配、domain/window/tab 不匹配，或 PiP 已不存在），则按半未确认窗口估算闭合：`closeAt = lastConfirmedAt + (now - lastConfirmedAt) / 2`，写入 `settlementReason = media_checkpoint_estimated_close`，`description.end.reason = media_checkpoint_estimated_half_interval_close`，并删除 open session，不重开。tab close/navigation/分类变化仍会关闭旧 media session 并写本地 segment。

Mode boundary 是系统级账务边界。Mode/product 层只入队 boundary intent；media timing 在消费该 intent 时执行 PiP policy。由于当前 PiP policy 为全局禁止，任何 media mode-boundary 消费发现 open `pip` session 时都必须先尝试共享 cleanup；cleanup 成功后用 `pip_forbidden_cleanup` 关闭 `pip` session，不以 `mode_effective_boundary_reopen` 重开 PiP；cleanup 失败时保留事实并按 mode boundary 切片，表示禁用 PiP 仍在持续。页面内仍有非 PiP 视频/音频事实时，可按新 mode 重分类为普通 foreground/background media。

该账本不进入 `segment_sync_outbox_v1` 或 `stats_sync_outbox_v1`，不会被 `buildUsageSegmentsUploadPayload()` 上传；它使用独立 `media_segment_sync_outbox_v1` / `media_stats_sync_outbox_v1` / `hourly_media_stats_sync_outbox_v1` 和 dedicated Worker endpoints。普通“使用分析”展示层必须把网页/前台使用和媒体使用作为两个并列账本视图处理：`网页使用` 只读 foreground/page target stats，`媒体使用` 只读 media stats/mediaClass，不把媒体秒数混入网页分类图表。正式发布前仍必须确认媒体细分是否进入配额和家长端长期口径。

---

## 4. `usage_segments_v1` Schema（局部）

### 4.1 存储键

```
usage_segments_v1 (chrome.storage.local)
```

键值结构是一个以 segment ID 为键的扁平映射：

```javascript
{
  "seg-20260506-a1b2c3d4": {
    "id": "seg-20260506-a1b2c3d4",
    "profileId": "e12a4ec6-f9b8-4a1a-8586-bdc4bb8ff653",
    "deviceId": "d7d4c3db-a759-4fcb-8d66-13c09a8e75cd",
    "date": "2026-05-06",
    "timezone": "Asia/Shanghai",
    "dayStartMs": 1777852800000,
    "dayEndMs":   1777939199999,
    "startMs": 1777860000000,
    "endMs":   1777861800000,
    "durationSeconds": 1800,
    "domain": "example.com",
    "channel": "active",
    "mode": "rest",
    "sourceState": "ACTIVE",
    "settlementReason": "transition_complete",
    "parentSegmentId": null,
    "partIndex": 1,
    "partCount": 1,
    "createdAt": 1777861800500,
    "uploadedAt": null
  }
}
```

### 4.2 字段定义

#### 标识字段

| 字段 | 类型 | 必须 | 描述 |
|------|------|------|------|
| `id` | string | ✅ | 唯一 segment ID，格式：`seg-{YYYYMMDD}-{8hex}` |
| `profileId` | string | ✅ | 该 segment 所属的 profile ID（uuid） |
| `deviceId` | string | ✅ | 产生该 segment 的设备 ID（uuid） |

#### 日期/时间字段

| 字段 | 类型 | 必须 | 描述 |
|------|------|------|------|
| `date` | string | ✅ | YYYY-MM-DD，本地日历日期 |
| `timezone` | string | ✅ | 设备/Profile 本地时区标识符 |
| `dayStartMs` | number | ✅ | 本地 00:00:00 的 epoch ms |
| `dayEndMs` | number | ✅ | 本地 23:59:59.999 的 epoch ms |
| `startMs` | number | ✅ | Segment 开始 epoch ms |
| `endMs` | number | ✅ | Segment 结束 epoch ms |
| `durationSeconds` | number | ✅ | 时长（秒）|

#### 用量字段

| 字段 | 类型 | 必须 | 描述 |
|------|------|------|------|
| `domain` | string | ✅ | 归一化域名 |
| `channel` | string | ✅ | `active` / `backgroundMedia` / `pip` |
| `mode` | string | ✅ | Runtime/product mode：`study` / `composite` / `rest` / `locked` / `paused`；`unknown` 只允许作为 ledger fallback，不是产品/runtime mode |
| `sourceState` | string | ✅ | 产生该 segment 的原始 STATE_WEIGHTS 状态（`ACTIVE` / `BACKGROUND_ACTIVE` / `PIP_ACTIVE`）|

#### ManagedTarget 快照字段（D-045，已实现第一阶段）

当前 `usage_segments_v1` 本地账本与云端上传 schema 包含开账时 managedTarget 快照字段：`managedTargetId`、`managedTargetType`、`managedTargetNamespace`、`managedTargetValue`、`managedTargetLabelAtTime`、`targetSourceAtTime`、`targetRuleId`、`targetMatchLevel`、`targetClassificationAtTime`、`quotaBucketAtTime`。

这些字段必须按 segment open / split 时的匹配结果固化，不得在读取统计时按当前规则回算。未命中显式 managedTarget 时不得保存完整 URL，只允许保留 `domain` fallback。

这些字段不参与 segment ID 生成，避免 target label、诊断字段或规则展示信息变化破坏幂等上传。

#### 结算元数据

| 字段 | 类型 | 必须 | 描述 |
|------|------|------|------|
| `settlementReason` | string | ✅ | 为什么关闭：`transition_complete` / `periodic_checkpoint` / `checkpoint_estimated_close` / `popup_open` / `cross_day_boundary` / `mode_switch` / `recovery_estimated_close` / `monitoring_disabled` |
| `parentSegmentId` | string｜null | ❌ | 如果该 segment 是较大 segment 的分割部分，则为父 segment 的 ID |
| `partIndex` | number | ✅ | 如果分割，则为 1-based 索引（用于对穿越午夜的 segments） |
| `partCount` | number | ✅ | 原始较大 segment 的总部分数 |
| `createdAt` | number | ✅ | Segment 创建 epoch ms |
| `uploadedAt` | number｜null | ❌ | Segment 上传到云端的 epoch ms（或 null） |

#### 诊断字段与云端同步

`usage_segments_v1` 的本地账本 schema 可以包含诊断字段，例如 `description`、`tabId`、`windowId`，用于保存 segment 的 open/close 操作来源、reason、可读摘要和运行期 tab/window 引用。

当前 `buildUsageSegmentsUploadPayload()` 仍是显式白名单构造器：它只输出云端 v1 ingestion 固定字段，不会把本地 segment 对象上的所有字段透传到 Worker。当前白名单已经包含 `description`、`tabId`、`windowId` 和 managedTarget 快照字段；云端 D1 `usage_segments_v1` 以 `description_json`、`tab_id`、`window_id` 和 `managed_target_*` / `quota_bucket_at_time` 保存，并在 Pages 云端落账明细中以紧凑备注列展示。

字段一致性仍以白名单为准：新增本地字段不会自动进入云端；若未来增加新的诊断或分析字段，必须同步修改上传 payload、Worker 校验/插入、D1 migration、云端查询、Pages/admin 展示和测试。

### 4.3 结算规则

1. **每次使用会话关闭时创建一个 segment**：当 transitionState 关闭一个打开的 segment 时，立即创建一个 `usage_segment`
2. **按自然日拆分**：跨越午夜的 segments 按本地自然日边界分割。每个 split 部分有自己的 segment ID，将原 ID 作为 `parentSegmentId` 引用
3. **按模式拆分**：如果使用过程中模式切换，旧模式 segment 在切换时关闭；新模式的新 segment 开始
4. **恢复容错**：extension lifecycle recovery 期间通过 `settlementReason = "recovery_estimated_close"` 估算关闭残存 open session；该路径是异常/生命周期残留清理，不是正常计时落账机制，不处理普通 SW 唤醒
5. **先上传再清理**：Segments 采用 append-only 写入；已上传且移出 outbox 的本地副本只保留当前北京时间自然日，dirty/未上传 segment 不按自然日保留期删除
6. **幂等结算**：同一个 event-log 关闭不能产生重复的 segments

---

## 5. `daily_usage_stats_v1` / `hourly_usage_stats_v1` Schema（物化聚合）

### 5.1 存储键

```
daily_usage_stats_v1 (chrome.storage.local)
```

与之前相同的 schema（§4 of original），但现在明确定义为从 `usage_segments_v1` 构建的**每日物化视图**：

```javascript
{
  "2026-05-06": {
    "date": "2026-05-06",
    "timezone": "Asia/Shanghai",
    "dayStartMs": 1777852800000,
    "dayEndMs":   1777939199999,
    "segmentsCount": 12,               // 为此日期贡献的 segments 数量
    "lastSegmentId": "seg-20260506-ffff0000",  // 此日期的最后 segment ID（用于增量重建）
    "domains": {
      "example.com": {
        "activeSeconds": 1800,
        "backgroundMediaSeconds": 600,
        "pipSeconds": 0,
        "totalSeconds": 2400,
        "activeByMode": { "study": 0, "composite": 0, "rest": 1800, "locked": 0, "paused": 0, "unknown": 0 },
        "backgroundMediaByMode": { "rest": 600 },
        "pipByMode": {},
        "firstSeenAt": 1777860000000,
        "lastSeenAt": 1777870000000,
        "lastUpdatedAt": 1777870000000,
        "segmentIds": ["seg-20260506-a1b2c3d4", "seg-20260506-e5f6g7h8"]
      }
    }
  }
}
```

### 5.2 构建规则

1. **从 segments 增量更新**：当某个日期有新的 segment 时，增加对应的 by-domain by-channel by-mode 计数器
2. **全量重建**：如果需要，可以通过对 `usage_segments_v1` 中某个日期的所有 segments 求和来全量重建聚合
3. **domain key 保持精确 hostname**：聚合 key 必须直接使用 segment.domain；`www.example.com` 与 `m.example.com` 不合并。规则匹配的父域覆盖语义不得用于 daily stats 聚合。
4. **`segmentsCount` 跟踪**：确保重建与增量更新匹配
5. **本地副本分层保留**：已上传日聚合保留最近 7 个北京时间自然日，已上传小时聚合只保留当日；dirty 聚合在上传成功前不受此期限影响

### 5.3 小时聚合规则

```
hourly_usage_stats_v1 (chrome.storage.local)
```

`hourly_usage_stats_v1` 是从 `usage_segments_v1` 构建的**小时物化视图**，用于小时级报表、配额对账和云端小时查询。它不是新的事实账本，不替代 `usage_segments_v1` 或 `daily_usage_stats_v1`。

小时 key 使用用户本地时间：`hourKey = YYYY-MM-DDTHH`，例如 `2026-05-21T14`。每个 hour entry 包含 `hourKey/date/hour/timezone/hourStartMs/hourEndMs/segmentsCount/lastSegmentId/domains/targets`。domain shape 与 `daily_usage_stats_v1` 对齐：`activeSeconds/backgroundMediaSeconds/pipSeconds/totalSeconds`、`activeByMode/backgroundMediaByMode/pipByMode`、`firstSeenAt/lastSeenAt/lastUpdatedAt`。target shape 额外包含 managedTarget 快照、`fallbackDomain/isFallback`、`activeByQuotaBucket/backgroundMediaByQuotaBucket/pipByQuotaBucket` 和精确的 `rows[{channel, mode, quotaBucket, durationSeconds}]`，用于云端 `target_stats_v1` / `hourly_target_stats_v1`。

跨小时 segment 不物理拆分 `usage_segments_v1`。聚合时按本地小时边界生成 hour slices，每个 slice 继承原 segment 的 `domain/channel/mode`。所有 slice 的秒数之和必须等于原 segment 的 `durationSeconds`；毫秒余数按确定性规则分配给余数较大的 slice，保证小时聚合与 segment 总秒数可对账。`rebuildHourlyUsageStats(dateOrHourKey)` 必须从 segments 重建小时索引，用于修复、测试和 suspect cleanup 后的对账。

---

## 6. 与现有系统的关系

### 6.1 `event_log_v1` → 不替代

- `event_log_v1` 保留用于短期恢复/调试追踪
- 它不能替代 `usage_segments_v1`（没有 segment ID、24 小时保留、没有 mode、没有稳定的 settlement）
- 它不能替代 `daily_usage_stats_v1` / `hourly_usage_stats_v1`（压缩后消失）

### 6.2 现有 R2 `/device/sessions/upload` → 不足够

- `workers/src/routes/sessions.ts` 上传原始 sessions JSON 到 R2
- 没有 D1 表、没有索引、没有查询平面
- 不能用于逐段对账或未来分析
- **不能替代云端 `usage_segments_v1` 表**

### 6.3 现有 `composite_sessions` → 不是通用 segments

- `workers/schema.sql:48-61` 中的 `composite_sessions` 表仅针对**综合型网站**进行父级审核
- 它存储标题和分类结果，而不是粒度 channel/mode/reasalReason
- **不能替代通用 `usage_segments_v1`**

### 6.4 `usage_segments_v1` 始终是必需的

`usage_segments_v1` 始终被要求用于持久化的逐段使用记录和云端上传，以便进行未来分析和验证。它之前缺失于文档和代码中，但现在必须包含。

---

## 7. Sync Contract

### 7.1 Segment Upload — `uploadSegments()`

```javascript
// 新：从 segment_sync_outbox_v1 读取并上传到云端
export async function uploadSegments() {
  const outbox = await getSegmentSyncOutbox();
  const dirtyIds = outbox.dirtySegmentIds || [];
  if (dirtyIds.length === 0) {
    return { uploaded: 0, failed: 0, skipped: true };
  }

  const allSegments = await getAllUsageSegments();
  const payload = dirtyIds.map(id => allSegments[id]).filter(Boolean);

  if (payload.length === 0) {
    await clearSegmentSyncOutbox();
    return { uploaded: 0, failed: 0, skipped: true };
  }

  try {
    await cloudRequest('POST', '/device/usage-segments/v1', { segments: payload });
    await markSegmentsUploaded(dirtyIds);
    return { uploaded: payload.length, failed: 0, skipped: false };
  } catch (e) {
    return { uploaded: 0, failed: payload.length, skipped: false, error: e.message };
  }
}
```

### 7.2 Daily Aggregate Upload — `uploadStats()`

```javascript
// 新：从 stats_sync_outbox_v1 读取，而不是 event_log_v1
export async function uploadStats() {
  const dailyStats = await getDailyUsageStats();
  const outbox     = await getStatsSyncOutbox();

  const dirtyDates = outbox.dirtyDates || [];
  if (dirtyDates.length === 0) {
    return { uploaded: 0, failed: 0, skipped: true };
  }

  let uploaded = 0;
  let failed = 0;
  for (const dateStr of dirtyDates) {
    const dayData = dailyStats[dateStr];
    if (!dayData) { clearDirtyDate(dateStr); continue; }

    const payload = buildDailyPayload(dayData);
    try {
      await cloudRequest('POST', '/device/stats/v1', { date: dateStr, stats: payload });
      clearDirtyDate(dateStr);
      uploaded++;
    } catch (e) { failed++; }
  }
  return { uploaded, failed, skipped: false };
}
```

### 7.3 Hourly Aggregate Upload — `uploadHourlyStats()`

```javascript
// 从 hourly_stats_sync_outbox_v1 读取小时 key，上传小时物化索引
export async function uploadHourlyStats() {
  const hourlyStats = await getHourlyUsageStats();
  const outbox = await getHourlyStatsSyncOutbox();
  const dirtyHourKeys = outbox.dirtyHourKeys || [];
  if (dirtyHourKeys.length === 0) {
    return { uploaded: 0, failed: 0, skipped: true };
  }

  let uploaded = 0;
  let failed = 0;
  for (const hourKey of dirtyHourKeys) {
    const hourData = hourlyStats[hourKey];
    if (!hourData) { clearDirtyHourKey(hourKey); continue; }

    const payload = buildHourlyStatsUploadPayload(hourKey);
    try {
      await cloudRequest('POST', '/device/hourly-stats/v1', payload);
      clearDirtyHourKey(hourKey);
      uploaded++;
    } catch (e) { failed++; }
  }
  return { uploaded, failed, skipped: false };
}
```

媒体小时聚合使用同样模式：`hourly_media_stats_sync_outbox_v1` → `buildHourlyMediaStatsUploadPayload(hourKey)` → `POST /device/hourly-media-stats/v1`。媒体小时聚合只来自 `media_segments_v1`，不进入普通 usage 上传协议。

### 7.4 同步规则

1. Segments 在 aggregates 之前上传（cloud 可以从 segments 重建 aggregates）
2. `segment_sync_outbox_v1` 跟踪脏 segment IDs
3. `stats_sync_outbox_v1` 跟踪脏日期
4. `hourly_stats_sync_outbox_v1` 跟踪脏小时
5. 媒体账本使用独立 outbox：`media_segment_sync_outbox_v1`、`media_stats_sync_outbox_v1`、`hourly_media_stats_sync_outbox_v1`
6. 上传成功后清除出站状态；源数据（segments/aggregates）保留完整
7. 有效载荷中缺失的数据不暗示删除
8. 云端使用 upsert 进行 idempotent ingest

### 7.5 记账 V2 目标契约（D-078，尚未实现）

本节定义下一代同步、合账和对账边界，不改变本章 7.1–7.4 所述的当前 V1 运行行为。任何实现必须先通过 D-076 单项批准。

#### 7.5.1 四层账目与守恒关系

| 层次 | 主键/版本 | 内容 | 约束 |
|---|---|---|---|
| 原始落账 | `profileId + deviceId + segmentId` | 已结算不可变事实 | 同 ID 同摘要幂等；异摘要冲突；不被对账改写 |
| 设备单账 | `profileId + deviceId + date + revision` | 完整日统计快照及小时、target、channel、mode、quota bucket 维度 | 日等于小时之和；所有维度总量守恒；发布后不可覆盖同 revision |
| 档案总账 | `profileId + period + generation` | 各设备最新已发布单账之和 | 携带设备版本向量；只读完整代次；周只汇总日 |
| 对账结果 | `deviceId + date + revision + rawCutoff` | 原始事实重算账与设备单账差异 | 只输出状态和差异；不修改任何账或同步状态 |

正常合账固定使用设备单账，不在请求读取时临时扫描原始事实。原始事实只为审计、诊断和未来经批准的人工调整提供依据。媒体原始账、媒体设备单账和媒体总账保持独立，不能进入网页账或网页配额。

#### 7.5.2 原始事实传输

- 包 A 已于 2026-09-12 获 PO 单项批准：协议允许 `startMs === endMs && durationSeconds === 0` 的网页零秒诊断事实被接收和 ACK，但不生成任何统计；同起止却声明正时长、反向时段、负时长或其他非法字段仍拒绝。包 A 不改变媒体校验、本地计时、本地聚合、D1 schema 或历史数据。
- 包 B 已于 2026-09-12 获 PO 单项批准：终端对网页事实稳定上传字段进行确定性 canonicalization 并生成 `contentHash`；`createdAt/updatedAt/uploadedAt` 等传输元数据不参与摘要。Worker 独立复算请求和最终持久行摘要，ACK 返回 `id + contentHash`；同 ID 同摘要为幂等成功，同 ID 异摘要返回 `SEGMENT_CONTENT_CONFLICT`，不得更新云端原事实。新 Worker 保留 `acceptedIds` 供旧客户端兼容；新客户端不接受无摘要的网页 ACK。媒体协议和 D1 schema 不在包 B 范围内。
- 包 C 已于 2026-09-12 获 PO 单项批准并完成实现：原始 pending ID具有独立于历史水位的扫描和上传路径；历史水位仅优化日期扫描顺序。远端完整性总秒数不得确认原始 ID或清除本地聚合 dirty。日、小时、target 与小时 target outbox 对每个 key维护兼容式单调 revision；上传成功只在当前 revision 等于请求捕获值时清除 dirty，旧响应最多造成幂等重传。一个日期上传包从一次冻结本地存储快照构建，避免混合结算前后的不同版本。本包不改变原始事实、本地聚合值、Worker API、D1 schema 或历史数据。专项验证：本地账本 280/280、日期批次 19/19、历史补传 9/9、统计基础 104/104、Worker 完整性 6/6、媒体批次 10/10、诊断证据、TypeScript、扩展根目录及 diff 检查全部通过。
- 客户端只清除逐项匹配本次请求 ID、摘要和本地 revision 的 pending；缺失 ACK、响应丢失、旧响应或 rejected 项继续待确认。禁止使用 `success + count` 推断整批成功。
- 历史水位只优化扫描顺序。pending ID必须有独立于水位的完整扫描路径，旧日期重新变脏后仍能被调度。
- 发生硬存储降级并丢失原始事实时，保留有界损失记录并将对应设备日期标记 `incomplete`；该日期不得报告原始集合完整或对账通过。

#### 7.5.3 设备单账接收与发布

设备单账 manifest 至少包含：

```json
{
  "date": "YYYY-MM-DD",
  "revision": 1,
  "generatedAt": 0,
  "rowCount": 0,
  "chunkCount": 0,
  "rawFactCount": 0,
  "rawFactsHash": "",
  "accountHash": "",
  "complete": true,
  "loss": null
}
```

`profileId` 与 `deviceId` 只能由设备凭据决定，不信任 payload 身份字段。快照按最多 200 行分块写入 staging；块顺序可以乱序到达，但 manifest、全部块、行数和摘要必须齐全且一致。同一 `deviceId + date + revision` 同摘要重传为幂等，异摘要为版本冲突，低于已接收或已发布 revision 的请求为 stale。

云端分别维护：

- `receivedRevision`：完整快照已接收并通过块级校验。
- `publishedRevision`：设备单账已通过内部守恒校验，并与档案日/周总账一起完成原子发布。

接收成功不等于发布成功。客户端可在收到完整接收确认后清除大载荷，但必须保留有界的 publish-pending 标记，直到观察到相同或更高 revision 已发布。发布失败不得回滚接收状态，也不得公开候选的部分行。

##### 包 D 已批准并完成（2026-09-12）

包 D 将上述目标拆出第一阶段：只接收并原子提交不可变的 shadow 设备日账版本，不建立档案总账，也不创建产品可读 head。设备端从包 C 的单次冻结日期快照生成 `daily_domain`、`hourly_domain`、`daily_target`、`hourly_target` 四类规范化行；所有秒数和归因字段逐项复制现有本地聚合，不重新聚合。manifest 固定包含 `date`、单调 `revision`、`generatedAt`、`rowCount`、`chunkCount`、`rawFactCount`、`rawFactHash`、`statsHash`、`complete` 与事实损失计数；每块最多 200 行并有独立 SHA-256。

协议固定为 `POST /device/accounts/v2/manifests`、`PUT /device/accounts/v2/manifests/{manifestId}/chunks/{chunkIndex}`、`POST /device/accounts/v2/manifests/{manifestId}/commit` 和 `GET /device/accounts/v2/status`。Worker 只信任 device token 对应的 profile/device；同 revision 同摘要幂等，异摘要冲突，旧 revision 不得覆盖新版本。commit 必须同时满足块数、行数、块摘要、总统计摘要以及四类维度总秒数守恒，才在一个 D1 batch 中将 manifest 标记为 `committed` 并写一条有界同步事件。

实现已保持在 shadow 边界内：`committed` 不创建产品可读 head，不生成档案总账，也不参与现有页面、配额或 V1 统计读取。专项测试为设备端 24/24、Worker 24/24、同步隔离 8/8；全量 unit 共 134 个文件通过，TypeScript、扩展根目录与 diff 检查通过。

本地只保留按日期有界的 revision、摘要、状态、最近尝试/确认时间和短错误码，不保留第二份完整 payload。V2 失败不阻塞 V1，且包 E 之前 V2 版本不进入页面、配额、云端现有统计查询或任何锁定判断。

#### 7.5.4 档案总账原子发布与下发

发布器先校验设备日账的日/小时总量、各分析维度总量、行数及摘要，再读取该档案当日所有设备最新已发布单账，生成档案日总账、设备版本向量和 `totalHash`，最后由日总账派生周累计。设备 head、档案日 head 和档案周 head 必须在同一事务中切换；失败时继续读取上一代完整账，并将新 revision 保持为 `received_not_published`。

下发接口目标结构：

```json
{
  "snapshotId": "profile-period-generation",
  "asOf": 0,
  "period": {},
  "deviceAccounts": [],
  "profileTotal": {},
  "deviceVersionVector": {},
  "completeness": {
    "complete": true,
    "staleDevices": [],
    "incompleteDevices": []
  },
  "totalHash": ""
}
```

`profileTotal` 必须逐桶等于 `deviceAccounts` 之和。分页结果必须绑定同一 `snapshotId`；客户端收齐所有页、验证版本向量和 `totalHash` 后才整体替换缓存。失败或缺页继续使用上一份有效快照并显示陈旧状态。设备离线时只保留其最后已发布单账和数据时间，不估算其未上传用量。接口不得返回或合并云端配额锁。

##### 包 E/F/G 已逐项批准连续实施（2026-09-12）

- 包 E 只在 V2 隔离表中建立设备 head、档案日/周 generation 与 head；发布严格使用完整设备单账并在同一事务切换三类 head。
- 包 F 只建立独立审计账、对账结果与有界 mismatch incident；任何对账状态均无权修改正式账或传输状态。
- 包 G 只建立绑定 snapshot 的分页读取及终端影子缓存；未满足 D-078 切换门禁前，页面、配额和 V1 继续使用现有路径。
- 三个包不得修改本地网页 ACTIVE、原始事实生成、本地统计秒数和历史数据；媒体账继续隔离。
- 2026-09-12 实施完成：E 的档案日明细按最多 200 行分块并与日/周 head 同批原子发布；F 的对账只写独立结果与有界 incident；G 的不可变分页快照须由终端完成页摘要、快照摘要和逐桶守恒校验后才替换影子缓存。
- 验证结果：专项、140 个全量 unit 文件、TypeScript、扩展根目录、diff 检查及完整自动化入口全部通过；当前仍未接入 V1、页面或配额，不能将“实现完成”解释为“产品切换完成”。

#### 7.5.5 独立对账

对账任务固定 `deviceId + date + deviceRevision + rawCutoff`。先验证原始集合的 ID 数量、内容摘要和损失状态；原始事实尚未收齐时返回 `pending_raw`，已知丢失或证据不足时返回 `insufficient_evidence`。只有完整集合才能独立重建审计账，并逐项比较总秒数、分段数量/摘要、小时、channel、mode、target 和 quota bucket。

结果只允许：`matched`、`mismatch`、`pending_raw`、`insufficient_evidence`、`manual_review_required`。相同 mismatch 使用有界 incident 累计次数，记录首次/最近发现时间和维度差额。对账代码禁止修改原始事实、设备单账、档案总账、客户端 outbox、ACK 或历史水位。未来如需纠错，只能另行设计可追溯 adjustment ledger，不得直接编辑原账。

#### 7.5.6 迁移与门禁

- V1 与 V2 并行；旧客户端继续走 V1，V1 聚合上传不得写 V2 正式读模型。
- V2 先影子运行至少连续 7 个北京时间自然日，同时比较本地设备单账、云端设备单账、档案总账和原始事实审计账。
- 一个档案全部活跃受控设备兼容 V2 后，才可在验收通过后的下一个北京时间周一 00:00 切换。
- 切换前历史标记 `legacy_unverified`，不自动重建、改写或把不明余额带入新周。
- 任一 mismatch、总账不守恒、发布代次不完整、分页快照不一致或本机上传前后合并用量跳增，均阻断切换。
- migration 012 的生产应用状态必须在实施前只读核对；本设计不执行 migration，也不改变 19009 秒历史差额的 P0 状态。

---

## 8. Cloud Ingest Contract

### 8.1 Segment Upload: `POST /device/usage-segments/v1`

Upload validation accepts `durationSeconds >= 0` as long as `endMs > startMs`. This preserves sub-second local segments as cloud facts (`durationSeconds = 0`) without losing their exact millisecond open/close timestamps. The final product policy for how to present or merge these short segments is a release blocker, not a reason to drop them at ingestion time.

```typescript
export async function ingestUsageSegments(profileId: string, segments: SegmentPayload[]) {
  let inserted = 0, updated = 0;
  for (const seg of segments) {
    const normalizedDomain = normalizeHostname(seg.domain);
    if (!normalizedDomain) continue;

    await env.DB.prepare(`
      INSERT INTO usage_segments_v1 (id, profile_id, device_id, date, timezone,
        day_start_ms, day_end_ms, start_ms, end_ms, duration_seconds,
        domain, channel, mode, source_state, settlement_reason,
        parent_segment_id, part_index, part_count, created_at, updated_at, uploaded_at,
        tab_id, window_id, description_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        tab_id = excluded.tab_id,
        window_id = excluded.window_id,
        description_json = excluded.description_json,
        uploaded_at = excluded.uploaded_at
    `).bind(
      seg.id, profileId, tokenDeviceId, seg.date, seg.timezone,
      seg.dayStartMs, seg.dayEndMs, seg.startMs, seg.endMs, seg.durationSeconds,
      normalizedDomain, seg.channel, seg.mode, seg.sourceState, seg.settlementReason,
      seg.parentSegmentId, seg.partIndex, seg.partCount, seg.createdAt, Date.now(), Date.now(),
      seg.tabId, seg.windowId, JSON.stringify(seg.description || null)
    ).run();
    inserted++;
  }
  return { success: true, count: segments.length };
}
```

### 8.2 Cloud `usage_segments_v1` Table

```sql
CREATE TABLE usage_segments_v1 (
  id                  TEXT PRIMARY KEY,
  profile_id          TEXT NOT NULL,
  device_id           TEXT,
  date                TEXT NOT NULL,
  timezone            TEXT NOT NULL,
  day_start_ms        INTEGER NOT NULL,
  day_end_ms          INTEGER NOT NULL,
  start_ms            INTEGER NOT NULL,
  end_ms              INTEGER NOT NULL,
  duration_seconds    INTEGER NOT NULL,
  domain              TEXT NOT NULL,
  channel             TEXT NOT NULL,      -- active / backgroundMedia / pip
  mode                TEXT NOT NULL,      -- study / composite / rest / locked / paused; unknown is ledger fallback only
  source_state        TEXT NOT NULL,      -- ACTIVE / BACKGROUND_ACTIVE / PIP_ACTIVE
  settlement_reason   TEXT NOT NULL,
  parent_segment_id   TEXT,
  part_index          INTEGER NOT NULL DEFAULT 1,
  part_count          INTEGER NOT NULL DEFAULT 1,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER,
  uploaded_at         INTEGER,
  tab_id              TEXT,
  window_id           INTEGER,
  description_json    TEXT
);

CREATE INDEX idx_useg_profile_date      ON usage_segments_v1 (profile_id, date);
CREATE INDEX idx_useg_profile_date_domain ON usage_segments_v1 (profile_id, date, domain);
CREATE INDEX idx_useg_domain_channel    ON usage_segments_v1 (domain, channel);
```

### 8.3 Cloud `stats_v1` Table

```sql
CREATE TABLE stats_v1 (
  id                TEXT PRIMARY KEY,
  profile_id        TEXT NOT NULL,
  device_id         TEXT NOT NULL,
  date              TEXT NOT NULL,
  timezone          TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  day_start_ms      INTEGER,
  day_end_ms        INTEGER,
  domain            TEXT NOT NULL,
  channel           TEXT NOT NULL,
  mode              TEXT NOT NULL,
  duration_seconds  INTEGER NOT NULL,
  first_seen_at     INTEGER,
  last_seen_at      INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,

  UNIQUE (profile_id, device_id, date, domain, channel, mode)
);
```

### 8.4 Cloud `hourly_stats_v1` / `hourly_media_stats_v1` Tables

小时云端表是 materialized index，不是事实账本。唯一键必须包含 `device_id`，避免多终端同 profile 下互相覆盖。

```sql
CREATE TABLE hourly_stats_v1 (
  id                        TEXT PRIMARY KEY,
  profile_id                TEXT NOT NULL,
  device_id                 TEXT NOT NULL,
  hour_key                  TEXT NOT NULL,
  date                      TEXT NOT NULL,
  hour                      INTEGER NOT NULL,
  domain                    TEXT NOT NULL,
  channel                   TEXT NOT NULL,
  mode                      TEXT NOT NULL,
  duration_seconds          INTEGER NOT NULL DEFAULT 0,
  segments_count            INTEGER NOT NULL DEFAULT 0,
  last_segment_id           TEXT,
  first_seen_at             INTEGER,
  last_seen_at              INTEGER,
  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL,
  UNIQUE (profile_id, device_id, hour_key, domain, channel, mode)
);

CREATE TABLE hourly_media_stats_v1 (
  id                        TEXT PRIMARY KEY,
  profile_id                TEXT NOT NULL,
  device_id                 TEXT NOT NULL,
  hour_key                  TEXT NOT NULL,
  date                      TEXT NOT NULL,
  hour                      INTEGER NOT NULL,
  domain                    TEXT NOT NULL,
  media_class               TEXT NOT NULL,
  mode                      TEXT NOT NULL,
  duration_seconds          INTEGER NOT NULL DEFAULT 0,
  segments_count            INTEGER NOT NULL DEFAULT 0,
  last_segment_id           TEXT,
  first_seen_at             INTEGER,
  last_seen_at              INTEGER,
  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL,
  UNIQUE (profile_id, device_id, hour_key, domain, media_class, mode)
);
```

云端读取接口：
- `GET /profiles/:id/hourly-stats/v1`：支持 `from/to`、`deviceId`、`domain`、`channel`、`mode`。
- `GET /profiles/:id/hourly-media-stats/v1`：支持 `from/to`、`deviceId`、`domain`、`mediaClass`、`mode`。

### 8.5 Cloud Ingest Rules

1. **不允许 date-level replace**
2. Segments：使用 `ON CONFLICT (id) DO UPDATE` — idempotent；重复 segment ID 不创建新行
3. Stats：使用 `(profile_id, device_id, date, domain, channel, mode)` 唯一键逐行 upsert；未传 `deviceId` 查询时返回所有终端行，由读取层汇总
4. Hourly stats：使用 `ON CONFLICT (profile_id, device_id, hour_key, domain, channel, mode) DO UPDATE`
5. Hourly media stats：使用 `ON CONFLICT (profile_id, device_id, hour_key, domain, media_class, mode) DO UPDATE`
6. 当前有效载荷中缺失的数据不暗示删除
7. 所有三个 usage duration channels + by-mode，以及媒体五类 mediaClass + byMode，从一开始就支持
8. `/device/*` 上传端点的 `device_id` 一律来自 `device_token` 解析出的设备身份；payload 中的 `deviceId` 只作为历史兼容输入，不决定云端写入归属
9. Cloud audit log（`segment_upload_log`、`stats_upload_log`）跟踪每次上传操作；小时聚合沿用 stats sync trace，后续如需独立 audit log 再补 schema

---

## 9. Cloud Audit Log

### 9.1 `segment_upload_log` Table

```sql
CREATE TABLE segment_upload_log (
  id              TEXT PRIMARY KEY,
  profile_id      TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  segment_count   INTEGER NOT NULL,
  duration_total  INTEGER NOT NULL,
  payload_hash    TEXT NOT NULL,
  inserted_count  INTEGER NOT NULL DEFAULT 0,
  updated_count   INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);
```

### 9.2 `stats_upload_log` Table

```sql
CREATE TABLE stats_upload_log (
  id             TEXT PRIMARY KEY,
  profile_id     TEXT NOT NULL,
  device_id      TEXT NOT NULL,
  date           TEXT NOT NULL,
  domain_count   INTEGER NOT NULL,
  channel_count  INTEGER NOT NULL,
  duration_total INTEGER NOT NULL,
  payload_hash   TEXT NOT NULL,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  updated_count  INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL
);
```

---

## 10. Migration Policy

### 10.1 从旧到新的过渡

1. **默认不重建旧的压缩数据**
   - 在 `event_log_v1` 压缩中丢失的数据无法恢复
   - 云端 P.xia 数据的缺失被视为 pre-foundation 不可靠的历史

2. **迁移窗口**
   - 当 settlement 部署时，打开的 session 在下次转换/心跳时关闭为 segments
   - 没有回溯创建历史 segments 的操作
   - 新的 segments 从部署点开始创建
   - `daily_usage_stats_v1` 从 segents 初始构建（或在迁移窗口期间从 event-log 种子化）

3. **云端迁移**
   - 新的 `POST /device/usage-segments/v1` 和 `POST /device/stats/v1` 端点与旧端点共存
   - 旧统计数据（在旧 `stats` 表中）保留但不再写入
   - 读取时：新 API 查询新表；旧 API 查询旧表
   - 云端 `stats_v1` 可以从 `usage_segments_v1` 重建以进行对账

### 10.2 数据完整性

- 旧 P.xia 云端缺失是已知的并接受为 pre-foundation 状态
- 部署后创建的新 segments 和聚合是完整且可信的
- Cloud aggregate 需要能够从 cloud segments 表重建以进行交叉验证

---

## 11. Read Path

### 11.1 Terminal Display

```
终端 Popup / Admin UI
  → GET_STATS
  → background.js 从 daily_usage_stats_v1 读取（物化视图）
  → 返回 by-domain by-channel by-mode 明细
  → UI 渲染根据当前分类规则动态分类
```

### 11.2 Cloud API Read

```
GET /profiles/:id/stats/v1
  → 从 stats_v1 表读取（或从 usage_segments_v1 实时聚合）
  → 返回原始使用事实 + mode breakdown
  → 客户端/UI 层应用分类规则
```

### 11.3 Cloud Reconciliation

```
GET /profiles/:id/reconcile?date=2026-05-06
  → 从 usage_segments_v1 聚合 by-domain by-channel
  → 与 stats_v1 对比
  → 返回 { matched: true } 或 { mismatches: [...] }
```

---

## 12. Test Matrix

| # | 测试 | 断言 |
|---|------|------|
| T1 | 一个已结算的 segment 恰好增量更新一次聚合 | `daily_usage_stats_v1` / `hourly_usage_stats_v1` 反映准确的增量 |
| T2 | Recovery 不产生重复 segments | 同一个 event-log 关闭只产生一个 segment |
| T3 | 跨日会话拆分为多个 segments | 午夜分割产生两个 by-date segments，parent/part 元数据正确 |
| T4 | event-log 压缩不影响 segments 或聚合 | `usage_segments_v1`、`daily_usage_stats_v1` 和 `hourly_usage_stats_v1` 在压缩后保留完整数据 |
| T5 | Segment 上传是幂等的 | 重复 `POST /device/usage-segments/v1` 不创建重复行 |
| T6 | Cloud aggregate 可以从 cloud segments 对账 | `SUM(segments) WHERE profile+device+date+domain+channel+mode` 等于 `stats_v1` 值 |
| T7 | active/backgroundMedia/PiP 保持分离 | Duration channels 在本地存储和云端中保持独立 |
| T8 | Mode breakdown 跨 segments 保留 | `mode` 字段在 segment 上传和聚合重建中存活 |
| T9 | 分类在原始统计数据之外派生 | 策略变更修改分类结果而不修改原始统计数据 |
| T10 | 交叉模式 segments 是正确的 | 模式切换产生单独的 segments，各自带有正确的 mode 字段 |
| T11 | 跨小时 segment 不拆事实账本但拆聚合 slice | `usage_segments_v1` 保持单段；`hourly_usage_stats_v1` 多 hourKey 秒数之和等于 segment 秒数 |
| T12 | 媒体小时聚合可从媒体 segments 重建 | `hourly_media_stats_v1` 与 `media_segments_v1` 对账一致 |

---

## 13. Product Owner Decisions（已关闭）

所有决策已于 2026-05-06 由 Product Owner 确认并关闭。详见 `DECISIONS.md:D-029` 和 `DECISIONS.md:D-030`。

| # | 决策点 | 决定 | 状态 |
|---|--------|------|------|
| 1 | `usage_segments_v1` 是核心持久事实账本 | **是**，始终是必需的。之前缺失于文档中，现已添加 | ✅ APPROVED |
| 2 | `daily_usage_stats_v1` / `hourly_usage_stats_v1` 是从 segments 构建的物化聚合 | **是**，不应独立写入 | ✅ APPROVED |
| 3 | 本地保留 365 天 | **已由 D-060 取代**：已上传原始段保留当日、日聚合 7 天、小时聚合当日，dirty 数据受保护 | SUPERSEDED |
| 4 | 日期键使用本地日历日期 | **是**，包含 timezone/dayStartMs/dayEndMs | ✅ APPROVED |
| 5 | 三个 duration channels 从一开始就支持 | **是**，active/backgroundMedia/PiP | ✅ APPROVED |
| 6 | UI 可以在后续阶段跟进 | **是**，存储和同步先行 | ✅ APPROVED |
| 7 | 不进行 pre-foundation 数据恢复 | **是**，P.xia 缺失是已知的 pre-foundation 状态 | ✅ APPROVED |
| 8 | Segments 在 aggregates 之前上传 | **是**，云端可以从 segments 重建 aggregates | ✅ APPROVED |
| 9 | 初始同步出站脏跟踪 | Segments：segment-id-level；Stats：date-level | ✅ APPROVED |
| 10 | Cloud `usage_segments_v1` 保留 2 年 | **是**，默认 2 年（730 天）；在单独设计和批准之前，不实现自动删除/清理作业 | ✅ APPROVED |
| 11 | Cloud `stats_v1` 保留至少相同期限 | **是**，除非 Product Owner 更改策略，否则保留至少 730 天 | ✅ APPROVED |
| 12 | 非自动云端删除/清理 | **是**，在单独设计和批准之前，不在 scope 内 | ✅ APPROVED |

详见 `DECISIONS.md:D-031`（云端保留策略）。

### 实施阶段

| Phase | 内容 | 顺序 |
|-------|------|------|
| Phase 1 | Terminal settlement：`usage_segments_v1` + `daily_usage_stats_v1` + `hourly_usage_stats_v1`（一起创建） | 1 |
| Phase 2 | Read path：终端 GET_STATS 从 `daily_usage_stats_v1` 读取；小时接口从 `hourly_usage_stats_v1` 读取 | 2 |
| Phase 3 | Segment cloud upload：`POST /device/usage-segments/v1` + `usage_segments_v1` table + `segment_upload_log` | 3 |
| Phase 4 | Aggregate cloud upload：`POST /device/stats/v1` + `stats_v1` upsert + `stats_upload_log` | 4 |
| Phase 5 | Reconciliation tests + regression + docs closeout | 5 |

**实施前置条件**：V1 composite routing 和新 V1 功能延迟，直到 Stats Storage Foundation 在线且经过验证。

---

## 附录 A：当前与目标状态对比

| 方面 | 当前（V0） | 目标（V1） |
|------|-----------|-----------|
| 持久 segment 账本 | 不存在 | `usage_segments_v1`（已上传本地副本保留当日，dirty 受保护） |
| 本地统计存储 | `event_log_v1`（24 小时保留） | `daily_usage_stats_v1`（已上传 7 天）+ `hourly_usage_stats_v1`（已上传当日），dirty 聚合受保护 |
| Segment 同步 | 不存在 | `segment_sync_outbox_v1` → `POST /device/usage-segments/v1` |
| Stats 同步源 | `getStatsRange(7)` ← `event_log_v1` 聚合 | `daily_usage_stats_v1` / `hourly_usage_stats_v1` 直接读取（来自 segments） |
| Stats 同步状态 | `cloud_pending_stats`（覆盖） | `stats_sync_outbox_v1` / `hourly_stats_sync_outbox_v1`（追踪但不修改统计数据） |
| 云端 segment 表 | 不存在 | `usage_segments_v1`（indexed by profile/date/domain/channel/mode） |
| 云端 stats ingest | `DELETE` + `INSERT`（replace-by-date） | `ON CONFLICT DO UPDATE`（merge-by-domain / hour-domain-channel-mode） |
| 时长通道 | `duration`（合并，部分丢失） | `active_seconds`、`background_media_seconds`、`pip_seconds`（保留） |
| 按模式拆解 | 不存在 | `mode` on segments + `*ByMode` on aggregates |
| 审计日志 | 不存在 | `segment_upload_log`、`stats_upload_log` |
| 云端对账 | 不可能 | `GET /profiles/:id/reconcile?date=X` |

## 附录 B：Cloud Sync 分离与调度策略

### B.1 Sync 子系统分离

Stats Storage Foundation 定义了多个独立的同步子系统。每个子系统独立调度、独立报告成功/失败、独立重试。

| 子系统 | 方向 | 数据 | 保留期限 |
|--------|------|------|---------|
| **Config Pull** | Cloud → Terminal | `guardian_config`（网站列表、配额、规则） | 立即应用 |
| **Quota State Pull** | Cloud → Terminal | `quotaState`（跨设备配额状态） | 每次拉取时更新 |
| **Heartbeat** | Terminal → Cloud | 设备存活信号 | 无数据 |
| **Usage Segment Upload** | Terminal → Cloud | `usage_segments_v1`（逐段持久事实） | segment_sync_outbox_v1 |
| **Daily Stats Upload** | Terminal → Cloud | `stats_v1`（物化每日聚合） | stats_sync_outbox_v1 |
| **Hourly Stats Upload** | Terminal → Cloud | `hourly_stats_v1`（物化小时聚合） | hourly_stats_sync_outbox_v1 |
| **Media Segment Upload** | Terminal → Cloud | `media_segments_v1`（独立媒体逐段事实） | media_segment_sync_outbox_v1 |
| **Daily Media Stats Upload** | Terminal → Cloud | `daily_media_stats_v1`（物化媒体每日聚合） | media_stats_sync_outbox_v1 |
| **Hourly Media Stats Upload** | Terminal → Cloud | `hourly_media_stats_v1`（物化媒体小时聚合） | hourly_media_stats_sync_outbox_v1 |
| **Legacy Stats Upload** | Terminal → Cloud | Old-style `/device/stats` aggregate | 过度期间保留；Phase 3 替换 |

**独立性要求**：
- Config pull 失败不得阻塞 segment/stats 上传。
- Segment/stats 上传失败不得阻塞 config pull。
- Heartbeat 失败不得暗示 stats 上传失败。
- `syncNow()` 可以继续作为编排器存在，但必须返回独立的子结果。

### B.2 推荐的调度节奏

**定时调度**（Chrome Alarms）：

| 子系统 | 默认间隔 | 理由 |
|--------|---------|------|
| Config Pull | 5 分钟 | 家长控制台变更需要在合理时间内到达终端 |
| Quota State Pull | 5 分钟 | 跨设备配额状态需要与 config pull 一起刷新 |
| Heartbeat | 5 分钟 | 在 Cloudflare dash 中保持设备 "last_seen" 为当前时间 |
| Usage Segment Upload | 5 分钟 | 防止本地 outbox 膨胀；低延迟事实同步 |
| Daily Stats Upload | 15 分钟 | 聚合重计算代价更高；低频面 |
| Hourly Stats Upload | 15 分钟 | 小时聚合是报表索引，低频上传即可 |
| Media Segment Upload | 5 分钟 | 防止本地媒体 outbox 膨胀；低延迟事实同步 |
| Daily/Hourly Media Stats Upload | 15 分钟 | 媒体聚合是报表索引，低频上传即可 |
| Legacy `/device/stats` | 15 分钟 | 仅在过渡期间；Phase 3 移除 |

**事件触发**：

Config Pull 触发条件：
- 扩展启动
- 设备绑定成功
- 浏览器重启
- 网络重连
- 手动同步（家长控制台 / admin 面板按钮）

Segment Upload 触发条件：
- dirty outbox 存在
- 新结算后进行 60–120 秒防抖
- 定期 5 分钟上传 alarm

Stats Upload 触发条件：
- 成功上传 segments 后，如果脏日期依然存在
- 成功上传 segments 后，如果脏小时依然存在
- 日界（本地午夜后立即上传前一天的聚合）
- 启动时，如果脏日期依然存在
- 定期 15 分钟上传 alarm

### B.3 成功标准

每个子系统独立定义成功。

**Config Pull 成功**：
- HTTP 2xx 或有效的 "up-to-date" 响应（`version <= localVersion`）
- 响应包含有效的 `data` / `version` 字段
- 本地 config 已保存（或确认不需要更新）
- 规则已应用（`updateDeclarativeRules`）
- 最后 config sync 时间戳已更新

**Segment Upload 成功**：
- 载荷从 `segment_sync_outbox_v1` 构建
- 远端幂等地接受 segment IDs
- 仅被接受的 IDs 标记为已上传（`markUsageSegmentsUploaded`）
- 失败的 IDs 保留在 dirty outbox 中
- 重试元数据（retryCount、lastError）被保留

**Stats Upload 成功**：
- 载荷从 `daily_usage_stats_v1` 构建
- 远端按 profile/date/domain 覆盖
- 仅确认的日期从 `stats_sync_outbox_v1` 中清除（`markDailyStatsUploaded`）
- `daily_usage_stats_v1` 在上传成功后**绝不**删除 — 仅清除 outbox 状态

**Hourly Stats Upload 成功**：
- 载荷从 `hourly_usage_stats_v1` 或 `hourly_media_stats_v1` 构建
- 远端按 profile/device/hour/domain/channel/mode 或 profile/device/hour/domain/mediaClass/mode upsert
- 仅确认的小时 key 从对应 outbox 中清除
- 小时聚合源数据在上传成功后**绝不**删除 — 仅清除 outbox 状态

**关键**：同步成功意味着远端**事实性地接受**了本地事实（幂等），而不仅仅是发起了一次尝试。HTTP 200 不代表持久化。

### B.4 重试与失败策略

**请求超时与同步锁**：
- 所有通过 `cloudRequest()` 发起的云端请求必须设置 AbortController 超时；当前默认 `REQUEST_TIMEOUT_MS = 15000`。
- `syncNow()` 使用 `syncState.isSyncing` 防止重入，但必须记录 `syncStartedAt`。
- 如果 `isSyncing` 持续超过 `SYNC_STALE_LOCK_MS`（当前 2 分钟），视为 stale lock，允许自动释放并继续下一次同步。
- 设计目标：网络层、Worker、DNS、代理或 Chrome fetch 卡住时，最多造成一次同步失败，不得让绑定、手动同步或后续 alarm 失效数小时。

**可重试**：
- 网络超时
- HTTP 5xx
- HTTP 429 (Rate Limited)
- 临时 fetch 失败（ERR_CONNECTION_REFUSED、ERR_NETWORK_CHANGED）

可重试时的行为：
- 保留 dirty state
- 递增 retryCount
- 记录 lastAttemptAt 和 lastError
- 使用指数退避：1 分钟 → 5 分钟 → 15 分钟 → 30 分钟 → 60 分钟（上限）

**不可重试 / 已阻塞**：
- HTTP 401: 无效的 device_token
- HTTP 403: 设备未授权
- HTTP 400: 模式不匹配 / 载荷损坏
- 版本不匹配（响应指示模式版本过旧 / 不兼容）

不可重试时的行为：
- 不清除 outbox
- 标记子系统为已阻塞
- 停止对该端点的重试
- 等待重新绑定、配置修复或代码/模式更新
- 家长控制台可显示同步状态为 "blocked"

### B.5 Sync 状态模型

每个子系统独立报告状态：

| 状态 | Segment Upload | Stats Upload | Config Pull |
|------|---------------|-------------|-------------|
| **Healthy** | pendingCount = 0，最近上传无错误 | pendingDates = 0，最近上传无错误 | config up-to-date 或已成功拉取 |
| **Partial** | 上传成功，但 stats 上传失败 | 上传成功，但 segments 仍然 pending | — |
| **Blocked** | 4xx 错误、模式不匹配、3 次以上连续失败 | 同左 | 401 无效 token、模式不匹配 |
| **Unbound** | 缺少 device_token 或 profile_id | 同左 | 同左 |

全局同步状态：

| 状态 | 含义 |
|------|------|
| **Healthy** | 所有子系统报告 Healthy |
| **Partial** | 至少一个子系统是 Partial，没有子系统是 Blocked |
| **Blocked** | 至少一个子系统是 Blocked |
| **Unbound** | 设备未绑定或 token 不存在 |

### B.6 Legacy Sync Boundary（过渡）

**旧版 `uploadStats()`**：
- 保持在 `infra/cloud-sync.js` 中
- 临时兼容性路径 — 不是 Stats Foundation 的事实源
- 上传 active aggregate 仅（无 backgroundMedia、无 PiP、无 segments）
- 从 `daily_usage_stats_v1` 读取（Phase 1C 迁移）
- 在过渡期间，每 15 分钟用 legacy alarm 定时上传
- **Phase 3 关键要求**：legacy `/device/stats` 必须改为安全的 upsert，且不得按 date-level DELETE

**旧版 `/device/sessions/upload`**：
- 保持在 `workers/src/routes/sessions.ts` 中
- 旧版 R2 archive — 不是 Stats Foundation segment API
- Phase 3 引入的 `POST /device/usage-segments/v1` 是新的 segment API

### B.7 Phase Boundary

- 本文档任务冻结了终端 ↔ 云端同步机制契约
- 不在此任务中实现云端 API
- 云端实现从 Phase 3 开始
- Phase 2B 提供的终端编排函数（`uploadUsageSegmentsV1`、`uploadDailyStatsV1`、`syncStatsFoundationV1`）在 `enabled = false` 时已准备就绪，等待 Phase 3 在 `enabled = true` 时激活

## 附录 C：Phase 3 Cloud 实施计划

### C.1 当前云端架构摘要

**路由分派**（`workers/src/index.ts:167-209`）:
```
/auth/*             → authRouter
/profiles/:id/stats → statsRouter (GET: account_token, POST: device_token)
/device/stats       → statsRouter (POST: device_token)
/device/sessions    → sessionsRouter (R2 upload)
/device/events      → eventsRouter (email notifications only)
```

**鉴权模式**:
- `/device/*` (POST): `device_token` → 查询 `devices` → `profile_id`
- `/profiles/:id/*` (GET): JWT `account_token` → `account_id` → 验证 profile 所有权

**账号会话与终端绑定边界（当前兼容口径）**:
- `device_token` 是终端同步凭据，绑定后长期有效。账号改密码不会吊销它；只有云端解绑设备、本地卸载/清除扩展数据、扩展 ID 变化或服务端删除设备记录才会导致终端重新绑定。
- `chromeIdentityHash` 是重装恢复用的弱匹配信号：客户端只读取 Chrome profile account id，Worker 只保存 HMAC 后的 hash。它不证明物理主机唯一性，不用于鉴权，不保存 raw id/email，不使用 Google OAuth token。第一版允许同一子用户下唯一 macOS 或 Windows 设备自动恢复原 `deviceId`。
- `account_token` 是家长/管理端账号访问令牌，用于 `/profiles/:id/*` 等账号级接口。新 token 带过期时间；旧无过期 token 继续兼容。
- `account_refresh_token` 是家长端登录会话，用 `/auth/refresh` 轮换，用 `/auth/logout` 或 `/auth/change-password` 吊销。Worker 只保存 refresh token hash。
- 新终端不再保存可逆 `cloud_credentials`；升级后的旧终端如发现该字段，只允许一次性用它换取 refresh token，成功后删除。迁移失败不得清除 `device_token`。

**当前 `stats` 表** (`workers/schema.sql:37-45`):
```sql
CREATE TABLE stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id TEXT NOT NULL, date TEXT NOT NULL,
  domain TEXT NOT NULL, duration INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
```
- 单列 `duration` — 没有 channel / mode 区分
- `POST /device/stats` 按 `(profile_id, date)` DELETE + INSERT

### C.2 当前旧版 Stats 风险摘要

| 风险 | 严重程度 | 位置 |
|------|---------|------|
| date-level DELETE + INSERT 在部分 payload 时丢失域名 | **P0** | `stats.ts:44-46` |
| 单一 `duration` 无法区分 active/backgroundMedia/PiP | **P0** | 旧版 `stats` schema |
| R2 `/device/sessions/upload` 不是 segment API | **P2** | `sessions.ts` |
| `composite_sessions` 仅用于复合审核 — 不是通用 segments | **P2** | schema |

### C.3 提议的 D1 Schema

#### Migration 004: `usage_segments_v1`

```sql
CREATE TABLE usage_segments_v1 (
  id                  TEXT PRIMARY KEY,
  profile_id          TEXT NOT NULL,
  device_id           TEXT,
  date                TEXT NOT NULL,
  timezone            TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  day_start_ms        INTEGER NOT NULL,
  day_end_ms          INTEGER NOT NULL,
  start_ms            INTEGER NOT NULL,
  end_ms              INTEGER NOT NULL,
  duration_seconds    INTEGER NOT NULL,
  domain              TEXT NOT NULL,
  channel             TEXT NOT NULL,
  mode                TEXT NOT NULL,
  source_state        TEXT NOT NULL,
  settlement_reason   TEXT NOT NULL,
  parent_segment_id   TEXT,
  part_index          INTEGER NOT NULL DEFAULT 1,
  part_count          INTEGER NOT NULL DEFAULT 1,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER,
  uploaded_at         INTEGER,
  tab_id              TEXT,
  window_id           INTEGER,
  description_json    TEXT,
  FOREIGN KEY (profile_id) REFERENCES profiles(id)
);

CREATE INDEX idx_usegs_profile_date ON usage_segments_v1 (profile_id, date);
CREATE INDEX idx_usegs_profile_date_domain ON usage_segments_v1 (profile_id, date, domain);
```

#### Migration 005: `stats_v1`

```sql
CREATE TABLE stats_v1 (
  id                TEXT PRIMARY KEY,
  profile_id        TEXT NOT NULL,
  device_id         TEXT NOT NULL,
  date              TEXT NOT NULL,
  timezone          TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  day_start_ms      INTEGER,
  day_end_ms        INTEGER,
  domain            TEXT NOT NULL,
  channel           TEXT NOT NULL,
  mode              TEXT NOT NULL,
  duration_seconds  INTEGER NOT NULL,
  first_seen_at     INTEGER,
  last_seen_at      INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  FOREIGN KEY (profile_id) REFERENCES profiles(id),
  UNIQUE (profile_id, device_id, date, domain, channel, mode)
);

CREATE INDEX idx_stats_v1_pd ON stats_v1 (profile_id, date);
```

#### Migration 006: Audit logs

```sql
CREATE TABLE segment_upload_log (
  id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, device_id TEXT NOT NULL,
  segment_count INTEGER NOT NULL, duration_total INTEGER NOT NULL,
  payload_hash TEXT NOT NULL, inserted_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);

CREATE TABLE stats_upload_log (
  id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, device_id TEXT NOT NULL,
  date TEXT NOT NULL, domain_count INTEGER NOT NULL, channel_count INTEGER NOT NULL,
  duration_total INTEGER NOT NULL, payload_hash TEXT NOT NULL,
  inserted_count INTEGER NOT NULL DEFAULT 0, updated_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
```

### C.4 提议的端点契约

| 端点 | 方法 | 鉴权 | 幂等性 |
|------|------|------|--------|
| `/device/usage-segments/v1` | POST | device_token | `ON CONFLICT(id) DO UPDATE` |
| `/device/stats/v1` | POST | device_token | `ON CONFLICT(profile_id, date, domain) DO UPDATE` |
| `/profiles/:id/stats/v1` | GET | account_token (JWT) | 只读 |

**Segment 上传载荷**: `{ segments: [{ id, date, timezone, dayStartMs, dayEndMs, startMs, endMs, durationSeconds, domain, channel, mode, sourceState, settlementReason, parentSegmentId, partIndex, partCount, createdAt, updatedAt }] }`

**Stats 上传载荷**: `{ date, timezone, dayStartMs, dayEndMs, domains: [{ domain, activeSeconds, backgroundMediaSeconds, pipSeconds, activeByMode, backgroundMediaByMode, pipByMode, firstSeenAt, lastSeenAt, lastUpdatedAt }] }`

### C.5 提议的旧版兼容性补丁

**`workers/src/routes/stats.ts` — `POST /device/stats`**:
将 `DELETE FROM stats WHERE profile_id = ? AND date = ?` 替换为每域名 INSERT/UPDATE（逐行 upsert）。部分 domain 重复上传时保留旧 domain。

**`workers/src/index.ts`**:
在现有 `startsWith('/device/stats')` 匹配之上添加 v1 路由分派（更具体的路径必须在通用路径匹配之前进行）。

### C.6 提议的测试矩阵

| # | 测试 | 端点 |
|---|------|------|
| T-C1 | 插入单个 segment | `POST /device/usage-segments/v1` |
| T-C2 | 重复 segment 上传是幂等的 | 同上 |
| T-C3 | 拒绝无效载荷 | 同上 |
| T-C4 | 无效 token → 401 | 同上 |
| T-C5 | 创建/更新 aggregate | `POST /device/stats/v1` |
| T-C6 | 部分上传时保留缺失的 domain | 同上 |
| T-C7 | 幂等 `ON CONFLICT DO UPDATE` | 同上 |
| T-C8 | 多日 stats 读取 | `GET /profiles/:id/stats/v1` |
| T-C9 | 错误 account_id → 403 | 同上 |
| T-C10 | by-mode 拆解正确 | 同上 |
| T-C11 | 旧版 stats 不做 date DELETE | `POST /device/stats` |
| T-C12 | 旧版 stats 部分上传时保留旧 domain | 同上 |
| T-C13 | Segment audit log 插入 | Audit |
| T-C14 | Stats audit log 插入 | Audit |

### C.7 实施顺序

| 顺序 | 任务 | 文件 |
|------|------|------|
| 1 | Migration 004 (`usage_segments_v1`) | `workers/migrations/004_usage_segments_v1.sql` |
| 2 | Migration 005 (`stats_v1`) | `workers/migrations/005_stats_v1.sql` |
| 3 | Migration 006 (audit logs) | `workers/migrations/006_audit_logs.sql` |
| 4 | 实现 statsRouter v1 端点方法 | `workers/src/routes/stats.ts` |
| 5 | 在 index.ts 中添加 v1 路由分派 | `workers/src/index.ts` |
| 6 | 修补旧版 POST /device/stats（移除 DELETE） | `workers/src/routes/stats.ts` |
| 7 | 部署迁移 + Worker | `wrangler d1 execute` + `wrangler deploy` |
| 8 | 将终端 `enabled` 设置为 `true` | `infra/cloud-sync.js` + `background.js` |
| 9 | 添加 API 集成测试 | `tests/api/` |
| 10 | 对账验证 | 手动 / E2E |

### C.8 风险和未决问题

| # | 风险 | 缓解措施 |
|---|------|---------|
| 1 | 旧版 `stats` 表缺少 `(profile_id, date, domain)` UNIQUE 约束 | 在修补旧版 DELETE 之前添加唯一索引或去重 |
| 2 | `startsWith('/device/stats')` 可能匹配 v1 路由 | 在通用匹配行之前添加精确匹配 |
| 3 | `usage_segments_v1` 可能增长到数百万行 | 按日期索引分区；未来定期清理作业 |
| 4 | `channel` 没有 SQL CHECK 约束 | 在应用层验证；考虑添加 CHECK 约束 |
| 5 | D1 100 行绑定限制 | 每批最多 100 个 segments |

### C.9 Phase 3 Cloud 验证状态（已完成）

**Worker**: `https://guardian-api.william-xia-cn.workers.dev` (Version: `8dd7171e-026e-48d7-85d2-ba0329c31452`)
**D1**: `guardian-db` (5fa9f14b-9242-4996-96ed-35dd3024ba59)
**日期**: 2026-05-06

| # | 验证项 | 端点/查询 | 状态 |
|---|--------|---------|------|
| 1 | 迁移已应用到 remote D1 | `wrangler d1 execute --remote --file=004/005/006` | ✅ 3 tables + indexes |
| 2 | Worker 已部署 v1 routes | `wrangler deploy` → Version `8dd7171e` | ✅ |
| 3 | Segment write | `POST /device/usage-segments/v1` | ✅ inserted=1 |
| 4 | Segment idempotency | 同一 POST 重复执行 | ✅ inserted=0, updated=1 |
| 5 | Stats v1 write (byMode expansion) | `POST /device/stats/v1` | ✅ expandedRows=2 |
| 6 | Stats v1 idempotency | 同一 POST 重复执行 | ✅ upsert confirmed |
| 7 | Audit log — segment | `SELECT COUNT(*) FROM segment_upload_log` | ✅ 4 rows |
| 8 | Audit log — stats | `SELECT COUNT(*) FROM stats_upload_log` | ✅ 4 rows |
| 9 | Legacy `/device/stats` safety | Upload `{a,b}` then `{a}` | ✅ `b` 已保留 |
| 10 | Legacy `stats` table intact | `SELECT COUNT(*) FROM stats` | ✅ 75 rows |
| 11 | Real terminal v1 sync roundtrip | `sync-roundtrip-standalone.mjs` | ✅ segments + stats written, outbox cleared |
| 12 | Account-token read | `GET /profiles/:id/stats/v1` | ✅ 200 with full v1 fields |
| 13 | Auth rejection (no token) | 同上 | ✅ 401 |
| 14 | Auth rejection (invalid token) | 同上 | ✅ 401 |
| 15 | Ownership enforcement | Read non-owner profile | ✅ 404 |

**约束确认**:
- v1 同步默认禁用：`statsFoundationV1SyncEnabled = false`；生产环境中未调用 `setStatsFoundationV1SyncEnabled(true)`
- 未进行历史数据重建
- 未添加清理/保留删除作业
- 未修改 Bilibili 分类
- P.xia 包含验证测试行（domain: `validate-seg.com`, `roundtrip-*.com`, `rt-*.com`, `readtest.com`）— 这些是验证产物，非真实浏览数据

### C.10 受控上线计划

**Step 1**: 为单个测试 device/profile 启用 v1 同步
  - 仅在测试环境中调用 `setStatsFoundationV1SyncEnabled(true)`
  - 验证 segment/stats 行已写入云端并在 24 小时后清除 outbox

**Step 2**: 同一周期比较 legacy stats 与 stats_v1
  - 确认 stats_v1 `duration_seconds` 的求和与 legacy `stats.duration` 匹配

**Step 3**: 监控同步状态
  - 检查 `segment_upload_log` 和 `stats_upload_log` 中是否有错误
  - 验证重试计数未无限制增长
  - 确认 outbox 的 pendingCount 在每次 sync 循环后归零

**Step 4**: PO 批准更广泛的上线
  - PO 审查验证结果
  - 如果所有指标正常，则按受控计划逐步为更多 profiles/devices 启用

**Step 5**: 上线后监控
  - 在初始上线后的头 72 小时内持续监控

### C.11 明确的 No-Go 条件

出现以下任一情况时不得上线或必须回滚：

| # | 条件 | 阈值 |
|---|------|------|
| 1 | 端点 4xx/5xx 激增 | 任何 v1 端点的错误率 > 5% |
| 2 | Outbox 未清除 | pendingCount 在 3 个连续 sync 循环后未归零 |
| 3 | 重复 segment 增长 | `usage_segments_v1` 行数在重新上传同一日期时增长 |
| 4 | stats_v1 差异 | `SUM(stats_v1.duration_seconds)` 与本地 `daily_usage_stats_v1` 之间的差异 > 5% |
| 5 | Legacy stats 回归 | Legacy `stats` 表中的域名在部分上传后消失 |
| 6 | Auth/read 失败 | 任何 v1 读取端点的错误率 > 0% |

### C.12 上线状态（V1-minimal 更新）

| 方面 | 状态 |
|------|------|
| Terminal settlement (Phase 1) | ✅ 已完成 |
| Read path migration (Phase 2) | ✅ 已完成 |
| Cloud infrastructure (Phase 3) | ✅ 已完成并已验证 |
| Outbox + payload builders (Phase 2A) | ✅ 已完成 |
| Legacy stats safety (Phase 3D-1) | ✅ 已完成 |
| Controlled roundtrip (Phase 3F-R) | ✅ 已完成 |
| Account-token read (Phase 3F-S) | ✅ 已完成 |
| **Production/default v1 sync** | **✅ ENABLED for V1-minimal gate** |
| **Controlled rollout approved** | **✅ 已进入 V1-minimal 最小发布路径（legacy 非 truth）** |

### C.13 V1-minimal Cloud Stats v1 minimal sync gate（2026-05-08）

1. `syncNow()` 在监控开启时优先走 `syncStatsFoundationV1(enabled=true)`，将 `usage_segments_v1` 与 `stats_v1` 作为主动同步路径。
2. legacy `/device/stats` 上传路径保留兼容，但不再作为 V1-minimal active stats truth path。
3. 本地新增持久 gate：`statsFoundationV1SyncEnabled`（默认 `true`，可在本地显式关闭）。
4. 本地新增 v1 同步状态键：`cloud_v1_last_sync_at`、`cloud_v1_last_sync_error`、`cloud_v1_last_segment_upload_at`、`cloud_v1_last_stats_upload_at`。
5. `cloud_device_id` 通过 bind/config 响应进入本地持久化链路；缺失时云端仍可由 token 侧解析 device_id，保持幂等上传。

### C.14 生产只读审计记录：T.xia 统计异常（2026-08-05）

本节记录一次只读生产审计结论，用于后续修复排序和历史统计口径判断。本次审计不修改代码、不修改扩展本地数据、不写云端 D1、不重建历史统计。

审计对象：`T.xia` 活跃设备 `Thomas MacBook Chrome`，`device_id=699d81ac-f293-45d8-9698-d7d261647d35`。该设备监控已开启，最近在线时间为 2026-08-05 21:42:40 北京时间。

三层可信度口径：

| 层 | 结论 | 说明 |
|---|---|---|
| `usage_segments_v1` | 可信 | 作为网页真实使用的核心事实账本；T.xia 真实网页使用优先以此为准 |
| `stats_v1` / `hourly_stats_v1` / `target_stats_v1` | 部分可信 | 日统计需与 `usage_segments_v1` 对账；小时和 target 物化统计已发现缺口 |
| `media_segments_v1` / `daily_media_stats_v1` / `hourly_media_stats_v1` | 不可信 | 2026-08-04 至 2026-08-05 的 `cg.163.com` 媒体统计存在残留和不一致，不应用于真实使用判断、配额、处罚或家长结论 |

只读对账摘要：

| 日期 | 网页账本 | 日统计 | 小时/target 缺口 | 媒体结论 |
|---|---:|---:|---:|---|
| 2026-08-03 | 11392s | 11392s | 小时统计少 1543s | 媒体偏高，需诊断 |
| 2026-08-04 | 4240s | 4240s | 小时统计少 833s | `cg.163.com` 媒体统计不可信 |
| 2026-08-05 | 225s | 135s | 日/小时/target 少 90s | 媒体账本严重异常 |

关键异常：2026-08-05 `cg.163.com` 出现一条 `foregroundVideo / study / mode_effective_boundary` 媒体段，时间为 00:00:00-13:05:16 北京时间，`duration_seconds=47116`。同日没有对应的 `cg.163.com` 网页账本使用，因此该媒体段应视为 stale open media session 被 mode boundary 放大的异常，不代表真实网页使用。

客户端日志证据显示该设备在 2026-08-04 至 2026-08-05 反复出现 `Resource::kQuotaBytes quota exceeded`，并伴随 `timing_dispatch_failed`、`settlement_failed`、`checkpoint_health_write_failed`、`cloud_sync_failed`、`cloud_usage_segment_upload_failed`。这说明本地 `chrome.storage.local` 配额压力会连锁影响 timing dispatch、settlement、checkpoint、cloud sync 和媒体 session 关闭。

后续修复方向单独规划：优先处理扩展本地存储配额止血、V1 outbox/client logs/media ledger 清理、媒体 open session 关闭，以及必要时的历史统计只读对账和人工确认修正。历史异常媒体数据在修正规划前只标记为“不可信 / 待修正”，不得直接删除、裁剪或覆盖。
### C.15 P0 修复口径：本地 V1 存储配额止血（2026-08-05）

本节定义本轮 P0 修复的工程边界。目标是保护后续网页真实账本写入和云同步稳定性，不在本轮修正历史云端统计。

修复原则：

| 优先级 | 处理对象 | 规则 |
|---|---|---|
| 1 | 网页原始账本 `usage_segments_v1` | 最高保护级；dirty/未上传数据不因普通配额压力删除；已上传本地副本在跨北京时间自然日后清理，长期事实由云端 D1 保存 |
| 2 | 网页统计与 outbox | 保持与原始账本同步；清理过期、孤儿、重复和已无本地 segment 的 outbox 项 |
| 3 | 媒体账本 | 独立诊断账本；保留期低于网页账本，配额压力下优先清理已上传或过期媒体事实 |
| 4 | 诊断日志 / trace / checkpoint health | 最低保护级；配额压力下优先裁剪，日志不得拖垮业务落账 |

本轮实现范围：

1. 新增统一本地存储维护入口，按小时 `daily_cleanup` 执行 V1 清理。
2. 清理 V1 usage outbox 中超过保留期、缺少本地 segment、或重复的 `dirtySegmentIds`；同时裁剪 retry/error metadata。
3. 为媒体 segments、媒体日/小时统计和媒体 outbox 增加保留期清理，默认短于网页账本。
4. 在 cloud sync 前执行轻量存储维护，避免已经接近 quota 时继续追加日志/媒体/outbox。
5. 配额压力下优先裁剪 `client_logs_v1`、`__timingTrace`、`timing_checkpoint_health_v1`、媒体 facts / frame facts 等诊断或瞬时状态。

明确不做：

- 不删除或重写云端 D1 历史数据。
- 不重建 T.xia / P.xia 历史统计。
- 不改变网页计时结算模型。
- 不把媒体秒数用于真实网页使用判断。
## 附录 D：参考

- `docs/DESIGN.md` §1.3.7 — 原始用量统计与分类解释分离原则
- `SITE_ACCESS_POLICY.md` — 五类网站分类规则
- `core/event-log.js` — 当前 event-log 实现（24 小时窗口）
- `infra/cloud-sync.js` — 当前 `uploadStats()` 和 `getStatsRange()` 用法
- `workers/src/routes/stats.ts` — 当前 Worker stats ingest（date-level DELETE + INSERT）
- `workers/src/routes/sessions.ts` — 当前 R2 sessions 上传（未索引，非 segment-level）
- `workers/src/routes/compositeSessions.ts` — Composite-only session 上传（非通用）
