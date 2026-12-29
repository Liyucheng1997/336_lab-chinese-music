// AI 写的谱（逐小节的简谱）与演奏系统之间的桥：校验、就地修补、转成曲目、取小节时间、整谱转文字。

import { DYN, expandRepeats, parseNote } from '../music/notation.js';
import { midiName } from '../music/theory.js';

export const TRACKS = ['m', 'h', 'b', 'q', 'd'];
export const TRACK_NAME = { m: '旋律 m', h: '和声 h', b: '低音 b', q: '编磬 q', d: '建鼓 d' };
const EPS = 1e-6;
const split = (s) => String(s ?? '').replaceAll('|', ' ').split(/\s+/).filter(Boolean);
export const clampInt = (v, lo, hi, fallback) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback);
const num = (x) => String(Math.round(x * 1000) / 1000);

/** 一个记号占几拍；倚音和力度为 0。写法不对时抛错 */
function lengthOf(tok, track) {
  if (tok === '-') return 1;
  if (Object.hasOwn(DYN, tok)) return 0;
  const grace = tok[0] === '^';
  const parts = tok.replace(/^[\^~]/, '').split('+').map(parseNote);
  if (grace && (parts.length > 1 || track === 'd')) throw new Error(`“${tok}” 倚音只能是一个钟磬音`);
  for (const p of parts) {
    if (p.isDrum && track !== 'd') throw new Error(`“${tok}” 鼓的记号只能写在 d 轨`);
    if (!p.isDrum && p.degree && track === 'd') throw new Error(`“${tok}” d 轨只能写 D d x R 和 0`);
    if (p.trem > 16) throw new Error(`“${tok}” 轮奏次数太多`);
  }
  // 后面的音不写时值就跟第一个走；写了又不一致，多半是把时值写错了位置
  if (parts.some((p) => p.dur !== 1 && p.dur !== parts[0].dur)) throw new Error(`“${tok}” 和音的时值要写在第一个音上`);
  return grace ? 0 : parts[0].dur;
}

const HEAD = /^(~?[^_=.*!+]+)/;
/** 用休止补满 n 拍 */
function rests(n) {
  const out = [];
  for (; n >= 1 - EPS; n -= 1) out.push('0');
  for (const [len, sym] of [[0.5, '0_'], [0.25, '0='], [0.125, '0=_']]) if (n >= len - EPS) (out.push(sym), (n -= len));
  return out;
}
/** 最后一个音超出小节时，截到剩下的长度 */
function cut(tok, room) {
  if (tok === '-') return rests(room);
  const head = HEAD.exec(tok)?.[1];
  if (!head) return rests(room);
  if (room >= 1 - EPS) return [head, ...Array(Math.floor(room + EPS) - 1).fill('-'), ...rests(room - Math.floor(room + EPS))];
  for (const [len, sym] of [[0.75, '_.'], [0.5, '_'], [0.25, '='], [0.125, '=_']]) if (room >= len - EPS) return [head + sym, ...rests(room - len)];
  return [];
}

/** 检查一小节的一轨。返回 { error, fixed }：fixed 一定合法、正好 beats 拍；空串表示整小节休止 */
export function lintBar(line, track, beats) {
  const tokens = split(line);
  if (!tokens.length) return { error: '', fixed: rests(beats).join(' ') };
  const out = [];
  let error = '';
  let sum = 0;
  let full = false;
  for (const tok of tokens) {
    let len;
    try {
      len = lengthOf(tok, track);
    } catch (e) {
      error ||= e.message;
      continue;
    }
    if (!full) {
      if (sum + len > beats + EPS) {
        if (beats - sum > EPS) out.push(...cut(tok, beats - sum));
        full = true;
      } else out.push(tok);
    }
    sum += len;
  }
  if (sum < beats - EPS) out.push(...rests(beats - sum));
  if (Math.abs(sum - beats) > EPS) error ||= `共 ${num(sum)} 拍，应为 ${beats} 拍`;
  return { error, fixed: out.join(' ') };
}

export const beatsOf = (sec) => clampInt(sec.beats, 2, 7, 4);

/** 找出写错的小节：[{ section, bar, track, error }]，序号从 1 起 */
export function findFaults(raw) {
  const faults = [];
  raw.sections.forEach((sec, si) => sec.bars.forEach((bar, bi) => TRACKS.forEach((track) => {
    const { error } = lintBar(bar[track], track, beatsOf(sec));
    if (error) faults.push({ section: si + 1, bar: bi + 1, track, error });
  })));
  return faults;
}

const clean = (s, max) => String(s ?? '').trim().slice(0, max);

/** AI 的原稿 → 曲目（与 songs.js 同格式）。仍有问题的小节就地修补，保证一定能演奏 */
export function toSong(raw, { id, era } = {}) {
  let key = 62;
  const sections = raw.sections.filter((s) => s.bars?.length).map((sec) => {
    const beats = beatsOf(sec);
    if (sec.key) key = clampInt(sec.key, 57, 69, key);
    const tempo = clampInt(sec.tempo, 30, 200, 72);
    const tempoEnd = sec.tempoEnd > 0 ? clampInt(sec.tempoEnd, 26, 200, tempo) : tempo;
    const tracks = {};
    for (const t of TRACKS) {
      if (t !== 'm' && !sec.bars.some((b) => split(b[t]).some((x) => !Object.hasOwn(DYN, x)))) continue;
      tracks[t] = `${sec.bars.map((b) => lintBar(b[t], t, beats).fixed).join(' | ')} |`;
    }
    const out = { name: clean(sec.name, 24) || '无题', tempo, key, beats, tracks };
    if (tempoEnd !== tempo) {
      out.tempoTo = tempoEnd;
      out.ramp = sec.rampBars > 0 ? clampInt(sec.rampBars, 1, sec.bars.length, 1) * beats : 'all';
    }
    return out;
  });
  return {
    id,
    title: clean(raw.title, 24) || '无题',
    era: era ?? [clean(raw.genre, 16), clean(raw.tonality, 16)].filter(Boolean).join(' · '),
    desc: clean(raw.intro, 300),
    key: sections[0]?.key ?? 62,
    reverb: Math.min(0.55, Math.max(0.24, (raw.reverb || 36) / 100)),
    sections,
  };
}

/** 每个小节的开始时间：[{ section, bar, t }]（序号从 1 起），comp 为 compileSong 的结果 */
export function barTimes(comp) {
  const out = [];
  comp.sections.forEach((s, si) => {
    const end = comp.sections[si + 1]?.t ?? comp.duration - 4;
    let bar = 1;
    out.push({ section: si + 1, bar, t: s.t });
    for (const d of comp.display) {
      if (d.section === si && d.type === 'bar' && d.t > s.t + 1e-4 && d.t < end - 1e-4) out.push({ section: si + 1, bar: ++bar, t: d.t });
    }
  });
  return out;
}

/** 一段里每小节每轨的文字（按旋律轨的小节线切分） */
function barTexts(sec) {
  const read = (track) => {
    let beat = 0;
    return expandRepeats(sec.tracks[track]).split(/\s+/).filter(Boolean).map((tok) => {
      const at = beat;
      if (tok !== '|') beat += lengthOf(tok, track);
      return { tok, at };
    });
  };
  const m = read('m');
  const starts = [0];
  for (const x of m) if (x.tok === '|' && x.at > starts.at(-1) + EPS) starts.push(x.at);
  const total = Math.max(...m.map((x) => x.at));
  if (starts.length > 1 && starts.at(-1) >= total - EPS && m.at(-1).tok === '|') starts.pop();
  const bars = starts.map(() => ({}));
  for (const track of TRACKS) {
    if (!sec.tracks[track]) continue;
    let k = 0;
    for (const { tok, at } of track === 'm' ? m : read(track)) {
      while (k + 1 < starts.length && at >= starts[k + 1] - EPS) k++;
      if (tok !== '|') (bars[k][track] ??= []).push(tok);
    }
  }
  return bars;
}

const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
const DEGREES = [0, 2, 4, 5, 7, 9, 11];
/** 某个宫音高度下，各层钟所对应的简谱音区 */
export function registers(key) {
  const spell = (midi) => {
    const oct = Math.floor((midi - key) / 12);
    return DEGREES.indexOf(midi - key - 12 * oct) + 1 + (oct > 0 ? "'".repeat(oct) : ','.repeat(-oct));
  };
  const within = (lo, hi) => {
    const all = [];
    for (let m = lo; m <= hi; m++) if (DEGREES.includes((((m - key) % 12) + 12) % 12)) all.push(m);
    return `${spell(all[0])} 到 ${spell(all.at(-1))}`;
  };
  return `下层大甬钟 ${within(36, 47)}，中层甬钟 ${within(48, 71)}，上层钮钟 ${within(72, 91)}`;
}

/** 整首曲子的文字版，供赏析使用。整小节休止的轨道省略 */
export function scoreDigest(song, comp) {
  const times = barTimes(comp);
  const lines = [`曲名：${song.title}`, `类别：${song.era}`, `已有简介：${song.desc}`, `时长 ${clock(comp.duration - 4)}，共 ${song.sections.length} 段`];
  song.sections.forEach((sec, si) => {
    const key = sec.key ?? song.key;
    lines.push('', `第 ${si + 1} 段《${sec.name}》 1=${midiName(key)}，♩=${sec.tempo}${sec.tempoTo ? `，${sec.ramp === 'all' ? '全段' : '段末'}渐变到 ${sec.tempoTo}` : ''}；${registers(key)}`);
    const seen = new Map();
    barTexts(sec).forEach((bar, bi) => {
      const body = TRACKS.filter((t) => bar[t]?.some((x) => !/^0/.test(x) && x !== '-' && !Object.hasOwn(DYN, x))).map((t) => `${t}: ${bar[t].join(' ')}`).join(' ; ') || '全体休止（余音）';
      const same = seen.get(body);
      if (!same) seen.set(body, bi + 1);
      const t = times.find((x) => x.section === si + 1 && x.bar === bi + 1)?.t ?? 0;
      lines.push(`${bi + 1} @${clock(t)} ${same && body.length > 14 ? `同本段第 ${same} 小节` : body}`);
    });
  });
  return lines.join('\n');
}

/** 导出给人看的简谱文本 */
export function songToText(song, guide) {
  const out = [`《${song.title}》  ${song.era}`, song.desc, ''];
  for (const sec of song.sections) {
    out.push(`【${sec.name}】 1=${midiName(sec.key ?? song.key)} ♩=${sec.tempo}${sec.tempoTo ? ` → ${sec.tempoTo}` : ''}`);
    for (const t of TRACKS) if (sec.tracks[t]) out.push(`${TRACK_NAME[t]}：${sec.tracks[t]}`);
    out.push('');
  }
  if (guide) out.push('赏析', ...guide.tips.map((x) => `${x.head}：${x.body}`), '', ...guide.sections.map((s) => `${s.title}\n${s.text}\n`));
  return out.join('\n');
}
