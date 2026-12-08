# 密径

密径为密码库迁移演练提供离线执行证据。它读取已获授权的自建程序产生的标记和对应 ELF 文件，按探针发生时的映射判定实际执行路径。报告按业务阶段区分通过、违反约定和证据不足，可回查原始记录，也可比较使用同一覆盖规则的两次演练。

## 运行

锁定 Node.js 22.23.4 和 npm 10.9.9。生产工具只使用 Node.js 标准库。原生演练使用 Linux x86-64、GCC 12.2.0、OpenSSL 3.0.22 和 binutils 2.40。两种提供方执行的是 SHA-256 和 SHA-512，分别用作旧路径与候选路径的演练标记。

    npm test
    npm run build
    npm run acceptance
    node src/cli.js --help

assemble 将执行标记、对应 ELF 与覆盖规则组装为可移动目录。输出目录由命令新建，父目录须已存在。analyze 复核材料并归档报告。show 读取报告和摘要。compare 按报告中的角色与阶段说明变化。explain 携带原始材料复核归档并查询指定的事件序号，最多同时查看连续 128 条记录。

分卷办理为维护窗口内定期换卷提供接收、前缀回查与完整归档（见下文“分卷办理”）：`vol-receive` 逐卷签收并即时给出已证明前缀的报告，`vol-show`/`vol-explain` 凭签收快照回看首卷当时可核对的证据，`vol-close` 关闭演练，`vol-archive` 把已证明连续的合并记录接入既有 analyze 归档与 show/explain/compare 流程。

## 分卷办理

演练录制器在维护窗口换卷时，每卷是一个 UTF-8 制表符标记文件，事件行与上文标记方言完全相同，另加两行卷控制：

- 首行仍为 `CIPHER-MARKERS\t1`；
- 第二行为 `CIPHER-VOLUME\t1\t<演练编号>\t<卷序号>\t<是否末卷 0|1>\t<开头重复的交接记录数>`，卷序号从 1 连续编号；
- 中间为 OPEN/MAP/ENTER/PROBE 等标准事件行；
- 末行为 `CIPHER-VOLUME-END\t<卷序号>\t<本卷物理事件行数>`，计数包含新卷开头原样重复的交接记录。

供应方可在新卷开头重复交接处的连续记录（重复行的时钟、进程号与字段必须与前卷末尾逐字一致）；接收端按观察指纹核验为同一次观察后只计入一次。采集端换卷时可把每卷同时写入主目录与镜像目录，两路字节相同的副本按同一卷的重送处理。

办理目录（`<签收目录>`）由接收端维护：`journal.jsonl` 是带 prev/hash 链的追加投递台账；`runs/<演练>/state.json` 保存各卷摘要、投递与冲突记录、签收序号和最新链评估；`runs/<演练>/volumes/` 保存已签收卷的不可变副本，`quarantine/` 与 `late/` 隔离同卷号冲突和关闭后来件；`signoffs/<序号>/` 是每次前缀增长的签收快照，内含自包含的 `prefix.ndjson`（带封存的合并前缀）、`manifest.json`、执行件、规则、封存报告 `report.json` 与 `receipt.json`；`bundles/<摘要>/` 保存完整归档所用的合并清单。

命令（所有输出为 JSON）：

    node src/cli.js vol-receive <签收目录> <分卷案例清单> <卷文件>
    node src/cli.js vol-status  <签收目录> <演练编号>
    node src/cli.js vol-show     <签收目录> <演练编号> [签收序号]
    node src/cli.js vol-explain  <签收目录> <演练编号> <首序号> [末序号] [签收序号]
    node src/cli.js vol-close    <签收目录> <演练编号>
    node src/cli.js vol-archive  <签收目录> <分卷案例清单> <演练编号> <归档目录>

分卷案例清单与 assemble 的清单同义但不绑定单个 markers 文件：`{schema:1, run, images:[{alias,role,path}], policy}`，图片路径相对清单目录，别名用于把 MAP 行连接到 ELF 构建身份。`vol-receive` 每次都从全部已收卷按卷号重建连续链，因此后卷先到、同卷重送都安全：

- 链自第 1 卷起延伸。相邻卷以声明并核验通过的重叠块衔接（`overlap-declared`），或由接收端自动检出的完全相同尾/头块衔接（`overlap-detected`）；无重复记录的干净切分在合并流可通过完整生命周期回放时按 `adjacent-declared` 衔接。
- 缺卷、重叠内容不一致或边界回放失败时，链在断点停止；断点之后的卷进入报告的 `excluded`，其记录不作为证据。报告 `volumes.status` 在未关闭时为 `prefix`（`awaitingOrdinal` 表示整卷尚在传输、仍可续接），`vol-close` 后仍未补齐则为 `gap`，`missingOrdinals` 是已声明范围内确实缺失的卷号——“整卷传输未到”与“真缺失”由此区分。
- 首卷签收即生成前缀报告：已确证的探针照常计数与定位；链尾仍开放的阶段实例以 `pendingContinuations` 列出（含最后一条探针的归属），明确哪些归属要等接续卷确认。跨卷衔接段内的探针与归属列在 `crossVolumeProbes`：即使探针地址与此前装载区间相同，合并流中的 UNMAP/MAP 顺序仍会让换库后的探针归属到新构建。
- `vol-close` 后签收事实冻结：同一卷字节重送记为 `late-duplicate`，同卷号不同内容记为 `late-conflict`，新卷号记为 `late-volume`；来件副本与台账保留可识别记录，但签收快照、报告摘要和已归档事实不被改动。
- `vol-archive` 把已证明连续的合并记录编码为标准封存 `capture.ndjson` 与清单（清单带 `volumes` 依据块），调用既有 analyze 与 `saveReport` 写入归档目录；归档报告的 `volumes.basis` 列出依据的卷、各卷物理行数/并入数/重叠去重数与衔接证明，`boundaries` 给出跨卷序号位置。之后可用原有 `show`、`explain <合并清单> <归档目录> <演练编号> ...` 与 `compare` 查阅。结论仍只覆盖输入中实际记录且连续证明的事件；末卷确认也不会把从未观察到的调用计入覆盖。

`fixtures/native/volume-recorder.c` 是自建分卷录制器（`npm test` 与 `npm run acceptance` 会用 GCC 编译并运行它）：它把一次 worker 演练切成两卷，第 1 卷含 legacy 库装载与 negotiate 进入及首探针，第 2 卷开头重复交接的 ENTER/PROBE 并在同一阶段窗口内记录跨卷探针，再完成 candidate seal；同时写主、镜像两路副本。`tests/volumes.test.js` 用它核验跨卷同执行窗口的探针归属、乱序/重送/冲突/缺卷语义、重启后签收回看、关闭后不可变与完整归档。原有单文件 assemble/analyze 材料与归档格式保持兼容：无 `volumes` 描述的清单仍产生 `mode:"single-file"` 依据块，旧归档信封仍可校验。

## 接口

执行标记清单包含 schema（固定为 1）、run、markers、images、policy。markers 是同目录内的标记文件相对路径，每个 images 元素有 alias、role、path。alias 用于连接运行记录，role 用于覆盖规则，例如候选密码库，同一角色可有多个不同构建。所有相对路径使用斜杠且需位于清单目录内。

标记文件为 UTF-8 制表符文本，第一行为 CIPHER-MARKERS 和版本 1，最后一行为 COMPLETE 和事件数。事件先列名称、单调纳秒时钟、进程号，然后列以下字段。地址、偏移和时钟以无前缀的小写十六进制文本表示，进程号、线程号和丢失数量用十进制。

| 事件 | 自定义字段 |
| --- | --- |
| OPEN | 进程角色 |
| EXIT | 无 |
| MAP | 映射编号、起址、终址、文件偏移、执行件别名，匿名映射用 - |
| UNMAP | 映射编号 |
| RESET | 现有可执行映射的完整快照，每五列一组 |
| ENTER | 线程号、业务阶段、阶段实例 |
| LEAVE | 线程号、阶段实例 |
| PROBE | 线程号、探针地址 |
| LOSS | 丢失范围 maps、probes 或 both，以及丢失数量 |

另可直接提交规范化材料。manifest.json 的字段为 schema、trace、artifacts、policy。artifacts 元素包含 ELF 的 identity（内部 GNU build ID）、role、path 和 sha256。trace 是 NDJSON，首行为 kind=header、version=1、run、machine=x86_64、clock=monotonic-ns、pageSize=4096。文件以包含 kind=seal、events、sha256 的末行封存，其中摘要覆盖其前所有原始字节和换行。中间事件有 kind、seq、ns、pid，序号从 1 连续递增，时钟非递减。事件名称和额外字段如下。

| kind | 额外字段 |
| --- | --- |
| process-open / process-close | process / 无 |
| map / unmap | map 对象 / id |
| map-reset | maps 数组 |
| phase-enter / phase-leave | tid、phase、episode / tid、episode |
| probe | tid、pc |
| loss | scope、lost |

map 的字段按编号、范围、文件偏移、构建身份分别为 id、start、end、offset、image。起址包含、终址排除。image 缺失时使用 null。映射按 4 KiB 对齐。进程编号须先关闭才能在同一采集中复用。每个线程同一时刻运行一个业务阶段，阶段实例在一个进程实例中唯一。出现 maps 或 both 丢失后，映射状态需要 RESET 才能恢复可信。丢失发生时打开的受审计阶段保留证据缺口。封存记录可以验证材料字节完整性，来源信任由接收方另行核验。

policy 包含规则 id 和 stages 阶段列表。每项按 process、phase 确定生效范围。episodes 是最低完整阶段次数，minimum 是每次阶段中预期路径的最低命中数。required、forbidden、context 分别列出预期、受限、背景路径，每条包含 role 和 symbol。一个探针即使落在多个同类符号的公共地址，也只计一次命中。不同规则类别的重叠符号无法单独证明某个路径。受限路径的确证可以支持违规结论，其他缺口会保留在同一结论中。采集达到约定覆盖前，缺失证据保持待核。范围外探针单独计数。

报告保留各类探针计数、每个阶段实例每类至多 20 条定位证据，以及该阶段观察到的符号集合。归档编号在归档目录中唯一，重复提交同一报告返回已有摘要，提交其他内容需要新演练编号。归档目录所在文件系统需支持同目录硬链接及普通文件同步。compare 要求规则摘要和采集架构一致，对证据不足的变化保留待核状态。explain 要求报告与重读出的采集、执行件和规则完全一致，可查看样本证据之外的记录。

输入为单机单时钟。ELF 解析支持带 GNU build ID 的小端 x86-64 ELF64，使用可执行程序段和本地符号表，不装载待分析的文件。采集文件上限 16 MiB 和 75,000 条事件，执行件单文件上限 32 MiB，单次演练执行件总计上限 96 MiB。归属结论仅涵盖输入中实际记录的阶段和探针。
