/**
 * 把卷链描述符与分析结果组合成报告中的 volumes 依据块：
 * - basis/boundaries/excluded/missing：报告依据了哪些卷、如何衔接、哪些卷未被采用；
 * - pendingContinuations：链尾仍未结束的阶段及其最后一条探针归属，
 *   这些归属要等后续卷接续确认；
 * - crossVolumeProbes：每个跨卷衔接段内的探针与当时归属，
 *   用于核验跨卷仍在同一执行窗口（或已发生换库）。
 */

export function probeReference(observation) {
  const { event, detail, attribution } = observation;
  const ref = {
    seq: event.seq,
    pc: event.pc.toString(16),
    tid: event.tid,
    category: detail?.category ?? 'unscoped',
    status: attribution?.status ?? 'unmapped',
  };
  if (attribution?.mapId !== undefined) {
    ref.mapId = attribution.mapId;
  }
  if (attribution?.image !== undefined) {
    ref.image = attribution.image;
  }
  if (attribution?.role !== undefined) {
    ref.role = attribution.role;
  }
  return ref;
}

function lastProbeForEpisode(probes, episode) {
  for (let index = probes.length - 1; index >= 0; index -= 1) {
    const observation = probes[index];
    const detail = observation.detail;
    if (
      detail
      && detail.instance === episode.instance
      && detail.episode === episode.episode
      && detail.tid === episode.tid
    ) {
      return probeReference(observation);
    }
  }
  return null;
}

const CROSS_SAMPLE_LIMIT = 32;

export function buildVolumeReportBlock(descriptor, report, probes) {
  if (!descriptor) {
    return { schema: 1, mode: 'single-file' };
  }

  const pendingContinuations = [];
  for (const stage of report.stages) {
    for (const episode of stage.episodes) {
      if (episode.finalSeq !== null) {
        continue;
      }
      pendingContinuations.push({
        process: episode.process,
        instance: episode.instance,
        tid: episode.tid,
        phase: episode.phase,
        episode: episode.episode,
        firstSeq: episode.firstSeq,
        reasons: episode.reasons,
        lastProbe: lastProbeForEpisode(probes, episode),
      });
    }
  }

  const maxSeq = report.capture.events;
  const crossVolumeProbes = descriptor.boundaries.map((boundary, index) => {
    const start = boundary.appendFirstSeq;
    const end = index + 1 < descriptor.boundaries.length
      ? descriptor.boundaries[index + 1].appendFirstSeq - 1
      : maxSeq;
    const rows = probes
      .map(probeReference)
      .filter(ref => ref.seq >= start && ref.seq <= end);
    return {
      boundary: boundary.from + '->' + boundary.to,
      from: boundary.from,
      to: boundary.to,
      proof: boundary.proof,
      total: rows.length,
      samples: rows.slice(0, CROSS_SAMPLE_LIMIT),
    };
  });

  return {
    ...descriptor,
    pendingContinuations,
    crossVolumeProbes,
  };
}
