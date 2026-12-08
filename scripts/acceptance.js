import assert from 'node:assert/strict';
import { join } from 'node:path';
import { cli, collectVolumes, compile, prepare, temporary } from './rehearsal.js';

await temporary(async root => {
  compile(root);
  const archive = join(root, 'archive');
  const findings = {};
  for (const mode of ['baseline', 'candidate', 'loss']) {
    const input = await prepare(root, mode);
    const saved = cli('analyze', input.manifest, archive);
    const again = cli('analyze', input.manifest, archive);
    assert.equal(saved.created, true);
    assert.deepEqual(again, { ...saved, created: false });
    findings[mode] = cli('show', archive, mode);
    const firstProbe = findings[mode].report.stages[0].episodes[0].evidence.required[0];
    const explanation = cli('explain', input.manifest, archive, mode, String(firstProbe.seq));
    assert.equal(explanation.events[0].attribution.status, 'attributed');
    assert.equal(explanation.events[0].attribution.symbols[0], 'provider_digest');
  }
  const improvement = cli('compare', archive, 'baseline', 'candidate');
  const missing = cli('compare', archive, 'candidate', 'loss');
  assert.equal(findings.baseline.report.verdict, 'violation');
  assert.equal(findings.candidate.report.verdict, 'pass');
  assert.equal(findings.loss.report.verdict, 'incomplete');
  assert.equal(improvement.stages.find(stage => stage.stage === 'worker/seal').disposition, 'resolved');
  assert.equal(missing.stages.find(stage => stage.stage === 'worker/seal').disposition, 'not-comparable');

  // 分卷办理：自建录制器把同一次执行窗口切成两卷并留下两路副本。
  const volume = await collectVolumes(root, 'acceptance-vol');
  const intake = join(root, 'volume-intake');
  const volumeRun = 'acceptance-vol';
  const firstVolume = cli('vol-receive', intake, volume.caseFile, volume.volumes[0]);
  assert.equal(firstVolume.outcome, 'accepted');
  assert.equal(firstVolume.signoff.seq, 1);
  assert.equal(firstVolume.signoff.report.verdict, 'incomplete');
  assert.equal(firstVolume.signoff.report.volumes.pendingContinuations.length, 1);
  const pending = firstVolume.signoff.report.volumes.pendingContinuations[0];
  assert.equal(pending.phase, 'negotiate');
  const legacyId = firstVolume.signoff.report.images.find(item => item.role === 'legacy').identity;
  assert.equal(pending.lastProbe.image, legacyId);

  // 换卷两路副本中的首卷副本重送：识别为同一卷，不产生第二份证据。
  const duplicateCopy = cli('vol-receive', intake, volume.caseFile, volume.mirrorVolumes[0]);
  assert.equal(duplicateCopy.outcome, 'duplicate');

  const secondVolume = cli('vol-receive', intake, volume.caseFile, volume.volumes[1]);
  assert.equal(secondVolume.outcome, 'accepted');
  assert.equal(secondVolume.signoff.seq, 2);
  assert.equal(secondVolume.signoff.report.verdict, 'pass');
  assert.equal(secondVolume.chain.status, 'complete');
  assert.equal(secondVolume.chain.boundaries[0].proof, 'overlap-declared');
  assert.equal(secondVolume.chain.boundaries[0].overlapRemoved, 2);
  const crossProbe = secondVolume.signoff.report.volumes.crossVolumeProbes[0].samples
    .find(sample => sample.seq === 5);
  assert.equal(crossProbe.role, 'legacy');
  assert.equal(crossProbe.image, legacyId);

  // 重启后凭签收记录回看首卷当时可核对的证据，并对前缀做序号回查。
  const firstReceipt = cli('vol-show', intake, volumeRun, '1');
  assert.equal(firstReceipt.envelope.report.volumes.pendingContinuations.length, 1);
  const prefixLookup = cli('vol-explain', intake, volumeRun, '4', '4', '1');
  assert.equal(prefixLookup.events[0].attribution.symbols[0], 'provider_digest');
  const crossLookup = cli('vol-explain', intake, volumeRun, '5');
  assert.equal(crossLookup.events[0].attribution.image, legacyId);
  const intakeStatus = cli('vol-status', intake, volumeRun);
  assert.equal(intakeStatus.journal.verified, true);
  assert.equal(intakeStatus.signoffs.length, 2);

  // 关闭后后卷副本重送仍可识别，但签收事实不变。
  cli('vol-close', intake, volumeRun);
  const lateResend = cli('vol-receive', intake, volume.caseFile, volume.mirrorVolumes[1]);
  assert.equal(lateResend.outcome, 'late-duplicate');
  const receiptBeforeArchive = cli('vol-show', intake, volumeRun, '2');
  const archivedVolume = cli('vol-archive', intake, volume.caseFile, volumeRun, archive);
  assert.equal(archivedVolume.created, true);
  assert.equal(archivedVolume.verdict, 'pass');
  assert.equal(archivedVolume.volumes.basis.length, 2);
  assert.equal(archivedVolume.volumes.status, 'complete');
  const bundleLookup = cli('explain', archivedVolume.manifest, archive, volumeRun, '5');
  assert.equal(bundleLookup.events[0].attribution.role, 'legacy');
  const volumeComparison = cli('compare', archive, 'candidate', volumeRun);
  assert.deepEqual(volumeComparison.stages.map(stage => stage.disposition), ['stable', 'stable']);
  const receiptAfterArchive = cli('vol-show', intake, volumeRun, '2');
  assert.equal(receiptAfterArchive.envelope.digest, receiptBeforeArchive.envelope.digest);

  console.log(JSON.stringify({
    runs: Object.fromEntries(Object.entries(findings).map(([name, data]) => [name, data.report.verdict])),
    improvedStage: 'worker/seal',
    verifiedProbeSymbol: 'provider_digest',
    volumes: {
      run: volumeRun,
      signoffs: intakeStatus.signoffs.length,
      overlapDeduplicated: secondVolume.chain.boundaries[0].overlapRemoved,
      crossVolumeLegacyProbeSeq: crossProbe.seq,
      crossVolumeAttribution: crossProbe.image,
      archivedDigest: archivedVolume.digest,
      archiveComparison: volumeComparison.stages.map(stage => stage.disposition),
      journalVerified: intakeStatus.journal.verified,
      lateResend: lateResend.outcome,
    },
  }, null, 2));
});
