import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cli, compile, collect, collectVolumes, temporary } from '../scripts/rehearsal.js';
import {
  archiveVolumes, assembleChain, closeRun, describeChain, encodeVolume, explainSignoff,
  intakeStatus, parseVolume, receiveVolume, showSignoff,
} from '../src/volumes/index.js';
import { loadVolumeCase } from '../src/volumes/case.js';
import { readReport } from '../src/dossier/archive.js';
import { explain } from '../src/dossier/explain.js';

const FAKE_ID = '1234567890abcdef1234567890abcdef';
const ALIASES = new Map([['legacy', FAKE_ID], ['candidate', 'abcdef0123456789abcdef0123456789']]);

function markerFactory(pid = 42) {
  let tick = 0;
  return (op, args = [], ns) => {
    tick += 1;
    return [op, ns ?? tick.toString(16), String(pid), ...args].join('\t');
  };
}

function parse(BufferLike, aliases = ALIASES) {
  return parseVolume(Buffer.isBuffer(BufferLike) ? BufferLike : Buffer.from(BufferLike), aliases, '测试卷');
}

test('chain merge deduplicates verified overlap and rejects conflicting or gapped segments', () => {
  const mk = markerFactory();
  const open = mk('OPEN', ['worker']);
  const mapLegacy = mk('MAP', ['code', '7f0000001000', '7f0000002000', '3000', 'legacy']);
  const enter = mk('ENTER', ['4', 'seal', 'ep-1']);
  const probeOne = mk('PROBE', ['4', '7f0000001040']);
  const probeTwo = mk('PROBE', ['4', '7f0000001040']);
  const leave = mk('LEAVE', ['4', 'ep-1']);
  const exit = mk('EXIT');

  const volOne = encodeVolume({ run: 'chain-test', ordinal: 1, final: false, overlap: 0,
    eventRows: [open, mapLegacy, enter, probeOne] });
  const volTwo = encodeVolume({ run: 'chain-test', ordinal: 2, final: true, overlap: 2,
    eventRows: [enter, probeOne, probeTwo, leave, exit] });
  const chain = assembleChain('chain-test', new Map([[1, parse(volOne)], [2, parse(volTwo)]]));
  assert.equal(chain.events.length, 7);
  assert.equal(new Set(chain.events.map(e => JSON.stringify(e))).size, 7);
  assert.deepEqual(chain.boundaries, [{
    from: 1, to: 2, proof: 'overlap-declared', overlapRemoved: 2, appendFirstSeq: 5,
  }]);
  const described = describeChain(chain, { closed: false });
  assert.equal(described.status, 'complete');
  assert.equal(described.basis[1].appended, 3);
  assert.equal(described.basis[1].overlapRemoved, 2);

  // 重叠块内容不一致：只保留第 1 卷已证明连续的部分。
  const conflictingProbe = mk('PROBE', ['4', '7f0000001999'], probeOne.split('\t')[1]);
  const badTwo = encodeVolume({ run: 'chain-test', ordinal: 2, final: true, overlap: 2,
    eventRows: [enter, conflictingProbe, probeTwo, leave, exit] });
  const badChain = assembleChain('chain-test', new Map([[1, parse(volOne)], [2, parse(badTwo)]]));
  assert.equal(badChain.chainTip, 1);
  assert.equal(badChain.events.length, 4);
  assert.equal(badChain.excluded[0].reason, 'overlap-content-conflict');
  assert.equal(describeChain(badChain, { closed: false }).status, 'prefix');

  // 缺第 3 卷、第 4 卷后到：1->2 可接，第 4 卷成为未证明后续段，缺卷登记为 3。
  const mk2 = markerFactory();
  const gapOne = encodeVolume({ run: 'chain-test', ordinal: 1, eventRows: [mk2('OPEN', ['worker'])] });
  const gapTwo = encodeVolume({ run: 'chain-test', ordinal: 2, eventRows: [mk2('PROBE', ['4', '7f0000001040'])] });
  const gapFour = encodeVolume({ run: 'chain-test', ordinal: 4, final: true,
    eventRows: [mk2('PROBE', ['4', '7f0000001040']), mk2('EXIT')] });
  const outOfOrder = new Map([[4, parse(gapFour)], [1, parse(gapOne)], [2, parse(gapTwo)]]);
  const gapChain = assembleChain('chain-test', outOfOrder);
  assert.equal(gapChain.chainTip, 2);
  assert.deepEqual(gapChain.missingOrdinals, [3]);
  assert.equal(gapChain.excluded.find(item => item.ordinal === 4).reason, 'preceding-volume-gap');
  assert.equal(describeChain(gapChain, { closed: false }).status, 'prefix');
  assert.equal(describeChain(gapChain, { closed: true }).status, 'gap');

  // 根卷（第 1 卷）未到：后卷再早也不能成为证据链起点。
  const rootless = assembleChain('chain-test', new Map([[2, parse(gapTwo)]]));
  assert.equal(rootless.events.length, 0);
  assert.equal(rootless.excluded[0].reason, 'root-volume-missing');
  assert.equal(rootless.awaitingOrdinal, 1);
});

test('native recorder cross-volume probe keeps one execution window attribution and signoffs survive restart', async () => {
  await temporary(async root => {
    compile(root);
    const volumes = await collectVolumes(root, 'vol-e2e');
    const intake = join(root, 'intake');
    const archive = join(root, 'archive');
    const run = 'vol-e2e';

    // 首卷签收：值守立刻看到已确证观察，未结束阶段留待接卷。
    const first = await receiveVolume(intake, volumes.caseFile, volumes.volumes[0]);
    assert.equal(first.outcome, 'accepted');
    assert.equal(first.signoff.seq, 1);
    assert.equal(first.signoff.report.verdict, 'incomplete');
    const pending = first.signoff.report.volumes.pendingContinuations;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].phase, 'negotiate');
    assert.equal(pending[0].episode, 'neg-cross');
    assert.equal(pending[0].lastProbe.category, 'required');
    assert.equal(pending[0].lastProbe.status, 'attributed');
    const legacyIdentity = first.signoff.report.images.find(item => item.role === 'legacy').identity;
    const candidateIdentity = first.signoff.report.images.find(item => item.role === 'candidate').identity;
    assert.equal(pending[0].lastProbe.image, legacyIdentity);

    // 重新启动后仅凭签收记录仍可核对当时证据（库调用从磁盘重读快照）。
    const statusAfterRestart = await intakeStatus(intake, run);
    assert.equal(statusAfterRestart.latestSignoff, 1);
    assert.equal(statusAfterRestart.journal.verified, true);
    const receiptOne = await showSignoff(intake, run, 1);
    assert.equal(receiptOne.envelope.digest, first.signoff.reportDigest);
    assert.equal(receiptOne.envelope.report.volumes.pendingContinuations.length, 1);
    const cliShow = cli('vol-show', intake, run, '1');
    assert.equal(cliShow.envelope.report.verdict, 'incomplete');
    const prefixLookup = await explainSignoff(intake, run, 4, 4, 1);
    assert.equal(prefixLookup.events[0].attribution.symbols[0], 'provider_digest');
    assert.equal(prefixLookup.events[0].attribution.role, 'legacy');

    // 换卷时的两路文件副本之一重送：同一卷，正常交接，只计一次。
    const mirror = await receiveVolume(intake, volumes.caseFile, volumes.mirrorVolumes[0]);
    assert.equal(mirror.outcome, 'duplicate');
    const statusAfterDup = await intakeStatus(intake, run);
    assert.equal(statusAfterDup.signoffs.length, 1);

    // 第 2 卷到达：重叠两条核验为同一次观察后去重，链完整、结论转 pass。
    const second = await receiveVolume(intake, volumes.caseFile, volumes.volumes[1]);
    assert.equal(second.outcome, 'accepted');
    assert.equal(second.signoff.seq, 2);
    assert.equal(second.signoff.report.verdict, 'pass');
    assert.equal(second.chain.status, 'complete');
    assert.equal(second.chain.boundaries[0].overlapRemoved, 2);
    const block = second.signoff.report.volumes;
    assert.equal(block.pendingContinuations.length, 0);
    const cross = block.crossVolumeProbes[0];
    assert.equal(cross.boundary, '1->2');
    const crossFive = cross.samples.find(item => item.seq === 5);
    assert.ok(crossFive);
    // 第 2 卷里的第二条 negotiate 探针仍落在第 1 卷装载的 legacy 映射上。
    assert.equal(crossFive.role, 'legacy');
    assert.equal(crossFive.image, legacyIdentity);
    assert.equal(crossFive.mapId, 'handshake');
    const crossTen = cross.samples.find(item => item.seq === 10);
    assert.equal(crossTen.role, 'candidate');
    assert.equal(crossTen.image, candidateIdentity);
    const crossLookup = await explainSignoff(intake, run, 5);
    assert.equal(crossLookup.events[0].attribution.image, legacyIdentity);
    assert.equal(crossLookup.events[0].attribution.symbols[0], 'provider_digest');

    // 乱序交接：另一个签收目录先收后卷，再收首卷时一次性重建完整链。
    const outOfOrderIntake = join(root, 'intake-ooo');
    const lateFirst = await receiveVolume(outOfOrderIntake, volumes.caseFile, volumes.volumes[1]);
    assert.equal(lateFirst.outcome, 'accepted');
    assert.equal(lateFirst.signoff, null);
    assert.equal(lateFirst.chain.status, 'root-missing');
    const rootLater = await receiveVolume(outOfOrderIntake, volumes.caseFile, volumes.volumes[0]);
    assert.equal(rootLater.signoff.seq, 1);
    assert.equal(rootLater.signoff.report.verdict, 'pass');
    assert.equal(rootLater.chain.basis.length, 2);

    // 关闭整次演练：此后重送与冲突来件只登记、可识别，不改动已签收事实。
    const closed = await closeRun(intake, run);
    assert.equal(closed.status, 'closed');
    const lateResend = await receiveVolume(intake, volumes.caseFile, volumes.mirrorVolumes[1]);
    assert.equal(lateResend.outcome, 'late-duplicate');
    const conflictBytes = encodeVolume({
      run, ordinal: 2, final: true, overlap: 0,
      eventRows: [markerFactory(7)('PROBE', ['7', '7f0000001040'])],
    });
    const conflictPath = join(root, 'conflicting-vol2.tsv');
    await writeFile(conflictPath, conflictBytes);
    const lateConflict = await receiveVolume(intake, volumes.caseFile, conflictPath);
    assert.equal(lateConflict.outcome, 'late-conflict');
    const statusClosed = await intakeStatus(intake, run);
    assert.equal(statusClosed.signoffs.length, 2);
    assert.equal(statusClosed.late.some(item => item.kind === 'late-conflict'), true);
    const receiptTwoAfter = await showSignoff(intake, run, 2);
    assert.equal(receiptTwoAfter.envelope.digest, second.signoff.reportDigest);

    // 完整归档接入既有归档与查询/比较流程。
    const archived = await archiveVolumes(intake, volumes.caseFile, run, archive);
    assert.equal(archived.created, true);
    assert.equal(archived.verdict, 'pass');
    assert.equal(archived.volumes.basis.length, 2);
    assert.equal(archived.volumes.status, 'complete');
    const archivedEnvelope = await readReport(archive, run);
    assert.equal(archivedEnvelope.digest, archived.digest);
    const bundleEvents = await explain(archived.manifest, archivedEnvelope, 5, 5);
    assert.equal(bundleEvents.events[0].attribution.role, 'legacy');
    assert.equal(bundleEvents.events[0].attribution.image, legacyIdentity);
    const cliExplain = cli('explain', archived.manifest, archive, run, '10');
    assert.equal(cliExplain.events[0].attribution.role, 'candidate');

    // 与同规则的单文件 candidate 演练比较：覆盖与结论一致， disposition 稳定。
    const candidate = await collect(root, 'candidate', 'candidate-run');
    const candidateBundle = cli('assemble', candidate.session, join(root, 'candidate-bundle'));
    cli('analyze', candidateBundle.manifest, archive);
    const comparison = cli('compare', archive, 'candidate-run', run);
    assert.deepEqual(comparison.stages.map(stage => stage.disposition), ['stable', 'stable']);

    const journal = await intakeStatus(intake, run);
    assert.equal(journal.journal.verified, true);
    assert.ok(journal.deliveries.length >= 5);
  });
});

test('synthetic split boundary preserves address reuse attribution switch and gaps never invent coverage', async () => {
  await temporary(async root => {
    compile(root);
    const source = (await collect(root, 'candidate', 'swap-source')).source;
    const policyPath = fileURLToPath(new URL('../fixtures/native/policy.json', import.meta.url));
    const policyText = await readFile(policyPath, 'utf8');
    const caseFile = join(source, 'swap-case.json');
    await writeFile(caseFile, JSON.stringify({
      schema: 1, run: 'swap-cross', policy: JSON.parse(policyText),
      images: [
        { alias: 'legacy', role: 'legacy', path: 'legacy.so' },
        { alias: 'candidate', role: 'candidate', path: 'candidate.so' },
      ],
    }, null, 2));
    const caseData = await loadVolumeCase(caseFile);
    const legacyId = caseData.aliases.get('legacy');
    const candidateId = caseData.aliases.get('candidate');
    assert.notEqual(legacyId, candidateId);

    // 同一地址区间、同一偏移：第 1 卷是 legacy 装载，跨边界后先 UNMAP 再以
    // candidate 重建同区间映射，探针 PC 碰巧相同但归属必须切换。
    const mk = markerFactory(9);
    const openRow = mk('OPEN', ['worker']);
    const mapLegacyRow = mk('MAP', ['code', '7f0000002000', '7f0000003000', '1000', 'legacy']);
    const enterRow = mk('ENTER', ['4', 'seal', 'swap-1']);
    const probeLegacyRow = mk('PROBE', ['4', '7f000000211d']);
    const unmapRow = mk('UNMAP', ['code']);
    const mapCandidateRow = mk('MAP', ['code', '7f0000002000', '7f0000003000', '1000', 'candidate']);
    const probeCandidateRow = mk('PROBE', ['4', '7f000000211d']);
    const leaveRow = mk('LEAVE', ['4', 'swap-1']);
    const exitRow = mk('EXIT');
    const volOneRows = [openRow, mapLegacyRow, enterRow, probeLegacyRow];
    const volTwoRows = [enterRow, probeLegacyRow, unmapRow, mapCandidateRow, probeCandidateRow, leaveRow, exitRow];
    const volOnePath = join(root, 'swap-1.tsv');
    const volTwoPath = join(root, 'swap-2.tsv');
    await writeFile(volOnePath, encodeVolume({ run: 'swap-cross', ordinal: 1, eventRows: volOneRows }));
    await writeFile(volTwoPath, encodeVolume({ run: 'swap-cross', ordinal: 2, final: true, overlap: 2, eventRows: volTwoRows }));

    const intake = join(root, 'swap-intake');
    await receiveVolume(intake, caseFile, volOnePath);
    const second = await receiveVolume(intake, caseFile, volTwoPath);
    assert.equal(second.signoff.report.verdict, 'violation'); // 跨换库前的 legacy 受限命中仍被确证
    const lookback = await explainSignoff(intake, 'swap-cross', 4, 7);
    const probes = lookback.events.filter(event => event.kind === 'probe');
    assert.equal(probes.length, 2);
    assert.equal(probes[0].seq, 4);
    assert.equal(probes[0].attribution.image, legacyId);
    assert.equal(probes[0].attribution.role, 'legacy');
    assert.equal(probes[0].attribution.status, 'attributed');
    assert.equal(probes[1].seq, 7);
    assert.equal(probes[1].attribution.image, candidateId);
    assert.equal(probes[1].attribution.role, 'candidate');
    assert.equal(probes[1].attribution.status, 'attributed');

    // 缺卷场景：1、2 连续，第 3 卷整卷未到，第 4 卷（末卷）携带探针与 EXIT。
    const gapCase = join(source, 'gap-case.json');
    await writeFile(gapCase, JSON.stringify({
      schema: 1, run: 'gap-cross', policy: JSON.parse(policyText),
      images: [
        { alias: 'legacy', role: 'legacy', path: 'legacy.so' },
        { alias: 'candidate', role: 'candidate', path: 'candidate.so' },
      ],
    }));
    const gmk = markerFactory(3);
    const gapOne = encodeVolume({ run: 'gap-cross', ordinal: 1, eventRows: [gmk('OPEN', ['worker'])] });
    const gapTwo = encodeVolume({ run: 'gap-cross', ordinal: 2, eventRows: [gmk('PROBE', ['4', '7f000000211d'])] });
    const gapFour = encodeVolume({ run: 'gap-cross', ordinal: 4, final: true,
      eventRows: [gmk('PROBE', ['4', '7f000000211d']), gmk('EXIT')] });
    const gapIntake = join(root, 'gap-intake');
    await writeFile(join(root, 'gap-1.tsv'), gapOne);
    await writeFile(join(root, 'gap-2.tsv'), gapTwo);
    await writeFile(join(root, 'gap-4.tsv'), gapFour);
    await receiveVolume(gapIntake, gapCase, join(root, 'gap-4.tsv'));
    await receiveVolume(gapIntake, gapCase, join(root, 'gap-1.tsv'));
    await receiveVolume(gapIntake, gapCase, join(root, 'gap-2.tsv'));
    await closeRun(gapIntake, 'gap-cross');
    const gapArchive = join(root, 'gap-archive');
    const archived = await archiveVolumes(gapIntake, gapCase, 'gap-cross', gapArchive);
    assert.equal(archived.volumes.status, 'gap');
    assert.deepEqual(archived.volumes.missingOrdinals, [3]);
    assert.deepEqual(archived.volumes.basis.map(item => item.ordinal), [1, 2]);
    assert.ok(archived.volumes.excluded.some(item => item.ordinal === 4 && item.reason === 'preceding-volume-gap'));
    const envelope = await readReport(gapArchive, 'gap-cross');
    assert.equal(envelope.report.capture.events, 2);
    assert.equal(envelope.report.verdict, 'incomplete');
  });
});
