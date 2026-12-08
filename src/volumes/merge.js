import { canonical, check } from '../contracts.js';
import { encodeTraceBytes } from '../capture/encode-trace.js';

export const PROOF_ROOT = 'root';
export const PROOF_OVERLAP_DECLARED = 'overlap-declared';
export const PROOF_OVERLAP_DETECTED = 'overlap-detected';
export const PROOF_ADJACENT = 'adjacent-declared';
export const MAX_DETECTED_OVERLAP = 128;

/** 同一次观察的指纹：去掉卷内序号后，规范化内容必须完全一致。 */
export function observationFingerprint(event) {
  const copy = { ...event };
  delete copy.seq;
  return canonical(copy);
}

function fingerprints(events) {
  return events.map(observationFingerprint);
}

function blocksEqual(left, right) {
  if (left.length !== right.length || left.length === 0) {
    return false;
  }
  const a = fingerprints(left);
  const b = fingerprints(right);
  return a.every((value, index) => value === b[index]);
}

/**
 * 在新卷开头寻找与已接链尾部完全相同的连续交接块。
 * 返回重叠条数 k（0 表示没有可核验的重复记录）。
 */
export function detectOverlap(previousTail, incomingHead, maximum = MAX_DETECTED_OVERLAP) {
  const limit = Math.min(previousTail.length, incomingHead.length, maximum);
  const tail = fingerprints(previousTail.slice(-limit));
  const head = fingerprints(incomingHead.slice(0, limit));
  for (let k = limit; k >= 1; k -= 1) {
    let matched = true;
    for (let i = 0; i < k; i += 1) {
      if (tail[limit - k + i] !== head[i]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return k;
    }
  }
  return 0;
}

function firstOverlapDifference(expected, actual, k) {
  const a = fingerprints(expected);
  const b = fingerprints(actual);
  for (let i = 0; i < k; i += 1) {
    if (a[i] !== b[i]) {
      return { position: i + 1, expected: a[i], actual: b[i] };
    }
  }
  return null;
}

function replayable(run, events) {
  try {
    const numbered = events.map((event, index) => ({ ...event, seq: index + 1 }));
    encodeTraceBytes(run, numbered);
    return true;
  } catch {
    return false;
  }
}

function basisEntry(volume, proof, extra = {}) {
  return {
    ordinal: volume.ordinal,
    sha256: volume.sha256,
    eventRows: volume.events.length,
    appended: extra.appended ?? volume.events.length,
    overlapRemoved: extra.overlapRemoved ?? 0,
    proof,
  };
}

function excludedEntry(volume, reason, detail) {
  return { ordinal: volume.ordinal, sha256: volume.sha256, reason, ...(detail ? { detail } : {}) };
}

/**
 * 从已接收卷池中重建“自第 1 卷起已证明连续”的前缀链。
 * 卷可乱序到达：每次都按卷号重新装配。只有通过重叠核验或
 * 相邻生命周期回放的卷才能延长链；缺卷、重叠冲突或边界状态
 * 不一致之后的卷一律进入 excluded，其记录不进入 events。
 */
export function assembleChain(run, volumes) {
  const pool = volumes instanceof Map ? volumes : new Map(volumes.map(volume => [volume.ordinal, volume]));
  const ordinals = [...pool.keys()].sort((a, b) => a - b);
  const finalOrdinals = ordinals.filter(ordinal => pool.get(ordinal).final);
  const finalOrdinal = finalOrdinals.length > 0 ? Math.max(...finalOrdinals) : null;
  const maxOrdinal = ordinals.length > 0 ? ordinals.at(-1) : null;
  const expectedThrough = finalOrdinal ?? maxOrdinal ?? 0;

  const result = {
    run,
    events: [],
    basis: [],
    boundaries: [],
    excluded: [],
    missingOrdinals: [],
    chainTip: null,
    awaitingOrdinal: 1,
    finalOrdinal,
    poolOrdinals: ordinals,
  };

  if (!pool.has(1)) {
    result.awaitingOrdinal = 1;
    for (const ordinal of ordinals) {
      result.excluded.push(excludedEntry(pool.get(ordinal), 'root-volume-missing'));
    }
    result.missingOrdinals = [1].filter(ordinal => !pool.has(ordinal) && ordinal <= expectedThrough);
    return result;
  }

  const root = pool.get(1);
  result.events.push(...root.events);
  result.basis.push(basisEntry(root, PROOF_ROOT));
  result.chainTip = 1;
  let next = 2;

  while (pool.has(next)) {
    const previous = pool.get(result.chainTip);
    const incoming = pool.get(next);
    let overlap = 0;
    let proof = PROOF_ADJACENT;

    if (incoming.declaredOverlap > 0) {
      const k = incoming.declaredOverlap;
      if (k > previous.events.length) {
        result.excluded.push(excludedEntry(incoming, 'overlap-block-too-long'));
        break;
      }
      const expectedBlock = previous.events.slice(-k);
      const actualBlock = incoming.events.slice(0, k);
      if (!blocksEqual(expectedBlock, actualBlock)) {
        const detail = firstOverlapDifference(expectedBlock, actualBlock, k);
        result.excluded.push(excludedEntry(incoming, 'overlap-content-conflict', detail));
        break;
      }
      overlap = k;
      proof = PROOF_OVERLAP_DECLARED;
    } else {
      const detected = detectOverlap(previous.events, incoming.events);
      if (detected > 0) {
        overlap = detected;
        proof = PROOF_OVERLAP_DETECTED;
      }
    }

    const firstNewSeq = result.events.length + 1;
    const candidateEvents = [...result.events, ...incoming.events.slice(overlap)];
    if (overlap === 0 && !replayable(run, candidateEvents)) {
      result.excluded.push(excludedEntry(incoming, 'boundary-state-conflict'));
      break;
    }
    if (overlap > 0 && !replayable(run, candidateEvents)) {
      result.excluded.push(excludedEntry(incoming, 'merged-stream-replay-conflict'));
      break;
    }

    const appended = incoming.events.length - overlap;
    result.events = candidateEvents;
    result.basis.push(basisEntry(incoming, proof, { appended, overlapRemoved: overlap }));
    result.boundaries.push({
      from: result.chainTip,
      to: next,
      proof,
      overlapRemoved: overlap,
      appendFirstSeq: firstNewSeq,
    });
    result.chainTip = next;
    next += 1;
  }

  result.awaitingOrdinal = next;

  // 链在第一个断点停止：池内更大的卷都属于未能证明连续的后续段。
  for (const ordinal of ordinals) {
    if (ordinal <= result.chainTip) {
      continue;
    }
    if (result.excluded.some(item => item.ordinal === ordinal)) {
      continue;
    }
    const reason = pool.has(next) && ordinal === next
      ? 'boundary-unproven'
      : 'preceding-volume-gap';
    result.excluded.push(excludedEntry(pool.get(ordinal), reason));
  }
  for (let ordinal = 1; ordinal <= expectedThrough; ordinal += 1) {
    if (!pool.has(ordinal)) {
      result.missingOrdinals.push(ordinal);
    }
  }
  check(result.events.length <= 75000, '合并后事件数量超限');
  return result;
}

/** 生成写入清单/报告的卷依据描述符（不含时间与易变路径）。 */
export function describeChain(chain, { closed = false, rejections = [] } = {}) {
  const reachedFinal = chain.finalOrdinal !== null && chain.chainTip === chain.finalOrdinal;
  let status;
  if (chain.events.length === 0) {
    status = 'root-missing';
  } else if (reachedFinal) {
    status = 'complete';
  } else if (closed) {
    status = 'gap';
  } else {
    status = 'prefix';
  }
  const excluded = [...chain.excluded];
  for (const rejection of rejections) {
    if (!excluded.some(item => item.ordinal === rejection.ordinal && item.sha256 === rejection.sha256)) {
      excluded.push({
        ordinal: rejection.ordinal,
        sha256: rejection.sha256,
        reason: rejection.reason,
      });
    }
  }
  excluded.sort((a, b) => a.ordinal - b.ordinal);
  return {
    schema: 1,
    mode: 'multi-volume',
    run: chain.run,
    closed: Boolean(closed),
    status,
    basis: chain.basis.map(({ ordinal, sha256, eventRows, appended, overlapRemoved, proof }) => ({
      ordinal, sha256, eventRows, appended, overlapRemoved, proof,
    })),
    boundaries: chain.boundaries.map(({ from, to, proof, overlapRemoved, appendFirstSeq }) => ({
      from, to, proof, overlapRemoved, appendFirstSeq,
    })),
    missingOrdinals: [...chain.missingOrdinals].sort((a, b) => a - b),
    excluded,
    awaitingOrdinal: chain.events.length > 0 ? chain.awaitingOrdinal : 1,
    finalOrdinal: chain.finalOrdinal,
  };
}
