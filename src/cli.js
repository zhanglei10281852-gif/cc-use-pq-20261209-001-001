import { assemble } from './capture/assemble.js';
import { explain } from './dossier/explain.js';
import { analyze } from './dossier/analyze.js';
import { readReport, saveReport } from './dossier/archive.js';
import { compareReports } from './dossier/compare.js';
import { InputError } from './contracts.js';
import {
  archiveVolumes, closeRun, explainSignoff, intakeStatus, receiveVolume, showSignoff,
} from './volumes/index.js';

const USAGE = [
  '密径 · 密码迁移离线取证',
  '单文件封存流程：',
  '  node src/cli.js assemble <执行标记清单> <材料输出目录>',
  '  node src/cli.js analyze <演练清单> <归档目录>',
  '  node src/cli.js show <归档目录> <演练编号>',
  '  node src/cli.js explain <演练清单> <归档目录> <演练编号> <首序号> [末序号]',
  '  node src/cli.js compare <归档目录> <基准编号> <候选编号>',
  '分卷办理流程（维护窗口换卷、乱序与重送、签收与接续）：',
  '  node src/cli.js vol-receive <签收目录> <分卷案例清单> <卷文件>',
  '  node src/cli.js vol-status <签收目录> <演练编号>',
  '  node src/cli.js vol-show <签收目录> <演练编号> [签收序号]',
  '  node src/cli.js vol-explain <签收目录> <演练编号> <首序号> [末序号] [签收序号]',
  '  node src/cli.js vol-close <签收目录> <演练编号>',
  '  node src/cli.js vol-archive <签收目录> <分卷案例清单> <演练编号> <归档目录>',
].join('\n');

function seqRange(first, last = first) {
  if (![first, last].every(value => /^[1-9][0-9]{0,4}$/.test(value))) {
    throw new InputError('事件序号需要正整数');
  }
  return [Number(first), Number(last)];
}

const COMMAND_ALIASES = {
  'volume-receive': 'vol-receive',
  'receive-volume': 'vol-receive',
  'volume-status': 'vol-status',
  'volume-show': 'vol-show',
  'volume-prefix': 'vol-show',
  'prefix-show': 'vol-show',
  'volume-explain': 'vol-explain',
  'prefix-explain': 'vol-explain',
  'volume-close': 'vol-close',
  'close-volume': 'vol-close',
  'volume-archive': 'vol-archive',
  'archive-volumes': 'vol-archive',
};

const VOLUME_SUBCOMMANDS = {
  receive: 'vol-receive',
  status: 'vol-status',
  show: 'vol-show',
  prefix: 'vol-show',
  explain: 'vol-explain',
  close: 'vol-close',
  archive: 'vol-archive',
};

function normalizeArgv(argv) {
  if (argv[0] === 'volume' && argv.length >= 2) {
    const canonical = VOLUME_SUBCOMMANDS[argv[1]];
    if (canonical) {
      return [canonical, ...argv.slice(2)];
    }
  }
  const [command, ...rest] = argv;
  return [COMMAND_ALIASES[command] ?? command, ...rest];
}

async function execute(argv) {
  const [command, ...args] = normalizeArgv(argv);
  if (command === 'assemble' && args.length === 2) {
    return assemble(args[0], args[1]);
  }
  if (command === 'explain' && (args.length === 4 || args.length === 5)) {
    const [manifest, root, run, first, last = first] = args;
    const [lower, upper] = seqRange(first, last);
    return explain(manifest, await readReport(root, run), lower, upper);
  }
  if (command === 'analyze' && args.length === 2) {
    const report = await analyze(args[0]);
    const saved = await saveReport(args[1], report);
    return { ...saved, verdict: report.verdict };
  }
  if (command === 'show' && args.length === 2) {
    return readReport(args[0], args[1]);
  }
  if (command === 'compare' && args.length === 3) {
    const [before, after] = await Promise.all([readReport(args[0], args[1]), readReport(args[0], args[2])]);
    return compareReports(before, after);
  }
  if (command === 'vol-receive' && args.length === 3) {
    const [intake, caseFile, volume] = args;
    return receiveVolume(intake, caseFile, volume);
  }
  if (command === 'vol-status' && args.length === 2) {
    const [intake, run] = args;
    return intakeStatus(intake, run);
  }
  if (command === 'vol-show' && (args.length === 2 || args.length === 3)) {
    const [intake, run, sequence] = args;
    return showSignoff(intake, run, sequence);
  }
  if (command === 'vol-explain' && (args.length === 3 || args.length === 4 || args.length === 5)) {
    const [intake, run, first, last, sequence] = args;
    const [lower, upper] = seqRange(first, last ?? first);
    return explainSignoff(intake, run, lower, upper, sequence === undefined ? undefined : Number(sequence));
  }
  if (command === 'vol-close' && args.length === 2) {
    const [intake, run] = args;
    return closeRun(intake, run);
  }
  if (command === 'vol-archive' && args.length === 4) {
    const [intake, caseFile, run, archive] = args;
    return archiveVolumes(intake, caseFile, run, archive);
  }
  throw new InputError('命令或参数无效\n' + USAGE);
}

if (process.argv.length === 3 && process.argv[2] === '--help') {
  console.log(USAGE);
} else {
  try {
    console.log(JSON.stringify(await execute(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error instanceof InputError ? error.message : error.code === 'ENOENT' ? '找不到输入或归档' : error.message);
    process.exitCode = 1;
  }
}
