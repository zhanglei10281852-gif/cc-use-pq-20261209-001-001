import { address, buildId, check, digest, fields, identifier, integer, list, unique } from '../contracts.js';

const verdicts = new Set(['pass', 'violation', 'incomplete']);
const MAX_EVENTS = 75000;
const mandatoryTraceFields = ['machine', 'clock', 'events', 'sha256'];

function verdict(value) {
  check(verdicts.has(value), '归档结论无效');
}

function imageRecord(row) {
  fields(row, ['identity', 'role', 'sha256']);
  buildId(row.identity);
  identifier(row.role, '执行件角色');
  digest(row.sha256);
  return row;
}

function symbolList(symbols) {
  const names = list(symbols, '归属符号', name => {
    check(typeof name === 'string' && name.length > 0 && name.length <= 4096, '归属符号无效');
    return name;
  }, 128, 1);
  unique(names, name => name, '归属符号');
}

function probe(item, category, first, end) {
  fields(item, ['seq', 'pc', 'status'], ['mapId', 'image', 'fileOffset', 'role', 'virtual', 'symbols']);
  integer(item.seq, '探针序号', first + 1, end - 1);
  address(item.pc, '探针地址');
  identifier(item.status, '地址归属结果');
  if (item.mapId !== undefined) {
    identifier(item.mapId, '地址映射');
  }
  if (item.image !== undefined) {
    buildId(item.image);
    address(item.fileOffset, '执行件偏移');
  }
  if (item.role !== undefined) {
    identifier(item.role, '执行件角色');
  }
  if (item.virtual !== undefined) {
    address(item.virtual, 'ELF 虚拟地址');
  }
  if (item.status === 'attributed') {
    check(item.image && item.role && item.virtual, '命中证据缺少执行件身份');
    symbolList(item.symbols);
  } else {
    check(item.symbols === undefined && item.status === category, '未知证据与归属不一致');
  }
  return item;
}

function episode(value, stage, maxSeq) {
  fields(value, [
    'process', 'instance', 'tid', 'phase', 'episode', 'firstSeq', 'finalSeq', 'verdict', 'reasons', 'counts', 'evidence',
  ]);
  check(value.process === stage.process && value.phase === stage.phase, '执行阶段不属于其归档范围');
  identifier(value.instance, '进程实例');
  identifier(value.episode, '阶段实例');
  integer(value.tid, '线程号', 1, 0x7fffffff);
  const first = integer(value.firstSeq, '阶段起始序号', 1, maxSeq);
  const end = value.finalSeq === null ? maxSeq + 1 : integer(value.finalSeq, '阶段结束序号', first + 1, maxSeq);
  verdict(value.verdict);
  list(value.reasons, '判定原因', reason => identifier(reason, '判定原因'), 32);
  check(value.counts && typeof value.counts === 'object' && !Array.isArray(value.counts), '证据计数需要对象');
  return end;
}

function evidenceFields(value, stage, maxSeq) {
  const end = episode(value, stage, maxSeq);
  const categories = Object.keys(value.counts);
  fields(value.evidence, categories);
  for (const category of categories) {
    identifier(category, '证据类别');
    const occurrences = integer(value.counts[category], '证据计数', 1, end - value.firstSeq - 1);
    const rows = list(
      value.evidence[category], '观察证据',
      row => probe(row, category, value.firstSeq, end),
      Math.min(occurrences, 20), 1,
    );
    unique(rows, item => item.seq, '探针序号');
  }
  return value;
}

function stageRecord(row, maxSeq) {
  fields(row, ['process', 'phase', 'minimumEpisodes', 'observedEpisodes', 'verdict', 'episodes', 'witnesses']);
  identifier(row.process, '进程角色');
  identifier(row.phase, '业务阶段');
  integer(row.minimumEpisodes, '约定阶段数', 1, 10000);
  verdict(row.verdict);
  const episodes = list(row.episodes, '阶段观察', item => evidenceFields(item, row, maxSeq), maxSeq);
  unique(episodes, item => item.instance + '/' + item.episode, '阶段编号');
  const observed = episodes.filter(item => item.finalSeq !== null && !item.reasons.includes('process-ended-with-open-phase')).length;
  check(row.observedEpisodes === observed, '完整观察次数与阶段明细不一致');
  const witnesses = list(row.witnesses, '路径观察', witness => {
    fields(witness, ['role', 'symbol', 'category']);
    identifier(witness.role, '执行件角色');
    identifier(witness.category, '证据类别');
    symbolList([witness.symbol]);
    return witness;
  }, maxSeq * 128);
  unique(witnesses, item => JSON.stringify([item.role, item.symbol, item.category]), '路径观察');
  return row;
}

const VOLUME_PROOFS = new Set(['root', 'overlap-declared', 'overlap-detected', 'adjacent-declared']);
const VOLUME_STATUSES = new Set(['complete', 'prefix', 'gap', 'root-missing']);

function volumeSha(value) {
  digest(value);
  return value;
}

function volumeBasisRow(row) {
  fields(row, ['ordinal', 'sha256', 'eventRows', 'appended', 'overlapRemoved', 'proof']);
  integer(row.ordinal, '卷号', 1, 10000);
  volumeSha(row.sha256);
  integer(row.eventRows, '卷事件行数', 0, MAX_EVENTS);
  integer(row.appended, '实际并入事件数', 0, MAX_EVENTS);
  integer(row.overlapRemoved, '重叠去重条数', 0, MAX_EVENTS);
  check(VOLUME_PROOFS.has(row.proof), '卷衔接证明无效');
  return row;
}

function volumeBoundaryRow(row) {
  fields(row, ['from', 'to', 'proof', 'overlapRemoved', 'appendFirstSeq']);
  integer(row.from, '前卷号', 1, 10000);
  integer(row.to, '后卷号', 1, 10000);
  check(row.to === row.from + 1, '卷衔接序号不连续');
  check(row.proof !== 'root' && VOLUME_PROOFS.has(row.proof), '卷边界证明无效');
  integer(row.overlapRemoved, '重叠去重条数', 0, MAX_EVENTS);
  integer(row.appendFirstSeq, '后卷首条并入序号', 1, MAX_EVENTS);
  return row;
}

function volumeExcludedRow(row) {
  fields(row, ['ordinal', 'sha256', 'reason']);
  integer(row.ordinal, '未采用卷号', 1, 10000);
  volumeSha(row.sha256);
  check(typeof row.reason === 'string' && /^[a-z0-9-]{3,64}$/.test(row.reason), '卷排除原因无效');
  return row;
}

function probeRef(value, maxSeq) {
  fields(value, ['seq', 'pc', 'tid', 'category', 'status'], ['mapId', 'image', 'role']);
  integer(value.seq, '探针序号', 1, maxSeq);
  address(value.pc, '探针地址');
  integer(value.tid, '线程号', 1, 0x7fffffff);
  identifier(value.category, '证据类别');
  identifier(value.status, '地址归属结果');
  if (value.mapId !== undefined) {
    identifier(value.mapId, '地址映射');
  }
  if (value.image !== undefined) {
    buildId(value.image);
  }
  if (value.role !== undefined) {
    identifier(value.role, '执行件角色');
  }
  return value;
}

function pendingRow(value, maxSeq) {
  fields(value, ['process', 'instance', 'tid', 'phase', 'episode', 'firstSeq', 'reasons', 'lastProbe']);
  identifier(value.process, '进程角色');
  identifier(value.instance, '进程实例');
  integer(value.tid, '线程号', 1, 0x7fffffff);
  identifier(value.phase, '业务阶段');
  identifier(value.episode, '阶段实例');
  integer(value.firstSeq, '阶段起始序号', 1, maxSeq);
  list(value.reasons, '待接续原因', reason => identifier(reason, '判定原因'), 32);
  if (value.lastProbe !== null) {
    probeRef(value.lastProbe, maxSeq);
  }
  return value;
}

function crossRow(value, maxSeq) {
  fields(value, ['boundary', 'from', 'to', 'proof', 'total', 'samples']);
  check(typeof value.boundary === 'string' && /^\d+->\d+$/.test(value.boundary), '跨卷边界标记无效');
  integer(value.from, '前卷号', 1, 10000);
  integer(value.to, '后卷号', 1, 10000);
  check(VOLUME_PROOFS.has(value.proof), '跨卷衔接证明无效');
  integer(value.total, '跨卷探针数', 0, MAX_EVENTS);
  const samples = list(value.samples, '跨卷探针证据', row => probeRef(row, maxSeq), 32);
  unique(samples, item => item.seq, '跨卷探针序号');
  return value;
}

const DESCRIPTOR_KEYS = [
  'schema', 'mode', 'run', 'closed', 'status', 'basis', 'boundaries',
  'missingOrdinals', 'excluded', 'awaitingOrdinal', 'finalOrdinal',
];

function validateVolumeBase(value, extraKeys = []) {
  fields(value, DESCRIPTOR_KEYS, extraKeys);
  check(value.schema === 1 && value.mode === 'multi-volume', '卷依据版本或模式无效');
  identifier(value.run, '演练编号');
  check(typeof value.closed === 'boolean', '卷签收状态无效');
  check(VOLUME_STATUSES.has(value.status), '卷连续状态无效');
  list(value.basis, '依据卷', volumeBasisRow, 10000);
  list(value.boundaries, '卷衔接', volumeBoundaryRow, 10000);
  list(value.missingOrdinals, '缺失卷号', ordinal => integer(ordinal, '缺失卷号', 1, 10000), 10000);
  list(value.excluded, '未采用卷', volumeExcludedRow, 10000);
  integer(value.awaitingOrdinal, '等待卷号', 1, 10001);
  if (value.finalOrdinal !== null) {
    integer(value.finalOrdinal, '末卷号', 1, 10000);
  }
  return value;
}

export function validateVolumeDescriptor(value) {
  return validateVolumeBase(value);
}

function validateVolumeReportBlock(value, maxSeq) {
  if (value.mode === 'single-file') {
    fields(value, ['schema', 'mode']);
    check(value.schema === 1, '单文件卷依据版本无效');
    return value;
  }
  validateVolumeBase(value, ['pendingContinuations', 'crossVolumeProbes']);
  list(value.pendingContinuations, '待接续归属', row => pendingRow(row, maxSeq), maxSeq);
  list(value.crossVolumeProbes, '跨卷归属', row => crossRow(row, maxSeq), 10000);
  return value;
}

export function validateReportShape(report) {
  fields(report, ['schema', 'run', 'capture', 'images', 'policy', 'verdict', 'outsidePolicyProbes', 'lostRecords', 'stages'], ['volumes']);
  check(report.schema === 1, '归档报告版本无效');
  identifier(report.run, '演练编号');
  fields(report.capture, mandatoryTraceFields);
  check(report.capture.machine === 'x86_64' && report.capture.clock === 'monotonic-ns', '归档采集环境无效');
  const maxSeq = integer(report.capture.events, '采集事件数', 0, MAX_EVENTS);
  digest(report.capture.sha256);
  fields(report.policy, ['id', 'sha256']);
  identifier(report.policy.id, '审计规则编号');
  digest(report.policy.sha256);
  const images = list(report.images, '归档执行件', imageRecord, 64);
  unique(images, item => item.identity, '执行件 build ID');
  verdict(report.verdict);
  integer(report.outsidePolicyProbes, '范围外探针数', 0, maxSeq);
  integer(report.lostRecords, '丢失记录数');
  const stages = list(report.stages, '归档阶段', row => stageRecord(row, maxSeq), 128, 0);
  unique(stages, row => row.process + '/' + row.phase, '覆盖阶段');
  if (report.volumes !== undefined) {
    validateVolumeReportBlock(report.volumes, maxSeq);
  }
  return report;
}
