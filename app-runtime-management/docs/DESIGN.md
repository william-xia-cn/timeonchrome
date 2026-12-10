# App Runtime 技术设计

## 云端共享配额读取交付核对（2026-12-11，不启用执行）

本节固定本批核查边界，基于 `master@c1ec156a42c2abd217f787a2ad62d40e1e2d19c9`／契约 1.58.2；不修改下述协议、原账、配置、统计物化或扣费算法。

| 入口 | 当前契约及职责 |
|---|---|
| Guardian 设备 `GET /device/shared-access/v2` | 由设备鉴权定位孩子，读取唯一 `profiles.config`，返回 V2 策略；调用者不能选择另一个孩子。 |
| Runtime 机器 `GET /v2/machines/shared-access-policy?schemaVersion=2&localUserId=…&assignmentVersion=…` | 机器鉴权及当前受保护用户分配定位孩子，经 `ComputerUsageService /readSharedAccessPolicy` 读取同一 Guardian 投影；读后再次核对绑定，返回 `{policy}`。缺少／非 2 的 schemaVersion 返回 400，不隐式返回旧版。 |
| Runtime 机器 `POST /v2/machines/source-statistics?localUserId=…&assignmentVersion=…` | 请求体使用现有 `schemaVersion:2`、source、scope、fromDate、toDate。应用读取已发布应用统计；网页读取 Guardian 既有网页统计，机器网页请求仅接受 scope=all；应用排除自身按已有认证来源规则处理，不由调用者伪造来源。 |
| Guardian `ComputerUsageService /readSourceStatistics` | 仅通过现有内部 Service Binding，检查家庭／孩子所有权与完整响应范围，不新增公开接口。 |

统一策略包含 revision／effectiveAtMs、七天 dailyMinutes／timeWindows、weeklyRestMinutes、autonomy、forcedUsePolicyV1、downtimeConfig；学习／复合／休息时段是同一份孩子配置。`SHARED_ACCESS_EXECUTION_ENABLED=false` 时即使配置意图为 shared，读出仍降为 shadow；读取成功不是执行许可。“其他”是展示桶，不扩展现有三项配额字段。

只读来源结果保留原单位（整数秒）、统计截止、读取时刻、完整性和原因码；各来源独立，不能将一个来源的缺失补为零，也不能为另一来源重算用量。现有范围、身份、重复读取及输入不变测试继续复用。

新增 `tests/unit/shared-access-cloud-chain.test.js` 将实际 Guardian 配置读取／投影、实际内部 Binding 与实际 Runtime 路由串联，只有数据库／机器鉴权使用合成替身；覆盖完整字段一致、执行关闭、版本刷新、旧 Mac 无 schemaVersion 请求拒绝、跨家庭／用户、改绑／撤销、非法上游及不可用响应。该用例不是生产机器鉴权或 Mac 实机验收。旧会话工作树验证时通过 `TOC_CLOUD_SOURCE_ROOT` 指向固定主线隔离副本；正常主线直接运行，不读取其他工作树草稿。

已有 Mac 固定消费证据仍使用旧 `GetSharedAccessPolicyAsync` 请求／模型，须由 Native 同时适配显式 V2 请求、完整响应解析及下游消费，不能仅加查询参数，也不能由云端放宽校验替代。本批不改 Mac，不启用提醒或强制执行。

生产版本、固定来源、复用 CI 与本次聚焦结果统一见根 `TASK_BOARD.md` 同日云端收口条目；不以契约包版本高于某次部署直接推导需要重新部署。

### Native 禁止策略：来源、协商与映射核对

本节为 2026-12-11 只读实现核对，不改变产品规则或真实配置。云端固定基线 `86b2deab1c2ccb3ed96fcd30469932f38094a3c6`；上述禁止路径的 v2Repository、productBlockPolicy、programInstances、appPolicy 及 application-classification 契约相对已部署 Runtime 来源 d3a0652 逐文件无差异。Mac 现场依据为原 Issue #12 固定报告 `a656fdb7202d82065c287bdd99a41a1521a24138`，客户端由 Native 原会话核对候选源码 `43df26c55cbb04ef04862905d163a5cf6bc38de5` 的 `agents/macos/src/TimeWhere.Daemon/MacOSMachineRuntime.cs` 和 `agents/windows/src/TimeOnChrome.AppRuntime.Infrastructure/MachineRuntimeApiClient.cs`。不将历史现场快照当作本轮生产重读。

| 环节 | 现有实际路径与边界 |
|---|---|
| 新执行策略保存源 | `v2Routes.ts` 的 `/v2/module/program-instance-catalog` → `programInstances.ts:saveProgramInstanceCatalog`，家长鉴权、家庭／孩子归属及 If-Match 后，从 V4 `bindings[].products[].classification=blocked` 编译 `programInstanceExecutionPolicy`。目录、审计与孩子策略原子保存，并增加机器 desiredPolicyVersion。 |
| 编译 | `productBlockPolicy.ts:buildProgramInstanceExecutionPolicy` 输出 catalogVersion 与 blockedProducts；确定归属依赖实例映射。Windows 独立强化线索仅保留已批准范围，不把 Mac 名称或未验证签名变成执行授权。 |
| 普通应用分类 | `appPolicy.ts` 的 nativeApplications 局部保存保留原执行策略；普通保存也保留已有 programInstanceExecutionPolicy，不从单个 nativeId 的 blocked 分类编译该新字段。不能以界面“黑名单”文字证明新执行载荷已生成。 |
| 能力协商 | `v2Repository.ts:recordMachineHeartbeat` 允许 `program-instance-execution-policy-v1`；`getMachinePolicy` 仅在机器已声明该能力时保留新策略。未声明会从接收投影删除字段，不修改保存记录；ETag 包含能力集合。Mac 0.1.64 当前 heartbeat 尚未声明它。 |
| 旧路径 | `buildProductBlockPolicy` 的强／疑似匹配编译仅处理 Windows selectors；旧空 entries 不证明 Mac 应获得新策略。Mac 已有无新策略时的精确 runtime／强 package 分支；新策略明确 clear 时不允许退回旧禁止。 |
| 实例映射 | `application-classification.ts` 现有 Mac 确定规则支持已验证 binaryHash，或已验证 signerKey 与 signingIdentifier 组合；Bundle ID／显示名称不能独立充当该层强规则。`listChildProgramInstances` 要求映射 catalogVersion 和 evidenceRevision 与当前值一致。 |
| Steam 现场依据 | 固定 Mac 报告记载：新策略缺席、旧 entries 为空、精确 runtime 禁止未命中、Steam unresolved；严格签名失败但 binaryHash 可用。明确审核的精确哈希规则可使用现有映射机制，无需放宽签名校验；本轮没有创建规则或重新归类。 |
| Santa／网站规则 | Santa 是 `native-app-control` 的另一套应用、时段和 BINARY 规则；固定回报 d342740 已证明 Highball 及两引擎走该模型，原 Steam 规则不变。它与网站黑名单均不会自动成为上述 Runtime Native 执行输入。本轮没有迁移、联动或重复派发 Santa。 |

最小接续顺序：先贯通 Mac 共享 V2 的请求／完整模型／缓存／shadow 只读消费；禁止策略另行只读返回“保存源与版本 → heartbeat 能力 → 实际载荷 → 当前映射／证据修订”四项结果。只有输入、协商、映射均满足既有条件，才能讨论后续执行验收。当前未授权真实规则变更、安装部署或开启共享；云端补验不能代替 Mac 消费测试及实机验收。


## 2026-10-16 Windows共享实际执行接线

缺源执行容错（PO已确认）：共享来源无有效结果且无同孩子同周期缓存时，统计仍标记不完整/未知，不生成假零余额。访问判定保留并优先执行已知黑名单、停用时间、对象限制及已知已达硬上限；无法证明额度耗尽的部分允许使用并提示共享用量不完整。网页与应用使用相同顺序，独立正常进入确认/已知时段等可确定规则不因此取消。恢复时只替换同来源结果，不累加缓存或另写贡献账。

本批共享核算采用现有分域整数秒统计：网页保留权威桶，应用使用排除特殊应用后的分类；新自主度路径不把复合／未归类超额转成娱乐。旧调用的借用语义保持兼容，新调用显式选择独立分类核算；统计和原账均不改写。先在现有source-statistics契约纯函数补齐新入口及对照用例，再由新策略能力消费者接入，不将函数通过当成执行已启用。

实施核对：同范围网页600秒＋应用600秒；应用复合超额仍留复合；网页已有娱乐桶原样保留；特殊应用和other不贡献三桶；缺失来源仍返回未知剩余；重复读取、更正下降和跨孩子拒绝。仅跑契约build与source-statistics专项，后续真实调用接线另验。

统一策略新增显式V2能力，保留V1协议。V2复用原孩子配置中的daily/weekly额度和分类时段，直接携带forcedUsePolicyV1、autonomyConfig的三个确认开关/超时动作以及downtimeConfig，不新增可写源。旧提醒阈值不进入V2。缺少forcedUsePolicyV1返回null，不能冒充新能力已启用；配置无效拒绝投影。仅每日/每周休息使用超额上限，其余兼容字段仍传输但执行忽略；总超额确认关闭时所有额度到线阻断。schema/stage仍须由云端已有rollout及执行开关共同限制，投影默认legacy，不自行开启共享。

下发接线：机器现有shared-access-policy读取显式schemaVersion=2才请求V2，缺省保持V1；Guardian内部Service Binding沿用已授权孩子范围并携带同一版本选择，不新增鉴权体系。网页设备入口使用/device/shared-access/v2，沿用原设备归属校验且不接受调用者childId。两种版本均从同一profiles.config投影、受同一rollout和生产执行开关约束；V2响应严格验证后交消费者，失败不降级为新能力。

V2机器配置在跨Worker读取返回后再次核对当前分配；请求期间改绑/撤销保护时拒绝旧响应，与现有分域来源读取的迟到响应隔离一致。

共享提醒运行时V2：同机Service唯一仲裁，原lease/序号/可见ACK/60秒规则复用。浏览器活动携带当前完整policyIdentity、study/composite/rest/other桶、原因集合、同活动单调累计forcedUsageSeconds及可空独立roundId；不传孩子/用户/URL/进程。计数仅为执行进度，来自当前确认强行使用上下文，不取云端日账差额、不写入统计。首消息仅建立基线，重复/旧序号不推进，活动/连接/身份变化重建基线，累计倒退拒绝；应用/网页由本机前台证据互斥选取，同一时段不双加。租约过期或锁屏不补失联段，恢复首消息重建基线。

两端实际接点复核后的最终简化取代上一段sender计数字段：浏览器不发送forcedUsageSeconds；Service以本机单调时钟对合格活动做OR，成为唯一提醒进度权威。活动由网页既有ACTIVE/强媒体资格产生，不能仅凭前台聚焦；presentationEligible只控制呈现。Service在状态改变前先结算至租约有效边界，断连/锁屏/失效停止，重启换boot仅重新锚定、不补离线；所有tick和活动更新串行/原子执行，已结算区间不重计。原有网页媒体容错不修改。State返回Service累计forcedUsageSeconds和confirmedAtUsageSeconds供文案显示；规则/原因变化影响进入确认，不重置本机累计。

重连回复显式确认已撤销本次请求携带的独立roundId后，控件才能把调度交给Service；旧动作令牌随本地独立轮次撤销。State V2携带完整policyIdentity、原因及entry/repeat，ACK/resolve绑定其schema、round/reminder/delivery/revision/stateRevision；不能经V1处理器解释。强制结束只由Service本地超时/硬限制决定，主动结束仅正常关闭，未送达不算用户超时。具体纯协议验证完成后由两端接到现有真实Presenter/Closer；不因DTO存在宣称联调完成。

State查询V2显式为getSharedReminderState payload {schemaVersion:2,date}；旧{date}仍走V1，不凭Host能力猜版本。State不重复保存日账/余额展示，展示读取同policyIdentity下现有配额读模型；State累计与确认基线仅用于本机再次提醒时长。V2严格校验日期/额外字段，不允许客户端选择孩子或用户。

正常进入受限娱乐的确认使用独立原因restrictedEntry，不能借quota/timeWindow原因伪装超额；仅该原因不构成强行使用计时资格，不推进强行使用调度钟。它复用统一进入确认界面与Service本机轮次，是否要求确认来自原restrictedEntryConfirmationRequired。

新强行使用确认按已批准10/16自主度决定固定：V2统一文字确认entry/repeat可见60秒未完成确认，结束当前访问，可重新申请；旧softReminderTimeoutAction不能让该路径自动继续。经实际控件forced-use-prompt与10/16/10/15决定复核，V2 State固定timeoutAction=end（包括同轮restrictedEntry）；旧超时配置字段仅供兼容，V1旧行为不改，不能将V1继续语义带入V2。

首次进入确认发生在网页ACTIVE之前，活动V2新增status=pending-entry：保留桶、规则scope及非空原因，可申请/呈现确认，但不产生调度钟进度。active仅用于实际计时资格，inactive清除原因和scope。暂停媒体且无实际活动时也可用pending-entry保持确认上下文而停止计时；不得为显示提醒伪报ACTIVE。两端必须验证待进入→确认→实际活动无循环依赖。

新身份动作诊断复用现有programInstancePolicy心跳字段及runtime_program_policy_status_v1的JSON存储，新增schemaVersion2报告：用户/分配、configurationVersion和可空latestResult；结果沿Native真实resultId/sequence/configurationVersion/nativeId/outcome/reasonCode。没有结果表示未知，不把已发送快照或策略ACK当动作成功，不拿catalogVersion冒充配置版本。归属仍由认证机器和当前分配核验；读取同家庭，配置版本已过期或机器离线时保留实际历史结果并标明状态，不能冒称当前配置执行成功。无需新表/迁移，旧schema1报告保持原义；不在本批构造历史动作记录。

PO明确新旧配置优先级：同一目标已有明确Native应用身份配置时采用它，包括显式非blocked覆盖旧产品blocked；新配置不存在时才继承旧配置。不得叠加两个可写配置源，也不得迁移或改写现有管理键。

## 2026-10-16 独立应用统计上传改接：已查实的断点及实施边界

Windows 2.6.57 本机统计已从原账同行固定应用身份读取；现有上传仍沿旧计算和独立身份投影，不能以本机通过推定云端一致。本轮接续只打通独立应用统计，不推进共享。

已核对双方真实代码：LocalApplicationStatisticsReader 在同一事务生成固定身份日／小时、分类及应用用量；当前输出丢弃了已算出的 ApplicationUsage。ApplicationAccountWire.FreezeSeconds 和现有 uploader 可复用单一 manifest/chunks、哈希、ACK 和重试，但旧 subjectKey 合法域不容纳本机合法的带点或超过128字符 NativeId，旧名称上限也小于本机512字符；旧算法能力白名单和完整性冻结条件会拒绝此来源。不能截断或哈希改造应用身份，不能借旧算法名改变 subject 含义。

实施方向：从同一已验收日生成结果冻结一份整数秒统计，包含总量、分类、固定应用身份的日／小时及同版特殊应用用量。原样保留身份和实际小时分类；名称仅为展示，不重新识别。沿用来源范围、单调修订、不可变分块和版本替换；有效已知用量及缺失原因一起上传，不因已排除的错误旧记录阻塞整个来源。分类或特殊属性未知不冒充零或完整。新算法须显式协商，生效后旧生产链不能覆盖新结果。

云端常规读取这份统计，不等待原账重算、身份字典到齐或第二份身份投影。家庭／孩子／机器／用户分配校验、结构、哈希和防重复保留。跨机器身份保持来源作用域，不按同名合并。原账、计时、现有分类配置、管理键和阻止键不改。具体契约差异与 Native 输出逐维度核对后集中实施；本节不是已完成代码、上线或实机一致的证据。

现有页面读取外壳保持兼容，应用列表直接展示固定NativeId对应名称和管理target；新上传没有独立程序实例明细，因此兼容instances数组为空，不把同一应用列表复制为“基础程序实例”再展示。0秒真实入口可保留空分类标签，不伪造历史未知分类；正秒仍要求实际标签。来源在接收新算法后按既有不可变清单持久退出旧生产格式，旧高修订不能重新夺取权威；其他来源独立。

验证仅覆盖本机输出与冻结统计逐维度一致、合法身份字符／长度、部分有效结果、较高修订用量下降、重复上传及云端正常读取；不跑无关全平台测试。不新建分支／工作树，不安装、生产部署或执行 migration，不启共享。若现有防旧账回流触发器必须兼容新算法，单独列明精确变更和生产发布范围，不绕过触发器。

本批源码验证：契约1.50.0 build、兼容及usage-account回归通过；Worker直接接收发布读取87/87、typecheck及Wrangler4.127.1本地dry-run通过；现有页面时间适配器11/11通过。两份Native实际生成的脱敏合成载荷（3秒partial/0秒complete）经真实接收入口、发布及页面适配后，全部日/小时/分类/应用行、ApplicationUsage和清单hash保持一致。仅鉴权测试外壳短user映射为HTTP要求的合法脱敏来源，清单未改。0024源码只扩展现有表触发器兼容并防止切换来源旧高修订回流，无新增数据表或数据清理，尚未生产执行；Native最终56项专项通过，部署安装及真实现场端云一致性仍未验收。

CI补充：PR283同步master后范围检查与页面通过，Worker336项中334通过、两项能力响应精确断言未包含新算法/能力。只同步Windows/macOS鉴权测试的预期能力列表，不改产品逻辑；对应测试另行复验，不把首次CI失败隐去。

## 2026-10-15 Chrome窗口接线补齐（2.6.54已安装，新身份/既有特殊属性/端云读取通过）

最终本批实证覆盖下方待核状态：PO另行批准一次v2只读UAC后成功，SQLite52ms/20秒预算；4点新Chrome Service事实元数据全部identified/guard且捕获代际完整。实际安装54解释器确认旧键选择成立、同孩子配置376、confirmed产品映射1、specialApplication=true，无分类/已解析规则故合法unclassified，无解释错误。Chrome对象revision3及当日Native投影revision38 hash、所绑base hash/received与精确ACK均通过。原账/配置/源码未改；原v1失败文件保持，没有自动重试。

与两站同base读取22705秒及Chrome92秒一致结合，当前新观察身份→Service分类/特殊解释→身份统计上传→云端页面采用已通过。整日投影partial仍如实保留，普通3505秒/特殊61秒为所有对象日聚合，不能将61当本次Chrome独有贡献或把92秒全扣除。未验证整日全部身份、所有PWA真实窗口、新身份限制执行或共享，不以这些遗留扩大本批再制包/安装。

实测状态覆盖下文等待描述：普通Chrome同实例/窗口的新观察已由dynamic转为identified，封版nativeId及browser guard有效。两站同基础revision与结算截止23:06:33.834读取22705秒，原生Chrome92秒及两个旧dynamic1293/33秒一致；这是当日已发布投影，不冒充本次3分钟新增。Service分类/特殊属性实际解释与本机精确ACK仍未核实；一次只读UAC辅助诊断失败，无自动重试、产品或配置修改。

本轮发现的读取过渡风险单列：readNativeApplicationUsage对当前base没有可读Native投影时返回null，readApplicationIdentityUsage再读旧目录产品投影，之后Native投影可读时换回原生target。真实出现旧目录Chrome6050秒与新身份明细92秒先后呈现；二者来源语义不同，不能按显示名称对比或混加。相近时点两站同revision已一致，不据首次差异断言部署错版。当前只记录该读模型回退风险，未修改接口、原账或现有配置，特殊应用贡献尚未通过真实验收。

集中源码Native450b0d3已提交推送，70项聚焦及22份固定1.49合成输出通过；唯一内部2.6.54候选核验并原地升级退出0，11组件及18表保留通过。原事实/冻结版本/配对/配置保留，未部署云端或迁移；下述代码语义已安装，但当前仍等待本轮普通Chrome自然使用后的新观察实机核对，不以安装或合成测试替代实际端到云结果。

本批与ed7042c分类兼容修复集中交付，不逐零件制包。现有封版普通浏览器的exact窗口AUMID与browser-image规则共同证明同App正常窗口时，不应被“任意窗口规则已命中”自身排除；其他App/PWA选择仍优先，不因同EXE合并。实际两个本机Chrome捕获窗口的PKEY5读取成功，但不等于旧默认窗口值；进一步只读核对同窗口PKEY2及配对显示名PKEY4，程序exactimage、会话/PID/StartTime前后相同，窗口AUMID与重启属性中的Profile按Chromium公式精确重算一致。此证据仅覆盖这两个窗口，不推断所有渠道或未知窗口。

生产接线优先沿用现有窗口身份及封版规则；Profile变体必须是本次窗口的正面精确匹配，不能用名称、Chrome前缀、空参数或“进程无app-id”替代。新增属性读取放入有界后台单worker；缓存只保留最小证明及窗口/代际/规则/AUMID有效性依据，不留完整命令、Profile原值、URL或目录，不新增持久或上传字段。读取失败或过期只使身份暂未知，不改原始计时主体、CanAccount、分段、整数秒和基础统计。兼容旧配置时，只有正面browser guard证明存在才允许其同App窗口依据附加，不让独立PWA继承宿主。

修复后正常命中原声明Chrome nativeId的后续观察按同一对象生产侧元数据与身份统计；历史dynamic对象和已有target配置不迁移，不按同名重写历史。特殊应用属性继续读取现有配置，分类/普通/特殊贡献的消费者不新增另一套角色标志。先源码和相关回归，后固定干净源码单一最终候选及实机核对，不以只读窗口证据或mock代替安装后链路通过；原账和现有配置不变，不部署云端、migration、R2或共享。

## 2026-10-15 集成发布与真实核对结果（覆盖下方旧实施状态）

兼容1.49及0023已由master6866059、production38722867636发布到Runtime/Guardian/两套Pages；Windows2.6.52源码9ed29b9已安装。对象97项精确ACK、同孩子配置读取及主站真实目录通过；未修改现有家庭配置。身份投影虽完成精确基础manifest绑定及ACK，但实际0身份行，NATIVE_SETTLED_TOPOLOGY_UNAVAILABLE，整体身份统计归集未验收通过。

已定位Native派生消费者在处理身份元数据之前无条件复用ApplicationSettledTopology严格完整秒网格；原账合法的不足一秒尾部及不同相位可触发整日不可用。最小修复仅允许已有无重叠且可证明身份的原段按既有DurationSeconds/Hours归属；真正重叠才要求可证明拓扑，不可证明部分保留局部unknown。原账、基础整数秒/小时算法、上传、配额与云端契约不改，不从名称或历史集合猜配。实际修复、候选及再次实机结果另记，不以当前发布完成冒称问题已修复。

上述修复已由Native e5e6cf0完成，38直接专项及10份官方投影互操作通过；内部候选2.6.53已安装且原账/18表保留核对通过。本次UAC只读核查成功，投影revision7已received且含583/25秒身份行。主控制台真实GET读取已发布基础18254秒、截止20:46:30.621；三条带machineId/nativeId目标的Native行583/32/25秒与DOM一致，独立Runtime页亦实际显示非零身份明细。固定已发布范围的身份明细链路已通过，不再以本机更新中尚未发送head的版本匹配阻断它；不代表全日所有身份或分类完整。

分类兼容仍存在断点：缓存376无显式新target配置，InterpretLegacy先验证SelectsExecutableObject，再读取旧Child策略；后者要求identified且所有选择证据均在两项EXE标签白名单内。动态Chrome不满足该选择条件，ChatGPT已有identified+专用路径+OS AUMID组合也会被All白名单拒绝。本轮没有逐点导出，不能断言每个当前段的具体证据组合；不按名称推断、不直接改策略、不把historicalUnknown误称为旧周数据。ordinary/special与缺身份、估算部分保留未验证状态，未知不当零；后续兼容修正须单独核对PWA与独立EXE边界。无需为本轮验收再次部署、安装、扫描或追加UAC。

## 2026-10-15 本机应用身份统一管理接线（当前实施边界）

兼容增量1.49.0集中包含独立对象POST `/v2/machines/applications`、原scope配置GET `/v2/machines/applications/config`及基础统计清单下的PUT `native-projection`，能力`native-application-management-v1`仅说明以上数据接线，不能声明限制已验收。对象ACK保持原scope并逐项返回nativeId/revision/payloadHash，发送方仅对精确冻结版本及hash清队列。item使用共同canonicalUsageAccountJson与SHA256，扫描固定向量见契约native-application-management.vectors.json；旧1.48包不覆盖。身份统计NativeApplicationStatisticsProjection以baseManifestHash关联原有不可变秒清单，configurationVersion仅诊断，不能把旧策略水位变成时长可用门槛；统计行不携带显示名称、余额或新增身份ID。

云端实现状态：专项0023仅建立独立对象元数据及身份派生投影表，未执行生产迁移。对象主键为Child／Machine／localUser／assignment／nativeId，同target不同用户版本独立，不互相覆盖；家长目录按target归并，不合并跨机器同名对象。配置仍保存于既有app-policy，旧PUT遗漏新字段时保留；新配置通过单独机器GET下发，旧严格机器控制载荷明确剔除新字段。身份投影只校验来源、结构、哈希和基础秒边界，不等旧catalog确认或重算原账；部分身份元数据仍显示已知身份秒，基础总量保持。名称修订进入展示版本而不改身份或时长。

新身份配置保存的隔离路径仅接受nativeApplications、classifications、quotas、timeWindows四个既定字段，且后三域必须与原值一致（时间段可省略）；只要传入任何其他字段或旧域变化，就不能进入此路径。因此不会静默丢弃内部目录、产品投影或执行策略更新。此路径保持旧投影逐值不变，不重新匹配旧目录；仍保留原Child版本、审计与机器待同步通知。公共时间配置变化继续明确拒绝。

管理组件已实际读取独立对象目录、按同target保存分类／特殊容器／单应用日限，旧目录保留兼容入口，不按名称自动迁移旧配置。缺少新配置显示沿用原配置，不自动改成未归类或解除Firefox。原有封锁强制消费者本批不改；保存、ACK、接口成功不能被称作实际限制通过。两套云端页面复用同一组件与display统计读取，新增字段不要求浏览器重新归集。

主控制台真实入口还经过Guardian管理代理白名单；同批增加`applications`只读路由，仅允许childId/offset，继续使用原家长鉴权与Service Binding，不接受机器写入路径、任意目标或额外查询。身份配置仍经原app-policy的If-Match写入，不新增配置写入口。此代理改动未部署，生产范围必须如实包括Guardian，不能声称仅改独立站即可让主站生效。

本地证据：契约构建及新旧兼容、云端5个相关文件92/92、typecheck、Runtime dry-run通过；页面knowledge/component/policy/time聚焦通过。独立无登录浏览器仅loopback合成数据完成动态身份保存，桌面1440与移动390布局目视通过、无横向溢出（PASS_WITH_MANUAL_EVIDENCE）；未连接生产家庭。源码、生产迁移／部署、Native安装和真实联调分别登记；本轮尚不具备后者证据。

本批集中修正两处已证实断点：对象登记不能依赖文件捕获／实例登记；统计不能从实例累计身份集合选择当次身份。新增独立对象元数据传输及身份统计投影，原1.48命名传输不改义。对象登记按现有Child／机器／用户／分配作用域分别单调修订，Service汇集该作用域生产者后冻结版本；不同来源版本不互相比较。扫描声明标记scan，运行识别标记runtime，不伪造规则命中或用量。退出进程、缓存淘汰不撤销对象。

策略继续唯一保存于现有孩子app-policy，增量nativeApplications按{machineId,nativeId}配置分类、特殊应用属性及单应用日限；旧请求遗漏该字段时保留，空数组才明确清空，不迁移旧Firefox配置。机器按当前受保护分配读取本机器的配置；身份登记与策略ACK均不是执行验收。Native在接受真实前台消息时，把当次身份附加元数据持久关联既有fact/session/epoch，投影只引用已结算基础统计，不改原账、时长或切片。缺失历史元数据不从8192点缓存猜补；基础用量保留。

检查清单：契约与独立登记→当前孩子目录与配置读写→Native事实元数据与身份投影→云端投影接收读取→管理／统计页面同对象。只运行身份、策略、投影和页面相关测试及typecheck；新元数据结构仅本地隔离验证，不执行生产迁移、安装或部署，不发中间候选。

PO最新确认：Native已有应用身份就是唯一管理对象；identified、dynamic-registry、dynamic-process仅说明取得信息的方式，不是管理资格。跨机器复用和合并延后。当前1.48仅命名上传不能作为最终管理方案；既有原账和实例基础统计继续保留。

本轮对象引用沿用已有machineId及nativeId，孩子配置与授权以Child ID划定范围；不根据名称生成身份，不额外生成第二个管理ID，不以Windows用户名作业务归属。机器作用域用于避免未经批准把不同机器上的裸nativeId合并。名称、识别状态、依据及已登记实例引用是该对象的属性；名称变更不改变ID。

Native单次前台观察已有唯一ApplicationIdentification，实例累计登记集合则可以包含多项身份。统计和当前执行必须使用原观察ref对应的当次身份；不能取累计集合第一项、按identified优先或把共享宿主全部时间复制给每项身份。当前观察关系属于身份元数据，不写入或改写原始用量；无可靠历史对应时保留基础用量，不猜造身份时长。

云端直接接纳经现有机器／用户／分配鉴权的Native对象和实例关系，管理目录不得再要求云端ownershipRules重新确认；统计名称、分类配置和策略目标引用同一对象。身份登记本身不自动设置分类或封锁。动态对象亦可由家长配置；实际动作继续核验当前受保护用户、观察代际、文件及进程，并保留关键系统进程保护，不能把信息较少解释为任意进程匹配授权。

已有productId、分类及Firefox强化配置不能按名称重写或扩散到全部动态对象。兼容对应只能来自已证明的现有实例关系；没有等价依据时保留旧配置，不猜补。旧格式对旧客户端保持真实语义，新消费者不再以旧产品映射完整或confirmed为管理前提；同一次观察不能被兼容分支与新分支重复执行。公共契约的最终增量须在Native当前观察关联实现核对后集中固定，不单方修改1.48冻结载荷或假报新能力。

首个云端消费者复用现有实例与目录GET，增量返回applicationObjects：每项target={machineId,nativeId}，presentations保留该对象的名称、状态与依据集合。target是原身份及既有机器作用域的引用，不是新ID；Child ID沿用响应父范围，不复制进对象定义。只从已鉴权、当前有效分配的登记生成对象，不读取原账或重新识别；identified与两种dynamic均进入对象集合。相同机器同nativeId去重，改名只增加展示信息，同名不同ID／机器不合并。实例分页中的对象可再次出现，消费者按target去重；完整目录在云端统一去重。当前实例属于哪个对象仍须实际观察关联，不能从该集合选择或用于复制时长。

本批数据源码已接通本机对象、事实身份元数据、云端登记／目录、孩子配置与统计消费者。Native固定提交d7a1bf0加9ed29b9；后者修复新配置缺项误认普通应用的问题，只沿同次已验证旧EXE身份及非共享宿主选择证据复用旧分类／特殊属性，独立PWA不继承Chrome。缺桥只保留有效身份明细及基础秒，不强造普通贡献，不新增Chrome角色字段。当前日／周按最新有效配置，旧周不回填。

源码一致性核对为Matched：明确／动态对象同等管理、当次选择不取累计集合、机器／孩子／用户隔离、旧配置键保留、原账结构及整数秒不改。Native最终兼容专项29/29及6份官方投影互操作通过，非空v4原账逐条canonical一致；原131/59证据仅用于未改部分，不累计为新的完整实机证据。新身份blocked／日限强制执行不在本批数据范围，当前仅保存及只读决策，已在页面明示。生产0023、Runtime／Guardian／两套Pages部署、最终Native候选安装及真实联调均未执行；跨机器、Mac及共享仍不纳入完成声明。

## 应用身份目录转换入口（2026-10-10，本地实现，未切换生产）

既有 `GET /v2/module/program-instance-catalog` 在 `state=legacy` 时附加 `legacyCatalog`，内容是当前家庭的完整有效目录（包括内置产品及全部孩子绑定），不是当前孩子策略的裁剪结果。保留原有 `state`、`catalog`、版本、ETag、家庭鉴权与 `no-store`；两次读取版本不一致返回 `409 APPLICATION_KNOWLEDGE_CONFLICT`，不拼接不同版本。

管理页只从该完整目录生成 schema 4 草稿，保留产品、分类规则及孩子配置。精确文件哈希、完整 Windows AUMID 和同口径文件系列可转换；不能证明等价的旧条件完整列为待核验，不按名称猜配。既有云端预览执行正式匹配器但不保存映射；存在未转换项时按钮和保存处理函数均拒绝提交。读取、生成草稿和预览不改变旧目录，不能视为正式迁移完成。

目录保存与执行切换是不同环节：现有保存只写目录与审计，不同步改写旧 `child_app_policy`。Windows 新实例执行一旦接受即与旧执行互斥，空引用、撤回或租约到期不会自动恢复旧执行。旧疑似匹配规则会阻止整个当前用户的新实例决定；已切换用户收到空决定时也不恢复旧规则。因此正式切换前必须核对需保留的封锁映射、旧策略及实际客户端模式；不能以能力标识、保存成功或空决定证明既有封锁已迁移。Mac 旧消费者另列，不能由 Windows 结果代替。

### 执行接线修订范围（实施前，未启用）

保留 PO 已批准的双线索强化封锁原语义，不将其命中写成产品归属。新版目录为唯一配置源：确定归属继续使用云端实例映射；独立强化执行仅取当前孩子 `blocked && enhancedBlocking` 产品的既有 `suspectedMatchers`，复用现有机器策略传输，不向统计上下文增加执行字段。原拟直接复用 `ProductBlockPolicyV1` 的方案经实际接收器核验不能成立，不能将其 `associationVersion` 静默解释为另一种执行版本。

云端目录保存须同步更新对应孩子的实际执行投影及机器策略版本；解除／关闭强化时撤销对应执行条目，不能继续使用陈旧子策略。原配额、时间段、账本和统计不随此修改。先核对既有策略载荷兼容和当前封锁对象，再实施原子更新；不要求全部历史或全部已安装应用已识别。

Native 在现有本机消息中绑定当前策略与目录代际，拒绝迟到决定；切换准备态不由封锁引用列表是否为空推断。移除旧疑似规则导致整用户阻断的接线，确定归属执行与独立强化执行分支共用当前用户、文件和策略校验，同一进程只执行一次动作。已知冲突或已确认归属其他产品时，弱线索不能绕过；疑似理由只用于执行记录，不写映射、分类或原账。不恢复旧精确身份作为新模式的第二套归属，不引入逐实例迁移状态机。扫描修复与本批接线集中交付，不重复生成中间包。

实际载荷核验（Native `95352f3`）：`MachinePolicy.cs:207–237` 的旧强化投影校验要求旧目录及旧 `ProductIdentityProjection` 同源；Core `ApplicationClassification.cs:61/66/78` 仍读取 `selectors`。将 schema4 塞进旧字段可能被反序列化器静默丢弃新字段，浅校验成功不代表可消费。Native 隔离两项评估已分别证明缺旧投影被拒绝、旧分类器读取空 selectors 失败。因此 1.46 不足以完成该执行接线，须集中补齐可区分的新执行载荷、能力协商及双方校验；精确结构仍待定稿，不以本段冒称协议实现完成。旧格式保持原语义与完整校验；不能伪造空旧投影、空 selectors 或旧目录副本凑校验，也不能向旧消费者直接发送 v4。新目录解除对旧执行源的撤销须明确接线后才切换生产。

## D-114：共享访问契约与电脑展示（1.21.0 本地草稿）

### 应用身份执行上下文增量（2026-10-10，开发中，未发布）

机器孩子策略新增可选 `programInstanceExecutionPolicy`，独立能力为 `program-instance-execution-policy-v1`。对象完整形状为 `{schemaVersion:1,catalogVersion,blockedProducts:[{productId,suspectedMatchers:[{signerKey,productName}]}]}`。全部字段必需；产品在列表中表示被封锁，空线索列表只允许按已确认映射执行。双线索仅由目录当前孩子明确开启的强化配置编译；不再复制 `enhancedBlocking` 布尔，避免与线索列表产生第二种执行解释。不携带归属规则、旧关联版本、孩子或用户副本；身份及生效时间使用父机器／孩子策略已有字段。

有效完整对象的空产品列表表示解除产品封锁；字段缺席、校验失败、未生效或不同目录代际不表示解除。能力未声明的客户端不得收到新执行分支；旧格式保留真实旧源及原校验，不用新字段被忽略来实现兼容。消费者必须将上下文与父策略版本、当前分配、同目录映射绑定，拒绝迟到结果；新执行不回退旧 selectors 识别。该增量不改变普通分类、配额、原账或原批准双线索行为。

契约校验拒绝未知字段、非整数目录版本、重复产品、非法签名／名称、重复或跨产品双线索、超过1000产品或64000 UTF-8字节的上下文；返回独立副本。最小验证为这些边界、空集合与字段缺席的区分，随后接云端完整编译及Native能力消费。当前仅开始契约源和聚焦测试，不打包发布旧1.46，也不宣称执行链已接通。

云端编译只消费经过目录校验的当前孩子完整binding；找不到唯一binding或所引用产品时返回错误，不生成空集合假解除。普通blocked产品仍保留条目、线索为空；关闭强化只撤双线索，不撤产品封锁；明确解除才删除产品条目。冲突双线索不得扩大执行，保留确定产品封锁但不输出冲突线索。编译不修改目录、映射或统计，旧schema1编译器保持不变。

机器 heartbeat 将新能力作为明确白名单项保存；策略响应仅对已声明客户端回传该能力与新增上下文，能力集合进入既有 ETag，避免同策略版本从旧缓存返回304而漏协商。过滤仅作用于响应副本；缺少能力不替换为有效空集合。此能力表示格式支持，不代表目录切换、实例覆盖或真实执行验收已通过。目录保存／策略刷新完成前不启用生产切换。

目录保存接线：同一D1 batch写入目录及审计、每个明确binding对应的孩子策略新版本、新执行上下文和家庭未撤销机器的策略版本（每台一次）。保留旧分类、配额、时间段及真实旧格式载荷，不把v4伪装为旧ApplicationKnowledge；没有孩子binding的纯目录不生成执行。已有孩子binding不能无声缺席，解除用明确的空产品配置。孩子或机器版本冲突回滚整个事务，返回条件更新冲突；实例映射仍由现有有界任务重建，不在保存中扫描账本。读取和普通策略编辑保留严格校验后的执行上下文。该接线已通过隔离回归，旧客户端执行连续性和Native实际切换仍待核验，不据此转换生产目录。

目录切换并发保护：旧盘点可能在新目录保存前读到旧规则、之后才读到孩子最新策略。共同旧策略生成入口发现已有新执行上下文时不再重建旧载荷，盘点事实仍正常接收；若新目录在旧请求读取孩子版本后提交，由既有孩子版本唯一约束回滚过期写入。此保护不把旧客户端变成新能力，也不证明旧客户端已经采用新版解除。

### 提醒生命周期补齐（1.24.0 实施设计）

签发器补充（Service 本地持久状态，不增加客户端可写字段）：`delivery_failed` 是一次投递的终态；失败实例保持不可变审计，重试通过同一 round 新建 reminderId／deliveryId 的 offered 实例，旧实例及迟到 ACK 不得重新激活。按原网页检查点规则在约10秒后或已验证呈现方就绪时重试一次，重复就绪／轮询不能叠加重试；再次失败、配置为继续时完成未送达轮并安排下一阈值，配置为结束时改由原生兜底窗口新实例呈现，仍须 visible ACK 才开始60秒。兜底失败只报告故障，不能终止对象。上述次数／due／presenter lease 在 Service 本地原子保存，不让客户端指定。

日／周软阈值分别消费统一配置 `dailyFirstReminderMinutes`／`weeklyFirstReminderMinutes` 与共享 Rest 用量；null关闭，达到首次阈值后等待真实前台有效娱乐对象再签发。两周期同时 due 合并一个 round，kinds 保留两项原因；去重键由认证的机器／用户／Child／策略周期及被满足的日／周阈值进度组成，不采用请求次数。完成 continue、timeout_continue 或正常 end_rest 时，以完成操作时的已结算日／周 Rest 用量分别保存下一阈值＝该用量＋repeatReminderMinutes；提醒等待的用量仍留原账，但不缩短下一轮间隔。正常结束被用户取消不撤回已完成的提醒、不升级强制；对象继续计时并在下一阈值重新提醒。跨日重置日进度，跨周重置周进度。entry 仅由真实新娱乐进入检查签发，不因轮询、重连或仍在原娱乐对象而反复签发；结束后再次进入走新的访问检查。旧网页检查点与新共享模式分别使用自己的进度，默认关闭时绝不接管旧执行路径。既有网页行为依据为根 docs/DESIGN.md 的“自主度配置与 Rest 使用检查点提醒”，共享生命周期严格使用1.24.0的版本／单调时钟规则。

提醒由 Service 签发，认证上下文绑定受保护用户及 assignment；客户端不能指定孩子、用户、关闭目标或注册记录。每一机器／受保护用户／孩子／策略周期只保留一个活动 round；日、周提醒可合并呈现，独立 kind 仍保留原因。`getSharedReminderState` 只轮询已签发状态，不通过查询创建或抢占提醒。Service 在本机前台证据确定呈现方 browser/native，提供不透明 roundId、reminderId、deliveryId 与版本；连接重建不能让另一呈现方同时领取。配额不完整或未启用时不签发可执行提醒。

`acknowledgeSharedReminderDelivery` 只报告 visible/failed，不接受客户端时间。Service 在验证签发实例与当前身份后记录本机单调时钟；visible ACK 返回规范 visibleAtMs 供展示／审计，从此开始60秒。相同 deliveryId 重复 ACK 返回同一记录，不重启倒计时；冲突 ACK 拒绝。无 ACK、未送达、旧版本均不构成超时授权。浏览器睡眠或重启后单调锚点无法验证时撤回旧轮并重新显示，不能按墙钟补算超时。显示失败最多按原规则重试一次，再按配置升级提醒界面；仍未显示只报告故障。

`resolveSharedReminder` 仅允许主动 continue/end_rest，Service 自行计算 timeout，客户端不能申报 timeout 来触发结束。主动 end_rest 的效果仅 request-normal-close，可保存或取消，取消不升级强制；timeout_end 仅在Service证明可见满60秒、当前版本与执行阶段允许时产生 force-close。失败送达不能产生结束效果。旧 `reportReminderResult` 继续只读影子审计，不能成为执行命令。所有结束目标由执行方重新确认当前实际娱乐贡献对象；Chrome 网页由扩展处理，不结束浏览器，不关闭不产生有效用量的后台进程。

1.24.0 增量增加生命周期类型、严格校验、状态转换共同向量和能力标识，1.23.1 保持上一兼容版。新能力不启用共享执行；shadow 转换只能产生 none 效果。验证重复／冲突、用户与版本隔离、60秒边界、重启失锚、主动正常关闭与超时强制、送达失败；只运行受影响契约检查。Native／扩展按共同向量实施，当前批不安装、部署或改原账。

契约补齐批次：1.23.0 增量固定两项共享 Bridge payload、能力常量及请求／提醒结果校验。仅校验读取和影子结果，不新增执行开关。聚焦验证合法日期、禁止请求自选身份、未签发／旧版本／未可见／提前超时、重复与冲突处理边界；只运行 Contracts 兼容、共享访问测试、typecheck 和 diff，不运行平台／安装器测试。旧 1.22.0 包不覆盖重发，新包尚未发布／消费，不能宣称端到端完成。

只读响应的 `ok` 表示请求和校验成功，不表示可以执行配额。合法云端状态（完整或部分）原样返回 `ok=true`、`sharedQuota`、`sharedQuotaStage=shadow`；缺失来源仍由状态自己的完整性与原因说明。连接／鉴权／日期／schema／版本错误才返回 `ok=false` 和稳定错误码。不能因仍为影子就拒绝合法读取，也不能在完整云端原值中伪造错误。消费端不得把读取成功或完整性当作共享执行许可。

PR #182 初次 CI 发现机器控制黄金向量的 `contractVersion` 仍为 1.22.0；本批只同步该元数据为 1.23.0，机器控制 schema／行为不变。补验整个契约包测试（不扩大到产品全平台），失败记录保留，不把旧运行记为通过。

Native 消费验真发现 1.23.0 的 state.week JSON schema 未包含 TS／云端已实现的 `toDate`、`complete`、`reasonCodes`。采用真实云端／TS结构为准，在补丁版 1.23.1 修正 schema，并核对周状态完整／部分输入的字段与必需性；保留已交付 1.23.0 文件不覆盖，消费者固定新哈希后再升级。不修改共享状态算法或 Worker 响应，不将缺失周完整性默认为完整。

2026-10-02 通道语义补齐（实现设计，包消费以正式固定版本为准）：`sharedQuota/getSharedQuotaState` 的 payload 仅为 `{date: "YYYY-MM-DD"}`，使用北京时间日期；不接受 Child、本机用户、assignment 或 expectedRevision。Service 从已验证连接及当前受保护分配生成机器鉴权 `GET /v2/machines/shared-quota/state?localUserId=...&assignmentVersion=...&date=...`，返回的 `{sharedQuota}` 是云端只读影子，不能以本机部分统计伪造余额。能力名固定为 `shared-quota-state-read`；完整性、日期和策略版本不足时不可用于执行。

`reportReminderResult` 直接携带 `SharedReminderResultV1`，影子能力名为 `shared-reminder-result-shadow`，只校验／记录，不触发结束或扣费。Native 必须在已验证用户范围校验 policyRevision、stateRevision 和 Service 已签发的 reminderId；未签发返回 `SHARED_REMINDER_NOT_ISSUED`。重复同 ID／双版本且内容相同只 ACK，冲突拒绝；可见事件和时间关系必须有记录，未送达不能当作超时。当前 Service 尚无完整提醒签发／可见生命周期，两端测试可注入登记，但真实统一提醒仍保持未完成／关闭；不能靠接收任意扩展结果宣称完成。后续执行阶段须补齐可恢复签发、单电脑唯一投递、可见确认与截止状态，未实现前不得声明执行能力。

`shared-access.ts` 规范 Guardian 唯一 Child 公共配置、网页／应用各自的已结算配额贡献、共享状态与提醒结果；来源按 `(source,sourceKey,date,revision)` 版本替换，不按重传次数累加。网页贡献沿用其有效配额桶整数秒和既有借用结果；应用贡献以毫秒报告原分类（复合／未归类尚未借用），明确排除可信 Chrome 与 `other`，再由共享层按现有复合余额借用娱乐。缺任一来源、版本冲突或 Chrome 扣除无证据时不得标记完整。新增的 Guardian `GET /profiles/:id/shared-access/v1` 仅对所属家长返回现有 Profile 配置的只读 `legacy` 投影，既不新建可写配置源，也不启用共享执行。

机器心跳只有声明 `application-other-v1` 后，机器策略才下发 `other` 分类；未声明的旧终端收到 `unclassified` 兼容投影，云端家长配置和历史事实不改写。能力变化须改变策略 ETag，避免缓存旧投影；策略 ACK 不代表共享配额或提醒能力完成验收。

现有 `runtime_app_classification_history_v1` 的 SQLite `CHECK` 固定旧五类，不能直接插入 `other`；错误也不能被当成 ETag 冲突。迁移 `0014` 仅新增 `runtime_app_classification_history_other_v1` 保存明确的 `other` 历史，不重建或改写原表。写入按分类分流；查询按同一 Child、技术身份和策略版本从两表取最新行；Child 删除同时清理新表。迁移先本地验证，生产执行须与兼容 Worker 发布单独过闸。

Native 对照指出 `chromeExcludedMs` 是 Chrome 自身被排除的区间并集，不能充当电脑总量中实际被应用总量包含的边际扣除。下一契约增量定义独立 `chromeIncludedInApplicationMs`，与应用日统计、分类更正、产品关联及截止版本绑定：`Union(all applications) - Union(non-Chrome applications)`；来源不完整时为 `null`。Runtime 机器鉴权接收时从本机账户 assignment 推导 Child 和不透明来源键，拒绝请求指定他人的 Child；持久化后通过受限 Worker binding 向 Guardian 只读提供最新替换快照。当前 1.21.0 仅有类型与本地影子计算，没有上述上传/读取闭环，不能用于生产电脑总量或共享执行验收。

接收请求用 `ApplicationSharedQuotaUploadV1`：机器令牌确定 machine，body 仅含不透明 `localUserId`、`assignmentVersion`、该范围单调增加的 `revisionOrdinal` 及应用贡献；Child 和 `sourceKey` 由服务端受保护 assignment 推导。相同 ordinal/内容为幂等重放，低版本或同版本不同内容拒绝；仅写入 receipt 不等于来源事实校验或共享状态发布。绝不因缺失云端校验用旧区间近似值补全扣除量。

首个云端接收步骤使用 `POST /v2/machines/shared-quota/application-contributions`：严格校验字段、北京时间日期、整数毫秒、完整性理由及来源版本，确认当前受保护 assignment 后，将机器／本机账户／assignment／日期范围的最新 ordinal 和内容哈希原子保存于 additive `0015`。同 ordinal 同内容返回幂等 receipt；低 ordinal 或冲突内容返回 409。receipt 始终标记 `published=false`，只供终端确认持久接收；后续须与已发布的应用统计、关联及分类版本核对，才可生成 Child 共享余额或电脑展示。此接收能力不随策略 ACK 宣称执行完成。

来源核对固定 `statisticsRevision = D-113 UsageAccountManifest.manifestHash`；同时比对同一机器／账户／assignment／日期已发布 manifest 的 `associationVersion`、`correctionVersion` 与 `settledThroughMs`。不同来源范围、未发布 manifest、版本不一致或不完整统计均不得用于共享状态。该核对只给出稳定原因码，不重算 Native 统计，也不能单独证明 Guardian 公共配置版本一致；后者通过后续独立的配置版本校验完成。

接收后的只读来源审查还以已发布清单的日总行作为上界，逐项约束应用分类、桶及 Chrome 扣除值，防止明显伪造或维度错误；分类可能重叠，不把分类求和与总量强行设为相等。通过此审查只表示“来源引用和基本量纲核对”，不表示 Chrome 边际值可从分类明细独立复算，更不表示共享状态可发布。该检查不得放进机器 POST 热路径。

未上线的 `0015` 同时建立按来源范围／日期的已核对证据头。后台每轮有界处理新 receipt，审查成功后写入对应 ordinal、payload hash 与 Chrome 边际值；读取时必须与当前 receipt 的 ordinal/hash 完全相同，否则按未核对处理。应用统计的已发布 manifest 变化也须使该头失效；不能用旧头填补新快照。该头只供电脑展示的 Chrome 扣除取数，不是 Child 共享额度或执行状态。

云端读取已核对边际值时仅使用绑定家庭/孩子、当前 receipt 及已发布 manifest 三方一致的行；读取函数不公开机器／本机账户原始标识到页面。若日期／账户覆盖缺项，调用方不得将已有行的和宣称为整个电脑范围的 Chrome 扣除量。

机器鉴权 `GET /v2/machines/shared-quota/capabilities` 返回 `protocol=application-shared-quota-v1` 和 `enabled`；仅 0015 的 receipt、verified 两张表都存在时才为 true。Native 必须先确认该能力，再向精确路由 `POST /v2/machines/shared-quota/application-contributions` 发送；旧 Worker 的 404 或 `enabled=false` 都保持本地待发送，不探测式上传。POST 也使用相同就绪条件，未就绪返回稳定的 503，不把 D1 缺表异常暴露给客户端。该门仅允许接收，仍不代表贡献已经发布为共享配额。

共享策略 `policyRevision` 只能来自 Guardian 孩子级 `UnifiedChildAccessPolicyV1.revision`，不能使用 Runtime 机器策略版本。受机器鉴权的 `GET /v2/machines/shared-access-policy?localUserId=&assignmentVersion=` 先按当前受保护用户分配推导 Child，再通过现有受限 Guardian Service Binding 读取同一配置投影；过期分配、归属不符、Guardian 不可用或返回无效 JSON 时 fail-closed，返回稳定错误码。返回的 `stage=legacy` 仅供影子贡献标注和版本核对，不授权共享配额执行。旧云端无此路由时终端保留 LKG 并停止生成新版本贡献。

电脑展示仅在同范围应用持久统计的 producer 为 `native`、状态非 stale、该机器范围全部已发布账户日头均有当前且非 null 的已核对 Chrome 边际值、且边际和不超过应用权威总量时，采用这些边际值。没有已发布账户日头但权威应用总量确为零时扣除量为零；其他缺口返回未知并保留网页／应用独立数值。Chrome 证据表尚未迁移或临时读取失败时同样返回未知，不使独立网页／应用来源整体失败。此判断不扫描原 Segment，且不把来源核对误用为共享配额发布。

产品关联投影新增云端权威的可选 `isChromeContainer`：仅审核的 Chrome productId、可信身份依据且已确认/关联状态为 true，并纳入投影版本哈希。旧投影无此字段视为未知，不按显示名称识别 Chrome；终端据此输出 Chrome 扣除，无法证明时将边际值标为 `null`。

电脑展示继续独立于配额：同范围 `webMs + applicationMs - chromeIncludedMs`，其中 Chrome 扣除是应用总量减去非 Chrome 区间并集后的边际值。来源异常保留有效独立分量；历史区间不足不得填平。新增 `other` 只影响后续经能力门控的分类和展示，不追溯原应用账。旧 1.20.0 实机契约与当前已安装终端不因此自动改变；新能力需端到端兼容与启用验收。

共享配额日状态是 Guardian 按 Child 汇总网页和 Runtime 已核验应用贡献的云端只读投影，不由浏览器或 Service 二次结算来源。网页源只读取已持久化的 `target_stats_v1`／兼容 `stats_v1`，叠加已批准修正后按有效 `quota_bucket` 汇总；应用源必须来自 Runtime 当前 receipt、已核验头、已发布统计 manifest 与当日生效 assignment 完全一致的快照。任一设备／账户覆盖未知、历史聚合只能尽力还原、修正无法匹配、来源版本变化或任一源缺失，都返回可用的独立来源值与稳定原因码，但 `complete=false`，不得将部分量冒充可执行的共享余额。状态 revision 覆盖 Child 配置版本与阶段、成功来源／更正版本、预期与可用覆盖数及稳定原因码；即使错误码相同，覆盖集合改变也产生新 revision。日接口同时按北京时间周一至所选日期读取已持久化日投影，得出周至今 Rest 使用／剩余；任一天不完整则周状态不完整，并保留可诊断值，不查询所选日期之后的未来日，也不扫描原始 Segment。缓存只能是以 Child、日期、配置版本和两端来源／修正版本为键的可重建加速层，不能成为权威，也不能跨版本复用。该只读影子结果先服务于云端解释和核对；只有扩展与 Native 均消费同一版本并通过实机验收后，才另行启用共享执行。

## D-113：应用补齐与网页同构的持久化统计链路（本地实现，未发布）

首批具体协议（本地候选，未发布）：`POST /v2/machines/application-accounts/manifests` 接收 `{localUserId, assignmentVersion, manifest}`；`PUT .../manifests/{id}/chunks/{index}` 接收 `{rows, chunkHash}`；`POST .../manifests/{id}/commit` 校验全部分块、统计摘要与维度一致性；`GET .../manifests/{id}/status` 只返回版本、摘要和接收／发布状态。Child 和 account 由已认证机器及服务端历史 assignment 决定，body 中的 Child／machine／account 字段拒绝。首批没有公开发布命令，没有产品 head 或现有查询切换；commit 返回 `received_not_published`，源管理版本核验与 Native 对照未完成时不能升格为发布成功。

共同行模型区分 total／category／subject，每类又区分日与小时；应用保持毫秒并集，类别／应用明细总和可超过总量，但各自日／小时须一致。`usage-account` 的清单和分块均采用严格字段及确定性 SHA-256；每块最多 100 行、单日最多 10,000 行，行总数不能默默截断。0013 仅增加 immutable manifests/chunks 和接收水位，没有原账 UPDATE／DELETE，也不沿用旧按条相加 hourly 表作为新主统计。

1.20.0 本地候选的算法细节：对象 key 按 UTF-16 ordinal 排序，无空白，UTF-8 编码，字符串遵循 JSON.stringify 的转义规则；中文和 `<>&` 不因平台默认 HTML 转义而改变 hash。行按完整 canonical JSON ordinal 排序，每个日／小时维度只能有一行；total 必须有日行和 24 个小时行，包括真实零值。同维度小时合计等于日值，每小时的单应用／单分类不能超过同小时总量；不同维度不相加。应用 category 使用 study／composite／restrictedEntertainment／unclassified／blocked／historicalUnknown。分块 hash 对行数组计算，rowsHash 对完整排序数组计算，manifestHash 对排除自身 hash 的清单计算。rawFactHash 暂为源水位摘要，不是服务端已证实原账一致的声明；其跨端事实规范及管理版本验证完成后才能发布。

revision 的范围为机器＋本机账户＋assignmentVersion＋北京时间日期。换孩子的当天不得把两孩子事实混在同一清单；后续 Native 按该范围投影已有事实。generation/cutoff 来自统计发布版本，不拿 HTTP 请求时间代替；未完整快照带原因码，零值不代表完整。首批仅校验策略版本存在性，不校验分类内容正确性，也不声称关联／更正版本已批准；所有快照 published=false，原目录和配额仍使用原模型。状态查询提供已接收块索引；chunk ACK 不等于清单完整接收，清单接收 ACK 不等于业务发布。

Native 首次核对的兼容裁决（不改旧统计）：缺失事实 policyVersion 使用 `POLICY_HISTORY_MISSING`；`policyVersions` 只列可证明的版本，不能拿当前版本或 0 伪装历史版本。0 仅表示有依据的无策略。缺失 assignment 使用 `ASSIGNMENT_HISTORY_MISSING`，未知归属事实不得放入任一孩子清单；本机用户原有独立统计仍保留此部分，云端已知 assignment 的部分结果注明缺口。上述部分清单允许完整接收，但仍 complete=false／published=false。旧 v1 或缺分类快照的 unknown 在新传输分类字段映射为 historicalUnknown，明确 Unclassified 映射为 unclassified，只改 adapter 标签，不改变原算法、总量或历史记录。

完整性是“选定已持久化来源／范围／截止的统计是否读取与投影完整”，不是保证 Service／Agent 从零点起全天在线，也不新增原账采集覆盖要求。已知来源与范围、稳定源快照成功读取且无截断／解析／归属缺口时，零条已结算事实可以得到真实的已结算零；明确尚未建立来源、历史覆盖未知、读取失败或范围超限不能假零，使用 `SOURCE_COVERAGE_UNKNOWN` 等原因。不要将新快照的 provenance 诊断直接覆盖旧 Reader／Manager 的 Complete 字段，改变原独立统计行为。subject 标签长度128的限制仅作用于传输行规范化，原应用名称／Manager展示不改。

第一版原始来源摘要为本地水位，不承诺与服务端存储 bytes 相同：rawFactHash 对 canonical 对象 `{schemaVersion:1,date,assignmentVersion,facts,anchors}` 求 SHA-256；facts 为本次投影实际读取的去重来源行 `{kind,id,payloadHash}`，kind 区分 legacy/accounting，payloadHash 为原始已持久化 payload 的 UTF-8 bytes 摘要；按 kind、id 的 ordinal 顺序排列。anchors 为投影实际依赖的持久化 epoch／时间锚点 `{id,payloadHash}`，同法按 id 排序，不依赖锚点时为空数组。rawFactCount 只计 facts，不计 anchors；有重复冲突、不稳定源集合或缺失锚点时不能声明 complete。私密 payload／id 不上传，只上传最终 hash 和计数。归属未知事实保留独立本机分区；清单 digest 不把其偷偷算入已知 assignment。管理关联／更正通过单独版本字段表达，改变管理版本仍需新 revision，不伪装原事实变化。算法版本先以 Native 现有投影及固定截止对照证明后确定；摘要不能替代后续云端原账／管理版本内容校验。

实际来源编码补充：v2 原 `payload_json` 的 UTF-8 bytes 直接求 payloadHash；所需 epoch anchor 采用实际被读取的源行 id/payloadHash。v1 无原 payload_json，固定以已持久化列 `{localUserId,id,assignmentVersion,runtimeSessionId,platform,runtimeIdentity,displayName,startAtMs,endAtMs,durationMs,endReason,contentHash}` canonical 序列化后求 payloadHash；缺失 assignmentVersion 为 null，不用当前分配补值，其他列保留原值，不规范化名称、不重算原 contentHash。kind=legacy 明确区分此列编码；它是确定性兼容编码，不单独造成不完整，也不伪称原始 JSON。真实字段缺失／解析或归属问题分别给出原因。此摘要规范只用于派生版本，不写入旧表、不改变原上传 hash。

共同模型单一来源为根 `docs/STATS_STORAGE_FOUNDATION.md` 的“2026-10-01 跨来源统一统计结构”；本节只维护 Runtime 对应关系，不复制网页落账规则。应用统计已存在，但当前读取时聚合＋缓存并不等于持久化统计完成。云端缓存已上线的证据不受本设计影响，也不能充当新结构验收。

| 实施位置／所属 | 调整内容 | 保留边界 |
|---|---|---|
| TimeOnChrome contracts／架构线 | 共同快照语义、能力、received/published、版本替换、黄金向量及 N/N-1 兼容 | 不改网页接口及已发布版本，不预占未核验包版本 |
| TimeWhereNative Service／Native 线 | 原账事务中的派生 dirty、持久化日／小时／产品／分类、恢复与发布、独立统计 outbox | 原 Segment、clock epoch、计时边界、主／媒体区分及既有精度不变 |
| Native ApplicationUsageReader／Native 线 | 读取已发布日统计及固定版本排行；周读取一致日版本，不再在普通查询重建整周 | 当前已验证用户隔离、分页及既有快照接口保持兼容 |
| Runtime backend／标准云端线 | 设备统计接收／校验／完整发布、Child 日／周归集、来源版本及必要旧数据兼容 | 不信任客户端 Child 或分类；原账接收、已批准更正与配额语义不变 |
| Runtime queryAppUsage 及共同入口／标准云端线 | 切换到已发布统计读取；原读取用于受控对照、兼容构建和诊断，不常驻页面重算 | 原响应保留兼容，网页与应用仍独立；不增加共享扣费 |
| 页面／所属云端或控件线 | 继续读取权威快照，按需展示真实版本／截至时间／陈旧状态 | 四视图、Chrome 特殊容器、未知重叠与已确认界面范围不变 |

存储设计分为本机 SQLite 派生统计及待更新／待同步状态、Runtime D1 设备统计与孩子归集；不将应用写入 Guardian 网页表，也不新增第三个统计服务。本轮只固定逻辑对象，物理 schema、索引、限额及 additive migration 在实施 diff 中列明，不能借用待处理 migration 或承诺“无需 migration”。

新增接收协议必须具备 manifest／分块／commit／status 四种语义；现有机器认证绑定身份，复用速率与隐私边界。能力未发布或旧 Native 未声明时继续当前流程；不能拿 policy ACK 证明统计快照已发布。具体路由、错误码及包版本由契约任务在代码前落定，BrowserBridge 原应用读取能力原则上无需新增，只在兼容确需变化时交控件适配。

应用分类更正与产品关联进入统计版本；失效更新由受影响日期驱动，不能只刷新目录名称。应用明细与分类可能重叠，主总量保持现有并集，应用毫秒不能截断为网页整数秒。统计校验失败保留上一已发布结果并记录差异，不用服务端另算值静默覆盖。

当前配额职责核对：Windows 的 AppPolicyQuotaConfig 存在策略字段，但没有独立应用配额日／周／单产品余额读模型或执行器。ApplicationUsageReader／ApplicationAccountStore 是独立统计，SharedQuotaShadow 是网页＋应用影子，不能把二者当成独立配额执行。现行独立应用配额在云端 AppUsage 使用已批准限额计算，第二批保持其日／周／单应用读数；后续本机配额消费或执行须单独实施，本次不以统一结构名义补入新业务。

实施顺序、任务状态、最小测试及交付条件见根 TASK_BOARD 的 D-113 条目。当前不修改 Native／扩展源码，不构建安装包、不部署或应用 migration；本机与云端实现、源码整合、实机验收和生产发布分别登记。

### D-113 第二批：按日期持久化兼容读模型

云端兼容构建复用原应用聚合算法，只在后台对受影响的北京时间日期运行。持久化日结果包含原总量、小时、分类、应用、时段外摘要、辅助媒体及用于跨日计数去重的内部事实键；普通读取不扫描整周事实。同一已鉴权家庭／孩子／筛选范围具有固定 scope key，日期结果通过原始来源摘要和管理版本校验；日结果未初始化或过期时登记队列，保留已有结果并明确新鲜度，没有旧结果则返回 `APPLICATION_STATISTICS_PENDING`，不能伪造零用量。

后台重建单日之前核验行数上限，固定前后来源摘要，变化则重试而不发布混合版本；写日结果和完成队列同一事务。每次队列执行最多两日，失败保留队列及稳定错误码；计划任务处理全局队列，请求的 waitUntil 仅处理该请求的 scope，避免无关孩子积压挤占本次初始化。范围最多产生三个 scope（首尾部分日期及整日），不在请求关键路径重算。日／周读取按日结果累计，跨设备仍遵守原 scope 的会话／clock epoch 规则；分类明细不相加产生总量。配额只读取已批准的当前配置与这些同口径日用量，保留原每日、每周及单应用限额语义。原始时间线仍按原接口读取；不会用新的统计修正原账。

本地未应用的 `0013` 继续增加派生日结果／队列表，不修改已有 migration。机器快照 receipt 与业务发布仍分开：终端发布必须通过来源和管理内容校验，不能只因为 hash 完整或 policyVersion 存在就信任客户端分类。兼容读模型标明 `legacy-server`，不与同范围终端结果相加。共同入口保留统计版本、新鲜度和生成时间；电脑汇总的来源指纹同时包含持久化日水位，避免把第一次的 pending 缓存到统计已就绪之后。旧值陈旧时不将其与新时间线伪称为完整证据。验证为 Worker 日期聚合／异步构建／配额对照／失效／跨日计数／家庭隔离的聚焦测试、typecheck 和 dry-run；不部署、不执行生产 schema。

### D-113 机器统计业务发布核验

2026-10-01 实机纠错：用量完整性与产品归属完整性分离。投影中的独立精确身份可以统计，即使它尚未获批加入某个产品；只接受 `status=unresolved`、`productId=null` 且 `associationKey` 等于该对象的 `platform\nruntimeIdentity` 的自引用形式，不按名称建立别名，不将它提升为 confirmed，不改变分类。云端与 Native 使用相同不透明 subject 哈希及云端规范名称；投影缺失、关联版本不一致、冲突或未确认身份带跨身份关联键仍拒绝发布。Native 对这类独立身份保留 Attribution 原因，但不应把已经完整的统计清单改成不完整；原始缺页／时钟／政策等完整性门禁保留。旧不完整清单仍不可发布，重新生成的完整版本经逐项核验后才能发布。本轮不改变原计时、区间并集、分类、更正或配额。

兼容能力探测使用机器鉴权的 `GET /v2/machines/application-accounts/capabilities`，返回 `{protocol:'usage-account-v1',schemaVersion:1,enabled:boolean,chunkRows:100,maxRows:10000,acceptedAlgorithms:['windows-application-v1']}`。`enabled` 只有接收／发布／读模型所需表全部存在才为 true；旧 Worker 404、网络失败或 false 均保持上传关闭，不能靠安装版本或本地布尔常量猜已部署。该探测是统计 HTTP 能力，不改变 Native Host framing 或 BrowserBridge 消息；终端本地持久化读切换不必等待云端部署，但必须先通过固定截止本地 parity。此次未部署与 schema 未应用意味着实际生产仍不会启用新统计上传。

接收完成后后台发布按机器／用户／assignment／日期固定截止核验：真实 assignment 与机器仍有效、原始事实已上传、服务器历史分类和已批准更正、产品关联版本及规范名与终端行完全一致。服务器原始 payload 编码与本机不同，因此 rawFactHash 只保留为本机水位，不伪装为服务端字节证明；业务核验以有界源集合的计数、政策集合及逐维度精确对照为依据。原始尚未到达、缺失历史政策、当前关联／更正尚未同步或 Service 同口径核对不一致时，记录稳定原因，保留上一发布头，不修改 receipt 或终端数值。旧算法差异单独保存在派生日的 legacyComparison，不阻断正确 Native 统计。

2026-10-01 PO 收口修订：Windows 新持久化统计采用 Service 现有规范化区间及用户内并集，旧云端墙钟／会话分组读数仅用于兼容与差异诊断，不再要求算法相等。核对器按同一机器、用户、runtime session、clock epoch 的稳定历史锚点（有效事实按 startMonotonicTimeMs、id 排序第一条）还原区间，时长为精确 monotonicDuration；沿用 Native 的 2000ms 时钟异常边界，仅用于判断证据可还原，不是统计数值容差。日边界两侧读取相同范围的邻居事实，映射后裁剪，再应用已批准更正；total/category/subject 各自按用户内并集及相同 canonical 行排序/hash 精确核对。缺锚点、真实时钟异常、归属或管理版本缺口、逐维度差异仍拒绝发布。

稳定锚点水位查询按 lane 先物化锚点 ID，再用原始记录的完整 machine/user/id 主键连接。不得只约束 machine/id 而让相关子查询在候选原账行上反复执行；查询计划回归必须证明最终关联使用三个主键字段。这里只减少重复读取，不改变锚点选取、hash 内容、原账或统计精度。

普通读取将所选日期和现行配额周的同一筛选版本核对合为有界D1批次，每批最多七个日期／42条只读语句。每个日期仍执行原来的事实/媒体/策略/旧来源/稳定锚点/发布头查询，以相同结果数组计算原revision；日期、账户、孩子和筛选参数不共享或串用。仅减少网络往返，不缓存或跳过新鲜度检测，不改变hash模型、失效条件、统计结果或配额。部分日期范围和整日配额周分别保持原scope；超过七个范围分批，结果按原请求顺序对应。缺失或过期日期的派生队列upsert同样每批最多七项，相同source revision保持原重试状态，版本变化才重置；批次失败不继续返回成功读数，不改重建统计或原账。

最近七天已上传但未进入投影的历史技术身份只补 productId=null、associationKey=platform+'\n'+runtimeIdentity 的独立未确认条目，不进入可管理目录，不改变分类、更正或配额。投影刷新复用正常审计及机器策略版本下发，旧 receipt 不改写。已核验 Native 分区按机器／账户／assignment 累计，不跨电脑做时间并集；同一用户多个 assignment 真有交叠时保留兼容结果，不猜去重。新展示 total/category/hour/product 使用 Native 行，原配额消费的兼容分类用量独立保存在派生 JSON 中；旧接口及配额算法不变。

固定政策和来源摘要在核验前后对照，发布头与待归集范围原子写入；新 receipt 不会提前替代旧发布结果。后台排队该孩子默认日范围及已有受影响筛选范围，重启后可续建。孩子统计同范围只选 Native 或兼容来源，不能相加。Mac 新算法仍须对应实现及环境验证后放行。

## ARM-D-039：Chrome 特殊属性与云端统一展示

2026-10-01性能与范围补正：电脑使用固定为孩子/日期汇总，界面不提供电脑/账户/平台筛选；既有只读筛选协议保留兼容，独立统计不改变。应用原查询函数不改，新增鉴权后的内部版本缓存，使用已授权家庭/孩子、查询范围/筛选、涵盖所选范围和当前配额周的v1/v2账本计数/上传摘要、媒体摘要及App Policy最新版本构成不透明键。策略版本覆盖更正与产品投影；迟到上传和政策变化使旧缓存不可命中。计算期间版本变化不写缓存，异常不缓存，缓存失败回退权威读取。内部结果不超过2MB、最多保存5分钟，HTTP响应继续no-store，不向共享公开URL缓存用户数据。前端仅内存保存最多16项30秒，按完整孩子/日期/筛选请求键隔离，合并并发，刷新绕过内存；清除或过期的请求不得重新写回缓存。命中展示原读取时间，不伪装为实时数据。

收尾修订：Child ID 是汇总边界；设备对应及 Mac Chrome 自动规则不作为读取或汇总前提。电脑使用按 Child 累计网页主用量＋应用主用量－应用统计已提供且核验通过的 Chrome 边际贡献，不要求跨来源物理电脑关联，不对跨设备并行用量做时间并集。来源缺失、来源版本冲突或 Chrome 扣除证据缺失仍阻止完整合计，但保留可读来源小计。`sourceStatus`、`historyStatus`、`overlapStatus` 分别描述来源完整性、历史尽力还原及该口径下 Chrome 扣除是否有依据；物理设备关联不进入诊断。应用统计归集按 Child 合并产品，稳定产品只显示一行，时长跨来源累计。Chrome 展开显示该孩子网页原始内容，不声称内容发生在某个 Chrome 容器内；该内容不作为第二份用量进入总量。原 app usage、更正、账本和配额函数不改。

共享 Contracts `computer-usage` 定义只读来源、统一结果、完整性和版本分页。Guardian 持有唯一合并入口；Runtime 通过受限具名 Service Binding 提供已授权的应用权威用量与必要区间证据，Runtime 浏览器入口只代理同一 Guardian 结果。既有生命周期 Service Binding 不替换；新绑定是该展示的上线配置依赖，不是重新配对或迁移需求。内部证据不作为公开 HTTP 原始账本接口。

Chrome 特殊属性由可信产品／具体应用关联产生，不依赖显示名称，也不改应用策略。云端读模型按已核验来源原统计和 Runtime 提供的 Chrome 边际值生成 Child 展示总量；不以网页／应用的物理设备匹配或区间重叠重算总量。分类排除 Chrome 容器贡献，保留网页内容及其他应用贡献。原 app usage 的会话／clock epoch 统计语义不改写。时间线保留来源事实，但网页与其他应用按各自来源累计，不输出虚构的跨设备重叠值。

Windows Chrome 的受控展示身份采用经本地只读核验的公开软件签名系列：2026-10-01 核验 Google Chrome 154.0.8037.59 的 Authenticode 有效、Google LLC 证书、`chrome.exe` 原文件名及 `Google Chrome` 产品元数据。复用既有 Native 文件系列算法（已验证签名公钥摘要＋原文件名＋产品元数据，不含路径/版本），云端只接受盘点中已验证的精确 signer/file-series 组合；规则包记录版本与来源，不上传证书正文或任何家庭原始设备信息。同名、签名无效、系列不同均不命中；证书轮换需重新审核。已有家长批准的 Chrome 产品及真实强 selector 匹配可作为另一条可信依据。未上传可核验依据的旧观察继续标标准对象，不能把“规则可识别”记为实机覆盖完成。

Mac 现有证据的 `packageId` 是 `macos:package:` 加签名团队与 Bundle ID 的哈希，不是裸 `com.google.Chrome`。未核验对应签名身份哈希前不添加自动命中规则；已有批准产品必须匹配真实已验证的哈希 selector。Mac Chrome 的受控自动规则及实机覆盖仍待核验，本轮不改 Mac 采集器。

展示版本包含网页、应用、分类更正、产品关联和展示规则版本。以日期窗口和来源版本缓存，分页要求同一版本；失败源用 `null` 明示不可用，完整零用量与失败区分。媒体辅助账、原记录、原物化统计、现有配额和历史更正均不改变。本次实现不代表现有生产来源已足以精确合并，真实来源证据与上线配置另行验收。

本地实现复用 Guardian 现有 `CONFIG_CACHE` 保存按家庭／孩子／日期／来源版本隔离的短期来源缓存（60秒，单份不超过2MB），不增加 D1 表或索引。新增字段与客户端行为不得依赖缓存命中；缓存失效仍读取原权威来源。版本摘要同时覆盖盘点识别依据和产品关联；证据查询限制七天和有界记录数，超限不调用无界的原应用聚合来填补结果。

网页与应用证据分别最多10,000条，合计不超过20,000条；超限明确标记，不能把截断明细称为完整统计。应用适配同时读取 v2 机器账及遗留 v1 设备/用量；v1 按原设备／会话区间并集和既有更正读取，标记 `LEGACY_APPLICATION_BEST_EFFORT`，不作为精确重叠证明。旧来源读取失败返回单独不可用项，不清空有效 v2 数据；网页单个设备／日期失败也只影响该来源。无可信设备对应不阻塞来源用量、分类、产品及时间线，精确总量保持 null。稳定的不透明来源筛选键跨日期复用，不将一天误当成一台电脑。

首次上线具名 RPC 的依赖须单独记录：若生产还没有两端 entrypoint，先让 Runtime 导出 `RuntimeComputerUsageService`（暂不绑定新的 Guardian facade），再让 Guardian 导出 `ComputerUsageService` 并绑定 Runtime，最后补 Runtime 反向 facade 绑定与页面。已有双向 entrypoint 后不重复引导。既有 lifecycle binding、身份密钥和数据不变；dry-run 不能证明远端 entrypoint 已存在。本任务只记录依赖，不执行这套部署。

## ARM-D-038：Firefox 产品级黑名单协议边界

Application Knowledge 的 `productId` 是封锁对象，`runtimeIdentity` 只是历史和旧客户端兼容身份。服务端从已确认的身份投影与孩子产品配置生成不可变产品封锁快照，使用已批准的精确包身份、文件系列或二进制哈希；不能从显示名称、安装路径或未核实的客户端 `productId` 生成执行选择器。旧精确身份列表保持兼容。明确的产品封锁优先于该产品变体的普通分类；撤销产品封锁后原配置重新生效。

产品确认操作可显式请求 `migrateExplicitClassifications`，仅在预览无分类冲突后，将同产品的旧精确 `blocked` 选择提升为孩子产品封锁，并从**新策略快照**移去对应冗余精确黑名单。已经明确封锁的产品，其变体普通分类是解除封锁后的保留配置，不应误判为产品迁移冲突；尚未形成产品封锁的相互冲突旧配置仍须人工裁决。其他变体普通明确分类保留以供解除产品封锁后恢复；旧策略版本、分类操作历史、原始 Segment 与时长均不改写。未明确请求迁移时不删除任何精确身份配置。

可选强化规则按产品显式启用；新增审核线索必须先在该家庭已确认产品的真实安装/运行观察中出现，要求有效签名的审核公钥摘要与独立的精确 PE 产品线索同时匹配。已经审核并写入上一知识版本的线索不因盘点暂时缺席而失效，家长仍可关闭强化封锁或解除封锁；修改线索则重新审核。无签名且无其他两项独立审核线索时不终止。运行端须验证当前受保护用户会话、非关键进程、文件未在检查期间变化和无冲突的产品归属。疑似命中只影响本次执行，不写入产品关联或账本。Service 原子缓存策略，离线沿用最近成功版本；策略 ACK 与 Session Agent 的产品封锁能力/执行结果必须分开展示。新增字段可选，旧 Native 只按原精确身份执行，并在管理页面标注产品级封锁未覆盖。

机器 `POST /v2/machines/heartbeat` 可选声明 `capabilities: ['product-block-v1']`；旧机器缺省为空。为使设备页准确显示最后一次机器实际声明的能力，additive `0012_runtime_machine_capabilities.sql` 在机器表增加 `capabilities_json`；仅服务端认可的能力标识进入读模型，不凭 Service 版本或策略 ACK 猜测。该迁移是新增能力状态的真实依赖，生产须单独完成迁移后才能部署依赖此列的 Worker；既有 `0011` 不随本功能顺带执行。

单份 `productBlockPolicy` 按 `JSON.stringify` 的 UTF-8 字节数上限为 64,000；Worker 超限返回 `413 PRODUCT_BLOCK_POLICY_LIMIT`，不写入知识与新策略，Native 超限拒绝并保留 LKG。精确身份、已核实系列和可选双线索均受同一个容量界限约束，不能在传输时截断规则。

## ARM-D-037：可恢复的首次机器配对

`POST /v2/machines/enroll` 保留旧 `{code,platform,displayName?}` 请求：服务端生成机器 token，首次 `201`，配对码不可重试。新增可选 `clientMachineToken`，其格式为 `rt_machine_token_` 加 32 个 CSPRNG 字节的无填充 base64url（43 字符）；Native 必须在第一次网络请求前将其写入受保护持久存储，写入失败禁止请求。首次成功仍返回 `{machineId,machineToken,platform}` 和 `201`；同一配对码、同一 token 哈希与同一平台的重复请求返回同一机器和 `200`，不创建新机器或新策略版本。此重试在码过期后仍可进行；不同 token、不同平台、撤销机器或跨配对码复用 token 返回通用 `401 ENROLLMENT_INVALID`。客户端也可直接凭预存 token 调现有 `GET /v2/machines/self` 恢复 machineId；未得到成功证明时不得创建新配对码并将旧身份静默遗弃。

Service 仅存 SHA-256 token 哈希，不存明文或可解密副本；token 已是 256-bit 幂等证明，因此协议不另要求 operationId。首次消费继续使用同一 D1 batch 事务，条件更新、机器插入和初始策略版本顺序执行；并发败者不得写入孤立策略，成功后再按配对码与 token 哈希核对恢复。D1 batch 的原子回滚语义见 Cloudflare 官方 D1 Database API 文档。本增量不新增 migration，不修改历史机器、账本或家长归属。先部署兼容 Worker，再由 Native 对应分支接入和完成 Mac 实机复验；当前本地代码测试不代表线上或实机已完成。

## 正在实施：ARM-D-033 产品关联与固定周修复

机器 App Policy 冻结 `productIdentityProjection`（内容哈希版本、知识版本、技术身份、产品 ID、规范名称、依据及状态）。Service 只消费该投影，BrowserBridge revision 纳入投影与更正版本；用量完整性与归属同步状态分开返回。历史原始记录不变。

现有 knowledge operations 增量支持显式 `repairWeekStart=2026-09-21`，仅限本轮已批准窗口；普通操作仍使用操作发生周。该参数随不可变策略保存，预览返回实际更正窗口，跨周执行不会漂移。无冲突的旧明确分类可提升到孩子产品配置；同产品明确分类冲突必须返回预览冲突，禁止静默选取。

本轮只修复应用链路，不修改网页分类、网页落账、D1 schema、Guardian 或 R2 latest。真实机器身份、固定截止点账本摘要保存在本机脱敏验收材料，不提交家庭标识。

> 本机拆仓交接（ARM-D-031）：TimeWhereNative CI 产出带 `sourceGitSha`、contract 版本/包哈希及 MSI/Burn 文件哈希的内部候选。TimeOnChrome 的受保护工作流只接受精确成功 CI run 与受控来源仓库，经只读跨仓凭据下载并逐项校验。只有显式选择 `publish_immutable_r2` 且生产环境批准后，旧仓才用 R2 S3 条件写入（`If-None-Match: *`）上传不可变版本对象、回读校验字节，manifest 最后发布；缺少跨仓只读凭据、R2 凭据或对象已存在时 fail closed。`latest.json` 切换仍是另一个明确批准的动作，本轮不执行。

## 当前开发：ARM-D-025 系统默认分类

应用分类解析新增云端低优先级默认：精确系统应用为 `composite`，confirmed 游戏/游戏平台/游戏工具为 `restrictedEntertainment`。家长明确分类和更高优先级批准规则先执行；冲突、疑似类型、普通应用和技术记录不套用默认。目录和机器策略共用同一解析结果。

完整 inventory 同步冻结新的 `resolvedApplications` 并提升机器 desired policy version；设备收到新 ETag 后在实际应用点切段。服务端仍按上传 Segment 的历史 App Policy version 校验 classification/quota bucket，因此不重写旧事实，也不把离线旧 Segment错误归入新默认。

## 当前修复：ARM-D-024 游戏与系统应用规则补全

Runtime-owned 产品规则包 schema v3 使用现有强身份确认五个游戏组对象：EA app、XBOX 与完美世界竞技平台为 `gameLauncher`，Solitaire & Casual Games 为 `game`，Game Bar 为 `gameUtility`。三种客观类型均投影到 `catalogGroup = game`，但默认“建议归为受限娱乐”仍只面向 `game`。EA 的两个精确产品键归入同一产品；显示名称和发布者不参与确认。

wire value `systemTool` 保持兼容，用户可见名称统一为“系统应用”。反馈中心、命令面板、天气与录音机通过精确 package family 进入该组。目录顺序、折叠/惰性渲染、孩子管理分类和配额桶均不变；不重写 inventory、策略、账本或历史数据。

## 当前修复：ARM-D-021 Windows 内置系统工具规则补全

Runtime-owned 产品规则包增加六个经审核的精确 package family：`Microsoft.ScreenSketch_8wekyb3d8bbwe`、`Microsoft.YourPhone_8wekyb3d8bbwe`、`Microsoft.WindowsAlarms_8wekyb3d8bbwe`、`Microsoft.Windows.Photos_8wekyb3d8bbwe`、`Microsoft.Paint_8wekyb3d8bbwe` 和 `Microsoft.WindowsCamera_8wekyb3d8bbwe`。Worker 对 package identity 统一转小写，并用 `!` 前的 family 同时匹配产品容器和启动入口；容器继续作为技术记录，启动入口只形成一个可管理行。

该规则把截图工具、手机连接、时钟、照片、画图和相机投影为 `catalogGroup = systemTool`，不使用显示名称、路径或发布者进行推断。同名第三方程序以及资讯、Edge、Office、Teams、Xbox、Copilot、媒体播放器保持非系统工具。管理分类、配额、账本、安装状态和历史数据均不变；无需 Agent 升级、重新扫描、migration 或 Console 修改。

## 当前热修：ARM-D-020 精确分组规则与目录顺序

Runtime-owned 产品规则包以 HKLM/HKCU 两个稳定 Steam 安装产品键把 Steam 确认为 `gameLauncher`，以 `Microsoft.WindowsTerminal_8wekyb3d8bbwe` 精确包族把 Windows Terminal 投影为系统工具。Bing News 不在系统工具清单中，继续按普通内容应用投影。匹配不使用显示名称，不要求终端重新扫描。

Console 在每个孩子管理分类内依次显示默认展开的普通应用、默认展开的游戏和默认折叠的系统工具；搜索命中系统工具时自动展开。本次不新增 contract 字段、migration、Agent 或安装包，只部署 Runtime Worker 与独立 Runtime Pages。

## 当前扩展：ARM-D-018 云端目录四层分组

`GET /v2/module/app-catalog` 对 actionable 条目新增 `catalogGroup` 与 `catalogGroupReasonCode`。Worker 的固定投影顺序为技术记录、精确系统工具、confirmed 游戏/游戏平台、普通应用；Console 不再从 `applicationOrigin` 或显示名称自行决定组别。`applicationOrigin` 继续作为兼容与审计字段。

Runtime-owned 产品规则包升级为 schema v2，集中保存 confirmed 产品类型、技术组件和精确系统工具身份。获取帮助使用 `Microsoft.GetHelp_8wekyb3d8bbwe!App`，设置使用 `windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel`；匹配大小写不敏感。游戏/游戏平台必须由可信 product selector 确认，名称建议仍留在普通应用。本轮 contracts 升级至 1.8.0，不新增 migration，不修改 Agent、策略 schema、账本或配额。

Console 在五个孩子管理分类内依次显示默认展开的普通应用、默认展开的游戏和默认折叠的系统工具；搜索命中系统工具时自动展开。技术记录继续位于系统管理且没有分类操作。部署只包含 Runtime Worker 和独立 Runtime Pages。

## 产品目录云端纠错与发行证据边界（ARM-D-017）

- MSIX package family 是技术容器；可信 AUMID 才是默认可管理的包内应用。容器进入技术记录，不进入孩子五分类目录。
- Win32 安装产品仍可作为产品锚点聚合可靠变体；无变体的安装产品仍从安装事实贡献机器/账户覆盖数。
- Worker 根据版本化系统包规则与产品知识生成系统来源、可管理性和客观类型。Agent 字段仅是事实/建议，不是最终目录权威。
- 包容器旧分类不自动继承到入口；前端显示重新确认提示。该规则只改变 read model，不重写分类、账本或配额。
- 当前真实完整发行来源为 Steam/Epic。EA/Ubisoft/GOG 由 Windows 2.4.0 新增独立来源；来源缺失、单项损坏与整体失败分别结算。

## 当前修复：Windows 2.3.1 本地盘点来源上限

Session Agent 的完整扫描固定携带 Registry、Start Menu、用户包、Steam 与 Epic 共 7 项来源结果。Service 必须在写入 inventory outbox 前接受最多 8 项固定来源，与 contracts 1.6.1 和 Worker 保持一致；该上限只是协议容量，不改变允许来源枚举、来源完成状态或缺失对账条件。

2.3.0 的本地校验仍使用 6 项上限，导致完整扫描在 named pipe 消费阶段抛出 `INVALID_INVENTORY_SCAN`，没有进入可重试 outbox。该缺陷无法通过云端规则修复；2.3.1 只调整本地容量并补固定 7 来源回归，不修改产品发现、账本、策略或上传 ACK 语义。版本必须前向递增，禁止覆盖已发布的 2.3.0 不可变产物。

## 当前扩展：ARM-D-016 自动产品类型识别

目录对象同时携带两个独立结果：Worker 权威解析的 `appType/typeStatus/typeReasonCode`，以及孩子策略解析的 `classification/quotaBucket`。Windows Agent 只上传验证过的事实，新增 `distributionKey`（如 `steam:714010`）；名称和 `declaredType` 均不构成 confirmed 类型。Application Knowledge v2 保存产品类型、发行身份 selector 和动态分类规则，同时继续读取 v1。

产品识别顺序为发行平台稳定 ID、可信 package identity、已核实产品/签名关联；Worker 不在请求路径调用第三方商店。类型规则只匹配服务端已解析的产品类型，不匹配客户端 `declaredType`。分类解析固定为孩子具体产品覆盖、精确产品、系列/开发者、产品类型、建议/未归类；`quotaBucket` 永远等于最终 classification。策略实际应用时切段并保存新快照，历史 Segment 不追溯修改。

Windows 2.3.1 独立扫描 Steam、Epic 和 Microsoft Store，并只从通用安装注册表机会性获取 EA、Ubisoft、GOG ID。Windows 2.4.0 才从后三者的发行器注册信息与自有本地清单形成独立来源，上传规范化的公开产品 ID；发行器未安装结算为成功空来源，单项损坏形成 warning，来源整体不可读才 failed。macOS 本轮只保持 contract 兼容。该 JSON 扩展复用现有证据列和版本化知识表，不新增 D1 migration。

Windows 2.4.0 完整盘点的来源集合包含旧有 Registry、Start Menu、用户包以及 `distribution-steam`、`distribution-epic`、`distribution-ea`、`distribution-ubisoft`、`distribution-gog`。Contract、Worker 和 Service 统一接受最多 16 个固定来源结果；新发行来源只对自身的缺失事实执行来源级结算，不改变旧客户端依赖五个基础安装来源完成后才清理无来源 legacy 投影的兼容门槛。

## 当前扩展：ARM-D-015 普通应用与系统应用分组

目录投影在既有 `manageability = actionable | review | hidden` 之外增加正交来源 `applicationOrigin = user | operatingSystem | unknown`。`actionable + operatingSystem` 进入系统应用组；其余 actionable 对象进入普通应用组；review/hidden 仍进入技术记录。该来源只影响展示分组，不替代孩子分类、产品类型或配额键。

contracts `1.5.0` 为 `ApplicationDiscoverySummary` 增加可选 `applicationOrigin` 与 `originEvidenceCode`，但这两个终端字段只作为 advisory evidence。Windows Agent 继续上传经过验证的 `packageId`、产品/变体关系等事实；Runtime Worker 在查询目录时用版本化精确包规则生成权威 `applicationOrigin`，不得信任客户端自报来源。名称、路径和 Microsoft 发布者不能单独命中。旧 Agent 2.2.3 已包含可信 `packageId`，因此系统应用分组不要求安装包升级。inventory 证据继续保存于现有 JSON 列，不新增 migration，也不改写历史观察。

`GET /v2/module/app-catalog` 为可管理条目返回云端解析后的来源与证据原因。首批精确 Windows 包规则覆盖 Quick Assist、Windows Notepad 和 Windows Calculator；无法命中时返回 `unknown`。Console 在每个孩子分类内分别渲染普通应用和系统应用，系统组默认折叠并在搜索命中时展开。两组使用相同分类和策略写入路径；本轮不新增应用阻止，也不修改 UsageSegment、媒体账本、配额计算或历史投影。

## 当前修复：游戏候选与 SSO 启动孩子

应用目录区分“产品类型提示”和“孩子实际分类”。`Aimlabs`、`Apex Legends` 等由受控确定名称规则命中的产品可显示 `game` 高置信候选及“建议归为受限娱乐”，但仍保持当前孩子的既有分类；只有家长明确配置或已批准自动规则才能改变分类、配额桶与后续 Segment。名称规则采用规范化后的精确产品名，不以模糊包含匹配扩大命中范围。

主控制台调用 `POST /app-runtime/sso/tickets` 时提交当前 `profileId`。Guardian 从账户自己的 Runtime Child 清单验证该 ID，合法时写入签名 ticket 的可选 `selected_child_id`；不属于账户的 ID 返回 404，缺失时保留旧行为。Runtime Worker 验证该字段必须出现在 ticket 的 `children` 中，并在兑换响应中返回可选 `selectedChildId`。Console 仅在创建新 browser session 时采用它作为初始孩子；已有 Runtime session 和页面内主动切换不被覆盖。该上下文不进入 URL、localStorage、日志或独立持久表。

以上为 contracts `1.4.0` 的向后兼容 Minor 扩展；数据库结构、browser session token 和账户授权模型不变。

## 当前修复：聚合投影不得反向提升维护产品

真实生产回读还要求把明确的中英文驱动、芯片组/Management Engine/Serial IO 组件、兼容性数据库、认证工具和构建工具名称作为保守 review 信号。名称信号只让安装产品进入只读技术记录；产品知识或家长明确配置仍可提升，且任何事实、账本或分类历史都不删除、不重写。

产品组的最终可管理性必须尊重安装产品证据：分组中出现 `TECHNICAL_PRODUCT_REVIEW` 安装产品时，关联启动入口不能把该组反向提升为 actionable；只有版本化产品知识或家长明确配置可以提升。装饰名称 family 若对应多个互不关联的可管理安装产品，则整体按歧义技术记录展示；名称只用于安全降级和聚合展示，不写入持久关联，也不自动继承分类。

v2 `ApplicationVariant` 只是启动入口、包内应用或运行身份。强 binary/package 身份可以稳定识别该变体，但不能独自证明它是产品；没有可信父产品、产品知识或家长明确配置时，独立变体保持 review。已关联可信安装产品的变体仍由产品组携带，历史使用和实现身份不丢失。

## 当前修复：生产目录的维护对象与装饰名称降噪

ARM-D-014 的生产复验表明，Windows Uninstall Registry 中部分 redistributable、runtime、maintenance service 和 installer 未设置 `SystemComponent`、`ParentKeyName` 或 `ReleaseType`，因此扫描事实只能证明“存在安装记录”，不能证明其是家长可管理应用。read model 对这类通用维护语义只降为 `review` 技术记录，不删除、不标记卸载，也不自动确认产品。

同一平台只有一个可管理安装产品时，孤立入口若与产品名仅存在版本号、架构、Preview/渠道等装饰差异，可共用“可能产品变体”投影，避免形成第二条主行。该投影不创建持久关联、不继承分类、不改写产品 ID；出现多个候选产品时继续保持歧义并进入技术记录。跨来源真正合并仍要求 `productKey`、package identity、binary hash 或人工确认等可靠依据。

## 当前修复：ARM-D-014 产品级目录与来源级盘点

Windows 目录升级为 `InstallationProduct -> ApplicationVariant -> TechnicalRecord` 三层。安装产品来自可信 Uninstall Registry/MSIX 记录；启动入口和运行身份只作为变体关联到产品。主目录以可管理产品为单位计数，套件默认一行，显式拆分的变体才单独参与孩子分类。无法确认归属的浏览器宿主/PWA、维护入口和系统组件进入技术记录。

contracts 1.3.0 的 inventory v2 分离 products/variants/sourceResults。来源状态为 complete、complete_with_warnings 或 failed；完成来源可独立将缺失对象标为 notObserved，其他来源失败不阻断。Runtime additive 0010 保存产品、变体与来源结果，不重写既有 inventory/Segment。Worker 同时接受 inventory v1/v2，catalog 保持旧字段并增加 variants 与 inventoryCoverage。Windows 客户端版本为 2.2.2。

## 当前修复：ARM-D-013

目录 read model 在原始 `runtimeIdentity` 与家长应用目录之间增加产品投影层。服务端把记录分为 `actionable`、`review` 和 `hidden`：已确认产品或具有可靠身份的主应用为 `actionable`；只有历史进程名、弱候选或证据不足的实现为 `review`；明确组件与瞬态对象为 `hidden`。主目录和分类计数只返回/使用 actionable 项，review/hidden 项通过系统管理的只读技术进程记录审计，不提供分类按钮。

产品行按 `productId + platform + classification` 聚合并携带可信 `runtimeImplementations`，保存分类时把同一选择投影到这些现有技术键，不创建虚假身份。该投影不修改 UsageSegment、app usage 统计或 quota 计算；原始账本继续作为事实源。

## 当前修复：ARM-D-012

目录降噪和盘点完整性使用 contracts 1.2.0 的可选 discovery/scan 摘要，Guardian 的现有 ^1.0.0 依赖及业务 import 不变；根 compatibility 测试同步 Minor 版本。旧客户端继续兼容。细则见 SPEC-004 技术设计 checklist；0009 仅本地生成/验证。默认目录不列已成功盘点确认缺失且无使用/配置的旧候选，不删除其原观察记录。

扫描数据每批 200，上限每用户 10,000；超过容量明确部分盘点，不推断卸载。家庭知识 read-model 暂支持 20,000 原始观察（旧 1,000 限制会使多用户正常盘点失败）；超容量明确报错，不能伪报完成。新扫描仅在结束标记生成一次策略投影，避免每个安装批次制造重复版本；运行补充及旧客户端保持即时投影。

原始清单和客户端策略容量分离：未归类解析结果不进入 resolvedApplications，继续使用既有未归类/无限额默认值。非默认有效投影超过旧客户端支持的 1,000 项时返回 APPLICATION_POLICY_CAPACITY 并保留旧策略，不静默截断或保存客户端无法解析的版本。包查询 helper 输出及 C# 重定向读取显式 UTF-8；中文测试只运行合成输出，不执行真实应用查询。

## 当前扩展：ARM-D-011 应用目录与分类规则

产品知识、孩子明确分类、固定分类规则为独立对象；安装观察和原始使用账本分开保存。工程规格见 `specs/SPEC-004-APP-RUNTIME-TECHNICAL-DESIGN.md` 的 ARM-D-011 部分。共享 contracts 1.1.0 增量兼容；本地 additive 0008 不改写历史。Console 保持独立 canonical source，不恢复主 Pages 静态副本。本阶段尚未生产发布，macOS 编译验收待实际 macOS 环境。

## 模块边界

```text
app-runtime-management/
├── contracts/   @timeonchrome/app-runtime-contracts
├── backend/     Runtime Worker、D1 migrations、R2 接口
├── console/     独立 Runtime Pages canonical source
└── docs/        Runtime 自身项目真值

TimeWhereNative/（独立私有仓库）
├── agents/      macOS / Windows、RuntimeService、TimeWhereMg、Native Host
└── installer/   Windows 安装与待发布产物
```

Runtime 模块禁止导入根目录 `workers/`、`pages/`、Extension 或 Santa 业务代码。Guardian 只允许通过 `@timeonchrome/app-runtime-contracts` 与 Runtime 协作，不得引用 Runtime backend、console 或 Agent 源码。

## 云资源所有权

| 资源 | 所属与回滚边界 |
|---|---|
| Guardian Worker/D1、主控制台 Pages | TimeOnChrome |
| Runtime Worker/D1/R2、Runtime Pages | TimeOnChrome 仓库的 Runtime 模块 |
| JWT、lifecycle、SSO/API contract | TimeOnChrome 仓库发布的固定版本包 |
| Windows/macOS Agent、TimeWhereMg、Native Host | TimeWhereNative 私有仓库 |

生产构建只能来自已合并到 `origin/master` 的干净 Git SHA。功能 worktree 只能本地验证和 Pages preview，禁止操作生产 D1、Worker、Pages 或 R2 latest。

## Browser SSO

1. 主控制台使用当前 Guardian session 调用 `POST /app-runtime/sso/tickets`。
2. Guardian 签发 60 秒、单次、`aud=app-runtime-management:sso` 的 ES256 ticket，并返回固定 Runtime origin 的 fragment launch URL。
3. Runtime Pages 读取 fragment 后立即 `history.replaceState` 清除，再调用 `POST /v2/auth/browser-sessions`。
4. Runtime Worker 原子消费 `jti`，返回 256-bit opaque token；数据库只存 SHA-256。
5. 页面只把 token 放入 `sessionStorage`，使用 `Authorization: RuntimeSession <token>`；绝对有效期 8 小时，不续期。
6. `DELETE /v2/auth/browser-sessions/current` 撤销会话。无 ticket 直接访问时只显示“从家长控制台进入”。

SSO 使用独立 ES256 key pair，不复用 Santa、Runtime machine、module JWT 或 lifecycle keys。一个发布周期内 Runtime API 同时接受旧 Guardian account module JWT 与 RuntimeSession。

## Migration 约束

- Runtime 保留 `0001–0006`，新增 `0007_runtime_browser_sessions.sql`；只允许 additive migration。
- Guardian 保留所有已在生产使用过的文件名，即使 `023–025` 与主线其他 migration 的数字前缀重叠也不得重命名。
- Guardian 远端 migration 追踪表目前为空，禁止运行自动全量 migration apply；新 migration 从 `030` 开始并需显式 schema preflight。

## 拆仓路径

目标仓库改为私有 `william-xia-cn/TimeWhereNative`，仅迁出本机 `agents/` 和 `installer/` 的相关历史。TimeOnChrome 保留 Runtime contracts、Worker、独立 Pages、D1、R2、Guardian adapter、主控制台入口和全部 Cloudflare 生产写权限；新仓锁定固定版本 contract 包并只生成经测试的 MSI/Burn/manifest。TimeOnChrome 的受保护发布流程校验来源 SHA、契约版本和哈希后，独占 R2 上传与 latest 切换。旧“整体迁出 Runtime 云端”方案由 D-104/ARM-D-031 取代。两仓必须独立构建；拆仓本身不部署、不执行 migration、不升级本机、不改写数据。

本机产物交接使用新仓成功 CI 的精确 `runId + headSha` 和只读仓库令牌。TimeOnChrome 的手工生产环境流程下载该 CI artifact，核对 manifest 的 `sourceGitSha`、contract 版本/包 SHA-256、MSI/Burn 大小与 SHA-256，确认目标 R2 版本路径不存在后写入、回读校验，manifest 最后写入。`latest.json` 只有单独勾选并获得生产环境批准后才可切换；没有只读交接令牌或任一哈希不符即停止。新仓 CI 本身没有 Cloudflare secret、R2 上传或 latest 权限。
## 应用身份关联与分类继承修复（2026-09-27）

ARM-D-032 实施 checklist（2026-09-27 PO 要求先修复）：① Contracts 增量 1.14.0，App Policy 兼容增加服务端生成的 `weekReclassification`，包含北京时间周区间和精确身份最终分类；写入不可变版本，旧版本无该字段保持旧读数。② App Policy 保存/知识与库存投影产生新版本时冻结本周更正；云端日/周/小时/分类/应用配额和账本详情按同一更正切片读取，不更新原始 Segment 或既有物化表；未归类发现/已处理记录仍保留原始证据审计，不因分类更正消失。③ 新机器鉴权 GET `/v2/machines/app-usage-corrections?after=` 以每个孩子的 policy version 游标分页（每页一个含更正的不可变版本），不使用 ROWID 或 createdAt 排序，避免删除/时钟回拨跳页；只下发该机器历史受保护用户分配涉及的孩子，附精确 assignment version；新分配时客户端重新对账，不能把旧孩子更正用于新孩子。④ Native SQLite 独立更正表+游标同事务持久化，重复幂等且冲突拒绝；策略循环即使 304 也补拉，每周期最多八页，未拉齐明确不完整，旧 Worker 404 兼容，离线使用已完整缓存的 LKG，不将网络故障伪装为零用量。⑤ Service 应用只读投影同用户/assignment/精确身份匹配更正，跨周边界切片，最后批准版本优先，更正内容进入 revision；两端 SQL 仅返回每周每个身份的最新更正，避免反复装载全部策略 JSON；原总量/monotonic 毫秒不变。⑥ 聚焦固定回归：本周/上周、改分类/撤销覆盖/重复更正、跨周、迟到上传、分类并集/配额、家庭/用户/assignment 隔离、事务与重启/游标、旧协议。只修独立应用统计，不修改网页/媒体/共享配额，不部署、安装或生产 migration；不跑无关 UI/macOS/WiX 全量。

后续产品口径更正：ARM-D-032 已确认应用分类调整应同步修正北京时间本周有效归属，保留原始 Segment/历史策略快照，不追溯上周及更早。下述 2.6.5 旧候选只有可信身份展示与前向策略继承，不能作为本周更正交付包。当前按上述 checklist 实现云端和 Service 的更正读模型，扩展不自行分类；已发布旧策略不会被 GET 自动改写，更正从新保存/知识发布/完整盘点生成的不可变版本进入通道，实际发布和安装验收另记。

Native 更正文档按 Child/policy version 保存一份 payload/hash，user/assignment 只保存绑定；两者与游标同事务提交，不为每个历史 assignment 复制整份应用清单。Reader 用 JSON 关系查询返回每周/assignment/身份的最后版本，不加载全部版本到内存。更正记录不是新用量，不进入 outbox 或用量累计。

目录显示、前向策略及本机统计必须区分叶应用关联与套件分类继承。经过验证的相同 packageId/AUMID 或非多宿主 binaryHash 可关联同一叶应用；仅名称或发布者不能关联。安装产品的明确分类可经 verified productKey/parentProductKey 向非技术变体继承；入口的明确覆盖优先，包容器分类不得扩散到不同 AUMID。关联冲突不自动选择分类。App Policy PUT 和库存/知识更新均重新生成 resolvedApplications，冻结到新版本，不改旧版本/Segment。

应用统计只对可信叶关联做展示区间并集，不将套件内 Word/Excel 因 productKey 相同合并，不改变主总量或历史分类。库存/关联变化纳入统计 revision；读取保持当前 Windows 用户隔离。旧身份没有可靠证据时保留，不能按名称填补。
# 产品关联增量发布一致性

盘点每批已验证事实与对应产品关联/有效分类在同一事务发布，不必等完整扫描才修正旧占位关联；“来源是否完整”和卸载清理仍严格等待完成回执。相同关联版本、知识和有效分类不产生新策略，避免重放盘点造成策略/更正版本抖动。目录返回已发布的关联版本，终端报告已应用版本；不得把目录自己的新猜测当作已下发关联。
