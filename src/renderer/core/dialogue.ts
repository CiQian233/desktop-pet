import type { CompanionCue } from '../../shared/ipc';
import type { PetConfig, PetPersonality } from '../config-types';

/**
 * 'startup', 'time' and 'random' are the cat's own small talk. The rest are
 * the companion cues: the main process says which one is due, the cat answers
 * in its own voice.
 */
export type DialogueKind = 'startup' | 'time' | 'random' | CompanionCue;
export type DayPeriod = 'morning' | 'afternoon' | 'evening' | 'night';

export interface DialogueLine {
  text: string;
  kind: DialogueKind;
  period: DayPeriod;
}

export function periodForHour(hour: number): DayPeriod {
  const h = ((Math.floor(hour) % 24) + 24) % 24;
  if (h >= 5 && h < 11) return 'morning';
  if (h >= 11 && h < 18) return 'afternoon';
  if (h >= 18 && h < 23) return 'evening';
  return 'night';
}

const STARTUP: Record<PetPersonality, string[]> = {
  gentle: ['{name}来陪你啦，今天也慢慢来。', '你回来啦，{name}在这里等你。'],
  lively: ['{name}闪亮登场！今天要做点什么？', '启动成功！{name}已经准备好玩耍啦。'],
  aloof: ['{name}到了。你忙你的，我随便逛逛。', '开机了？那{name}就勉为其难陪你一会儿。'],
};

const PERIOD: Record<PetPersonality, Record<DayPeriod, string[]>> = {
  gentle: {
    morning: ['早安，先伸个懒腰再开始吧。', '清晨适合喝杯温水，{name}陪你。'],
    afternoon: ['午后有点长，记得起来走几步。', '忙完这一小段，就让自己歇一会儿。'],
    evening: ['傍晚啦，今天已经努力很久了。', '要不要收个尾？{name}陪你慢慢收尾。'],
    night: ['夜深了，别忘记早点休息。', '{name}会安静待着，你也别太晚睡。'],
  },
  lively: {
    morning: ['早上好！{name}的精神已经满格啦！', '新的一天，先和{name}击个掌吧！'],
    afternoon: ['下午也要活力满满！要不要走动一下？', '{name}巡逻时间到！顺便看看你。'],
    evening: ['晚上好！今天有什么开心的事吗？', '一天快结束啦，和{name}分享一下吧！'],
    night: ['夜色来啦，{name}准备安静充电。', '再忙也要睡觉哦，明天接着玩！'],
  },
  aloof: {
    morning: ['早。咖啡自己倒，{name}只负责陪。', '天亮了。别太累，听见没有。'],
    afternoon: ['下午了。坐这么久，起来一下也好。', '{name}只是路过，不是特意来看你。'],
    evening: ['晚上了。今天的事做不完就明天再说。', '收工吧，{name}也觉得差不多了。'],
    night: ['很晚了。{name}先睡，你随意。', '别熬太久，明天还会见面。'],
  },
};

const RANDOM: Record<PetPersonality, string[]> = {
  gentle: ['{name}刚刚数了数，今天也很喜欢你。', '累了的话，可以摸摸我的头。', '我在这里，不着急。'],
  lively: ['{name}发现你啦！要一起玩吗？', '尾巴摇摇，心情好好！', '要不要给{name}换个散步速度？'],
  aloof: ['看什么？{name}只是刚好在这里。', '可以摸一下，就一下。', '你忙吧，我替你看着桌面。'],
};

/** pomodoro and reminder lines; each personality has its own way of saying the same thing */
const COMPANION: Record<CompanionCue, Record<PetPersonality, string[]>> = {
  'focus-start': {
    gentle: ['专注开始啦，{name}陪你一起。', '要开始专注了，我就在旁边。'],
    lively: ['专注时间到！{name}帮你加油！', '开始啦开始啦，一起冲刺！'],
    aloof: ['专注吧，{name}不会打扰你。', '开始了。别看我，看你的事。'],
  },
  'focus-end': {
    gentle: ['专注完一轮啦，起来伸个懒腰吧。', '这一轮辛苦了，让眼睛也歇一歇。'],
    lively: ['专注完成！起来跳一跳！', '一轮结束！{name}先伸了个大懒腰！'],
    aloof: ['一轮结束。去休息，别硬撑。', '时间到。起来走走，听见没有。'],
  },
  'break-end': {
    gentle: ['休息结束啦，准备好就开始下一轮吧。', '歇得差不多了，慢慢回到状态。'],
    lively: ['休息结束！下一轮也元气满满！', '充电完毕，随时可以出发！'],
    aloof: ['休息结束。继不继续，你自己定。', '时间到了。继续与否随你。'],
  },
  'next-round': {
    gentle: ['休息结束，新的一轮开始啦。', '我们继续，{name}还在这儿。'],
    lively: ['新一轮开始！冲呀！', '自动续上！{name}已就位！'],
    aloof: ['新的一轮开始了，别分心。', '继续。{name}也继续待着。'],
  },
  'sit-break': {
    gentle: ['坐了好久啦，起来走两步吧。', '该活动一下啦，{name}陪你去倒杯水。'],
    lively: ['久坐警报！起来蹦跶两下！', '该动一动啦，{name}带头伸懒腰！'],
    aloof: ['坐太久了，起来。', '提醒一下，仅此一次：该走动了。'],
  },
  'water-break': {
    gentle: ['记得喝口水，{name}帮你看着桌面。', '喝点水吧，润润嗓子。'],
    lively: ['喝水时间到！干了这一杯！', '补水啦补水啦，{name}也要喝！'],
    aloof: ['喝水，不是建议。', '该喝水了，别等渴了才想起来。'],
  },
};

/** the lines a kind may draw from, for this cat */
function poolFor(config: Pick<PetConfig, 'petName' | 'personality'>, kind: DialogueKind, period: DayPeriod): string[] {
  if (kind === 'startup') return STARTUP[config.personality];
  if (kind === 'time') return PERIOD[config.personality][period];
  if (kind === 'random') return RANDOM[config.personality];
  return COMPANION[kind][config.personality];
}

export function chooseDialogue(
  config: Pick<PetConfig, 'petName' | 'personality'>,
  kind: DialogueKind,
  date = new Date(),
  random = Math.random,
): DialogueLine {
  const period = periodForHour(date.getHours());
  const pool = poolFor(config, kind, period);
  const index = Math.min(pool.length - 1, Math.floor(random() * pool.length));
  return {
    text: pool[Math.max(0, index)].replaceAll('{name}', config.petName),
    kind,
    period,
  };
}
