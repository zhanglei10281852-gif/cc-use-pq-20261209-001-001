import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { canonical, check, identifier, parseJson, readBounded, sha256 } from '../contracts.js';
import { encodeTraceBytes } from '../capture/encode-trace.js';
import { analyze } from '../dossier/analyze.js';
import { explain } from '../dossier/explain.js';
import { saveReport, sealReport, verifyReport } from '../dossier/archive.js';
import { loadVolumeCase } from './case.js';
import { assembleChain, describeChain } from './merge.js';
import { parseVolume } from './volume-format.js';

const STATE_LIMIT = 16 * 1024 * 1024;
const SIGNoff_REPORT = 'report.json';

function intakeRoot(intakeDir) {
  return resolve(intakeDir);
}

function runDirectory(intakeDir, run) {
  const safeRun = identifier(run, '演练编号');
  return join(intakeRoot(intakeDir), 'runs', safeRun);
}

function padOrdinal(ordinal) {
  return String(ordinal).padStart(4, '0');
}

async function writeImmutable(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
    const existing = await readFile(path);
    check(existing.equals(bytes), '不可变材料路径已有不同内容：' + path);
  }
}

async function writeState(runDir, state) {
  await mkdir(runDir, { recursive: true });
  const temporary = join(runDir, '.state-' + randomUUID() + '.tmp');
  await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, join(runDir, 'state.json'));
}

async function loadState(runDir) {
  const raw = await readBounded(join(runDir, 'state.json'), STATE_LIMIT);
  return parseJson(raw.toString('utf8'), '签收状态');
}

function freshState(run) {
  const now = new Date().toISOString();
  return {
    schema: 1,
    run,
    status: 'open',
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    volumes: {},
    deliveries: [],
    conflicts: [],
    late: [],
    signoffs: [],
    archives: [],
    latestSignoff: null,
    chainDescriptor: null,
  };
}

async function appendJournal(intake, type, run, details = {}) {
  await mkdir(intake, { recursive: true });
  const file = join(intake, 'journal.jsonl');
  let previous = '0'.repeat(64);
  let sequence = 1;
  try {
    const text = await readFile(file, 'utf8');
    const lines = text.split('\n').filter(line => line.trim().length > 0);
    if (lines.length > 0) {
      const last = JSON.parse(lines[lines.length - 1]);
      previous = last.hash;
      sequence = last.seq + 1;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
  const body = { ...details, seq: sequence, at: new Date().toISOString(), type, run, prev: previous };
  const hash = sha256(canonical(body));
  const entry = { ...body, hash };
  await appendFile(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  return entry;
}

export async function verifyJournal(intakeDir) {
  const file = join(intakeRoot(intakeDir), 'journal.jsonl');
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { entries: 0, verified: true };
    }
    throw error;
  }
  const lines = text.split('\n').filter(line => line.trim().length > 0);
  let previous = '0'.repeat(64);
  for (const [index, line] of lines.entries()) {
    const entry = JSON.parse(line);
    const { hash, ...body } = entry;
    if (entry.seq !== index + 1 || entry.prev !== previous || sha256(canonical(body)) !== hash) {
      return { entries: lines.length, verified: false, brokenAt: index + 1 };
    }
    previous = hash;
  }
  return { entries: lines.length, verified: true };
}

async function loadStoredChain(runDir, state, aliases, run) {
  const pool = new Map();
  for (const meta of Object.values(state.volumes)) {
    const bytes = await readFile(join(runDir, meta.file));
    const parsed = parseVolume(bytes, aliases, '已签收第 ' + meta.ordinal + ' 卷');
    check(parsed.run === run, '签收卷的演练编号与状态不符');
    check(parsed.sha256 === meta.sha256, '签收卷字节摘要与记录不符');
    pool.set(parsed.ordinal, parsed);
  }
  return assembleChain(run, pool);
}

async function publishSignoff(runDir, state, caseData, chain) {
  const sequence = state.signoffs.length + 1;
  const relativeDir = join('signoffs', String(sequence).padStart(3, '0'));
  const directory = join(runDir, relativeDir);
  await mkdir(directory, { recursive: true });

  const rejections = state.conflicts.map(item => ({
    ordinal: item.ordinal, sha256: item.sha256, reason: 'same-ordinal-content-conflict',
  }));
  const descriptor = describeChain(chain, { closed: false, rejections });
  const numbered = chain.events.map((event, index) => ({ ...event, seq: index + 1 }));
  const traceBytes = encodeTraceBytes(caseData.run, numbered);
  const traceSha = sha256(traceBytes);

  await writeImmutable(join(directory, 'prefix.ndjson'), traceBytes);
  await writeImmutable(join(directory, 'policy.json'), Buffer.from(JSON.stringify(caseData.policy, null, 2) + '\n', 'utf8'));
  const artifacts = caseData.images.map(({ record, bytes }) => {
    return record;
  });
  for (const image of caseData.images) {
    await writeImmutable(join(directory, image.record.path), image.bytes);
  }
  const manifest = {
    schema: 1,
    trace: 'prefix.ndjson',
    artifacts,
    policy: caseData.policy,
    volumes: descriptor,
  };
  const manifestPath = join(directory, 'manifest.json');
  await writeImmutable(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'));

  const report = await analyze(manifestPath);
  const envelopeRecord = sealReport(report);
  await writeImmutable(join(directory, SIGNoff_REPORT), Buffer.from(JSON.stringify(envelopeRecord, null, 2) + '\n', 'utf8'));

  const receipt = {
    schema: 1,
    kind: 'volume-signoff',
    seq: sequence,
    run: caseData.run,
    at: new Date().toISOString(),
    status: descriptor.status,
    chainTip: chain.chainTip,
    events: report.capture.events,
    traceSha256: report.capture.sha256,
    reportDigest: envelopeRecord.digest,
    verdict: report.verdict,
    basis: descriptor.basis,
    boundaries: descriptor.boundaries,
    missingOrdinals: descriptor.missingOrdinals,
    excluded: descriptor.excluded,
    pendingContinuations: report.volumes.pendingContinuations,
    files: {
      directory: relativeDir,
      manifest: join(relativeDir, 'manifest.json'),
      trace: join(relativeDir, 'prefix.ndjson'),
      report: join(relativeDir, SIGNoff_REPORT),
      receipt: join(relativeDir, 'receipt.json'),
    },
  };
  await writeImmutable(join(directory, 'receipt.json'), Buffer.from(JSON.stringify(receipt, null, 2) + '\n', 'utf8'));
  return { sequence, relativeDir, receipt, envelope: envelopeRecord, report, descriptor, traceSha };
}

function volumeMeta(parsed, source) {
  return {
    ordinal: parsed.ordinal,
    sha256: parsed.sha256,
    eventRows: parsed.events.length,
    final: parsed.final,
    overlapDeclared: parsed.declaredOverlap,
    source: source ? String(source) : null,
  };
}

/**
 * 接收一卷。同一卷字节重送返回 duplicate/late-duplicate，不改动签收事实；
 * 同卷号不同内容记为冲突并隔离；关闭后的来件只登记为 late-*。
 * 新内容会重建连续链并在前缀增长时落一份不可变签收快照。
 */
export async function receiveVolume(intakeDir, casePath, volumePath) {
  const intake = intakeRoot(intakeDir);
  await mkdir(intake, { recursive: true });
  const caseData = await loadVolumeCase(casePath);
  const volumeBytes = await readBounded(resolve(volumePath), 12 * 1024 * 1024);
  const parsed = parseVolume(volumeBytes, caseData.aliases, '来卷 ' + volumePath);
  check(parsed.run === caseData.run, '分卷所属演练与案例清单不一致：' + parsed.run + ' ≠ ' + caseData.run);

  const runDir = runDirectory(intake, caseData.run);
  await mkdir(runDir, { recursive: true });
  let state;
  try {
    state = await loadState(runDir);
  } catch (error) {
    if (error instanceof Error && error.message.includes('ENOENT')) {
      state = freshState(caseData.run);
    } else {
      throw error;
    }
  }
  const now = new Date().toISOString();
  const meta = volumeMeta(parsed, volumePath);
  const existing = state.volumes[parsed.ordinal];

  if (state.status === 'closed') {
    if (existing && existing.sha256 === parsed.sha256) {
      state.deliveries.push({ at: now, ...meta, result: 'late-duplicate' });
      await writeState(runDir, state);
      await appendJournal(intake, 'volume-late', caseData.run, { outcome: 'late-duplicate', ...meta });
      return { outcome: 'late-duplicate', run: caseData.run, intake, closed: true, volume: meta, latestSignoff: state.latestSignoff };
    }
    const kind = existing ? 'late-conflict' : 'late-volume';
    const file = join('late', padOrdinal(parsed.ordinal) + '-' + parsed.sha256.slice(0, 12) + '.tsv');
    await writeImmutable(join(runDir, file), volumeBytes);
    state.late.push({ at: now, ...meta, kind, file });
    state.deliveries.push({ at: now, ...meta, result: kind });
    await writeState(runDir, state);
    await appendJournal(intake, 'volume-late', caseData.run, { outcome: kind, ...meta, file });
    return { outcome: kind, run: caseData.run, intake, closed: true, volume: meta, file, latestSignoff: state.latestSignoff };
  }

  if (existing && existing.sha256 === parsed.sha256) {
    state.deliveries.push({ at: now, ...meta, result: 'duplicate' });
    state.updatedAt = now;
    await writeState(runDir, state);
    await appendJournal(intake, 'volume-duplicate', caseData.run, { ...meta });
    const latest = state.signoffs.find(item => item.seq === state.latestSignoff) ?? null;
    return { outcome: 'duplicate', run: caseData.run, intake, volume: meta, latestSignoff: latest };
  }

  if (existing) {
    const file = join('quarantine', padOrdinal(parsed.ordinal) + '-' + parsed.sha256.slice(0, 12) + '.tsv');
    await writeImmutable(join(runDir, file), volumeBytes);
    const conflict = { at: now, ...meta, file, reason: 'same-ordinal-content-conflict', authoritativeSha256: existing.sha256 };
    state.conflicts.push(conflict);
    state.deliveries.push({ at: now, ...meta, result: 'conflict' });
    state.updatedAt = now;
    await writeState(runDir, state);
    await appendJournal(intake, 'volume-conflict', caseData.run, { ...meta, file, authoritativeSha256: existing.sha256 });
    return { outcome: 'conflict', run: caseData.run, intake, volume: meta, conflict };
  }

  const storedFile = join('volumes', padOrdinal(parsed.ordinal) + '-' + parsed.sha256.slice(0, 12) + '.tsv');
  await writeImmutable(join(runDir, storedFile), volumeBytes);
  state.volumes[parsed.ordinal] = {
    ...meta,
    file: storedFile,
    receivedAt: now,
  };
  state.deliveries.push({ at: now, ...meta, result: 'accepted' });
  state.updatedAt = now;
  await writeState(runDir, state);
  await appendJournal(intake, 'volume-received', caseData.run, { ...meta, file: storedFile });

  const chain = await loadStoredChain(runDir, state, caseData.aliases, caseData.run);
  const descriptor = describeChain(chain, { closed: false, rejections: state.conflicts });

  state.chainDescriptor = descriptor;

  let signoff = null;
  const latestMeta = state.signoffs.find(item => item.seq === state.latestSignoff);
  const chainTraceSha = chain.events.length > 0
    ? sha256(encodeTraceBytes(caseData.run, chain.events.map((e, i) => ({ ...e, seq: i + 1 }))))
    : null;
  const chainChanged = !latestMeta || latestMeta.traceSha256 !== chainTraceSha;
  if (chain.events.length > 0 && chainChanged) {
    const published = await publishSignoff(runDir, state, caseData, chain);
    state.signoffs.push({
      seq: published.sequence,
      at: published.receipt.at,
      dir: published.relativeDir,
      reportDigest: published.receipt.reportDigest,
      traceSha256: published.receipt.traceSha256,
      verdict: published.receipt.verdict,
      events: published.receipt.events,
      status: published.descriptor.status,
    });
    state.latestSignoff = published.sequence;
    await appendJournal(intake, 'signoff', caseData.run, {
      signoffSeq: published.sequence, reportDigest: published.receipt.reportDigest,
      traceSha256: published.receipt.traceSha256, events: published.receipt.events, status: published.descriptor.status,
    });
    signoff = {
      seq: published.sequence,
      dir: published.relativeDir,
      reportDigest: published.receipt.reportDigest,
      verdict: published.report.verdict,
      events: published.report.capture.events,
      status: published.descriptor.status,
      pendingContinuations: published.report.volumes.pendingContinuations,
      report: published.report,
    };
  } else if (latestMeta) {
    signoff = { ...latestMeta, reused: true };
  }
  state.updatedAt = now;
  await writeState(runDir, state);
  await appendJournal(intake, 'chain-assessment', caseData.run, {
    status: descriptor.status, chainTip: chain.chainTip, events: chain.events.length,
    awaitingOrdinal: descriptor.awaitingOrdinal, missingOrdinals: descriptor.missingOrdinals,
    excluded: descriptor.excluded.map(item => ({ ordinal: item.ordinal, reason: item.reason })),
  });

  return {
    outcome: 'accepted',
    run: caseData.run,
    intake,
    volume: meta,
    chain: {
      status: descriptor.status,
      chainTip: chain.chainTip,
      awaitingOrdinal: descriptor.awaitingOrdinal,
      events: chain.events.length,
      missingOrdinals: descriptor.missingOrdinals,
      excluded: descriptor.excluded,
      boundaries: descriptor.boundaries,
      basis: descriptor.basis,
    },
    signoff,
  };
}

export async function intakeStatus(intakeDir, run) {
  const intake = intakeRoot(intakeDir);
  const runDir = runDirectory(intake, run);
  const state = await loadState(runDir);
  const journal = await verifyJournal(intake);
  return {
    intake,
    run: state.run,
    status: state.status,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    closedAt: state.closedAt,
    volumes: Object.values(state.volumes).sort((a, b) => a.ordinal - b.ordinal),
    deliveries: state.deliveries,
    conflicts: state.conflicts,
    late: state.late,
    signoffs: state.signoffs,
    latestSignoff: state.latestSignoff,
    chain: state.chainDescriptor ?? null,
    archives: state.archives,
    journal,
  };
}

export async function showSignoff(intakeDir, run, sequence) {
  const intake = intakeRoot(intakeDir);
  const runDir = runDirectory(intake, run);
  const state = await loadState(runDir);
  const seq = sequence === undefined || sequence === null ? state.latestSignoff : Number(sequence);
  check(Number.isInteger(seq) && seq >= 1, '签收序号无效');
  const meta = state.signoffs.find(item => item.seq === seq);
  check(meta, '找不到第 ' + seq + ' 次签收记录');
  const receipt = parseJson(await readFile(join(runDir, meta.dir, 'receipt.json'), 'utf8'), '签收记录');
  const envelope = verifyReport(parseJson(
    await readFile(join(runDir, meta.dir, SIGNoff_REPORT), 'utf8'), '前缀报告'), run);
  return { intake, run, signoffSeq: seq, receipt, envelope };
}

export async function explainSignoff(intakeDir, run, first, last = first, sequence) {
  const shown = await showSignoff(intakeDir, run, sequence);
  const runDir = runDirectory(intakeRoot(intakeDir), run);
  const meta = shown.receipt.files.manifest;
  const manifestPath = join(runDir, meta);
  const result = await explain(manifestPath, shown.envelope, first, last);
  return { ...result, signoffSeq: shown.signoffSeq };
}

export async function closeRun(intakeDir, run) {
  const intake = intakeRoot(intakeDir);
  const runDir = runDirectory(intake, run);
  const state = await loadState(runDir);
  if (state.status === 'closed') {
    return {
      run: state.run, status: 'closed', alreadyClosed: true, closedAt: state.closedAt,
      volumes: Object.keys(state.volumes).map(Number).sort((a, b) => a - b), signoffs: state.signoffs.length,
    };
  }
  state.status = 'closed';
  state.closedAt = new Date().toISOString();
  state.updatedAt = state.closedAt;
  await writeState(runDir, state);
  await appendJournal(intake, 'run-closed', state.run, {
    volumes: Object.keys(state.volumes).map(Number).sort((a, b) => a - b), signoffs: state.signoffs.length,
  });
  return {
    run: state.run, status: 'closed', closedAt: state.closedAt,
    volumes: Object.keys(state.volumes).map(Number).sort((a, b) => a - b), signoffs: state.signoffs.length,
  };
}

export async function archiveVolumes(intakeDir, casePath, run, archiveDir) {
  const intake = intakeRoot(intakeDir);
  const caseData = await loadVolumeCase(casePath);
  check(caseData.run === run, '归档演练编号与案例清单不一致');
  const runDir = runDirectory(intake, run);
  const state = await loadState(runDir);
  const chain = await loadStoredChain(runDir, state, caseData.aliases, run);
  check(chain.events.length > 0, '尚无可归档的连续卷记录');

  const rejections = [
    ...state.conflicts.map(item => ({ ordinal: item.ordinal, sha256: item.sha256, reason: 'same-ordinal-content-conflict' })),
    ...state.late.filter(item => item.kind === 'late-conflict').map(item => ({
      ordinal: item.ordinal, sha256: item.sha256, reason: 'late-content-conflict',
    })),
    ...state.late.filter(item => item.kind === 'late-volume').map(item => ({
      ordinal: item.ordinal, sha256: item.sha256, reason: 'late-volume-after-close',
    })),
  ];
  const descriptor = describeChain(chain, { closed: state.status === 'closed', rejections });
  const numbered = chain.events.map((event, index) => ({ ...event, seq: index + 1 }));
  const traceBytes = encodeTraceBytes(run, numbered);
  const traceSha = sha256(traceBytes);
  const bundleDir = join(runDir, 'bundles', traceSha.slice(0, 16));
  await mkdir(bundleDir, { recursive: true });
  await writeImmutable(join(bundleDir, 'capture.ndjson'), traceBytes);
  for (const image of caseData.images) {
    await writeImmutable(join(bundleDir, image.record.path), image.bytes);
  }
  const manifest = {
    schema: 1,
    trace: 'capture.ndjson',
    artifacts: caseData.images.map(({ record }) => record),
    policy: caseData.policy,
    volumes: descriptor,
  };
  const manifestPath = join(bundleDir, 'manifest.json');
  await writeImmutable(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'));

  const report = await analyze(manifestPath);
  const saved = await saveReport(archiveDir, report);
  state.chainDescriptor = descriptor;
  state.archives.push({
    at: new Date().toISOString(),
    archive: resolve(archiveDir),
    digest: saved.digest,
    created: saved.created,
    manifest: manifestPath,
    traceSha256: traceSha,
    status: descriptor.status,
  });
  state.updatedAt = new Date().toISOString();
  await writeState(runDir, state);
  await appendJournal(intake, 'volume-archived', run, {
    digest: saved.digest, created: saved.created, status: descriptor.status, manifest: manifestPath,
  });
  return {
    run,
    ...saved,
    verdict: report.verdict,
    manifest: manifestPath,
    bundle: bundleDir,
    volumes: report.volumes,
  };
}
